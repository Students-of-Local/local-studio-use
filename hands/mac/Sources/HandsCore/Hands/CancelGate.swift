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

    private let lock = NSLock()
    private var epoch: UInt64 = 0
    private var activeToken: Token?
    private var cancelledIds: Set<String> = []
    private let maxTrackedIds = 256

    public init() {}

    /// Current global stop epoch.
    public var currentEpoch: UInt64 {
        lock.lock(); defer { lock.unlock() }
        return epoch
    }

    /// Starts tracking an active request on the worker thread.
    @discardableResult
    public func begin(requestId: String? = nil) -> Token {
        lock.lock(); defer { lock.unlock() }
        let tok = Token(epoch: epoch, requestId: requestId)
        activeToken = tok
        return tok
    }

    /// Finishes tracking the active request and clears its id from the cancelled set.
    public func end(_ token: Token) {
        lock.lock(); defer { lock.unlock() }
        if activeToken == token { activeToken = nil }
        if let id = token.requestId { cancelledIds.remove(id) }
    }

    /// Cancels a single JSON-RPC request id (standard MCP `notifications/cancelled`).
    public func cancel(requestId: String) {
        lock.lock(); defer { lock.unlock() }
        if cancelledIds.count >= maxTrackedIds { cancelledIds.removeAll(keepingCapacity: true) }
        cancelledIds.insert(requestId)
        if activeToken?.requestId == requestId {
            epoch &+= 1
        }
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
