import Foundation

/// Thread-safe cancellation gate shared between the stdio reader thread and the worker executing
/// a hands request. `notifications/cancelled` (for a specific JSON-RPC request id) or `hands/stop`
/// (global stop) bumps the epoch immediately without waiting for the worker thread, so waits,
/// `wait_for` loops, and `run_steps` batches abort within milliseconds.
public final class CancelGate: @unchecked Sendable {
    public static let shared = CancelGate()

    public struct Token: Equatable, Sendable {
        public let epoch: UInt64
        public let requestId: String?
        public init(epoch: UInt64, requestId: String? = nil) {
            self.epoch = epoch
            self.requestId = requestId
        }
    }

    private static let threadScopeKey = "local-studio-computer.cancelGate.scope"

    private final class ThreadScope {
        let gate: CancelGate
        let token: Token
        init(gate: CancelGate, token: Token) {
            self.gate = gate
            self.token = token
        }
    }

    private let lock = NSLock()
    private var epoch: UInt64 = 0
    private var activeToken: Token?
    private var cancelledIds: Set<String> = []
    private var cancelledOrder: [String] = []
    private let maxTrackedIds = 256

    public init() {}

    /// Current global stop epoch.
    public var currentEpoch: UInt64 {
        lock.lock(); defer { lock.unlock() }
        return epoch
    }

    /// Starts tracking an active request on the worker thread. Pass `enqueuedEpoch` captured when the request was read
    /// so a `hands/stop` arriving while the request was queued revokes it before execution.
    @discardableResult
    public func begin(requestId: String? = nil, enqueuedEpoch: UInt64? = nil) -> Token {
        lock.lock(); defer { lock.unlock() }
        let tok = Token(epoch: enqueuedEpoch ?? epoch, requestId: requestId)
        activeToken = tok
        return tok
    }

    /// Finishes tracking the active request and clears its id from the cancelled set.
    public func end(_ token: Token) {
        lock.lock(); defer { lock.unlock() }
        if activeToken == token { activeToken = nil }
        if let id = token.requestId {
            cancelledIds.remove(id)
            cancelledOrder.removeAll { $0 == id }
        }
    }

    /// Cancels a single JSON-RPC request id (standard MCP `notifications/cancelled`) without affecting other live requests.
    public func cancel(requestId: String) {
        lock.lock(); defer { lock.unlock() }
        if !cancelledIds.contains(requestId) {
            if cancelledOrder.count >= maxTrackedIds {
                let oldest = cancelledOrder.removeFirst()
                cancelledIds.remove(oldest)
            }
            cancelledIds.insert(requestId)
            cancelledOrder.append(requestId)
        }
    }

    /// Runs `body` with `(self, token)` bound to the current thread so nested wait helpers observe this gate's
    /// cancellation without depending on `CancelGate.shared`.
    public func withActive<R>(_ token: Token, _ body: () -> R) -> R {
        let dict = Thread.current.threadDictionary
        let previous = dict[Self.threadScopeKey]
        dict[Self.threadScopeKey] = ThreadScope(gate: self, token: token)
        defer {
            if let previous {
                dict[Self.threadScopeKey] = previous
            } else {
                dict.removeObject(forKey: Self.threadScopeKey)
            }
        }
        return body()
    }

    /// True if the active scoped request on the current thread (or `CancelGate.shared`'s current request when unscoped)
    /// has been cancelled or stopped.
    public static func isThreadCancelled() -> Bool {
        if let scope = Thread.current.threadDictionary[threadScopeKey] as? ThreadScope {
            return scope.gate.isCancelled(scope.token)
        }
        return shared.isCurrentCancelled()
    }

    /// Immediately revokes all in-flight and queued work (`hands/stop`), returning the new epoch.
    @discardableResult
    public func stopAll() -> UInt64 {
        lock.lock(); defer { lock.unlock() }
        epoch &+= 1
        return epoch
    }

    /// Whether `token` has been cancelled or superseded by a `hands/stop`.
    public func isCancelled(_ token: Token) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if token.epoch != epoch { return true }
        if let id = token.requestId, cancelledIds.contains(id) { return true }
        return false
    }

    /// Whether the currently executing request on the worker thread has been cancelled.
    public func isCurrentCancelled() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let tok = activeToken else { return false }
        if tok.epoch != epoch { return true }
        if let id = tok.requestId, cancelledIds.contains(id) { return true }
        return false
    }

    /// Canonical string form of a JSON-RPC request id (number or string).
    public static func idKey(_ id: JSONValue?) -> String? {
        guard let id else { return nil }
        switch id {
        case .string(let s): return "s:" + s
        case .int(let n): return "i:\(n)"
        case .double(let d): return "d:\(d)"
        default: return nil
        }
    }
}
