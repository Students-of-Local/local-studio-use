import Foundation

/// Adaptive polling schedule: starts fast so responsive apps settle in milliseconds, then backs off smoothly up to
/// `max` without ever oversleeping a deadline. Pure Foundation so tests run deterministically with no real sleeps.
public struct AdaptivePoll: Equatable, Sendable {
    public let initial: TimeInterval
    public let max: TimeInterval
    public let factor: Double
    public private(set) var current: TimeInterval

    public init(initial: TimeInterval, max: TimeInterval, factor: Double = 1.5) {
        let safeInitial = Swift.max(0.001, initial)
        let safeMax = Swift.max(safeInitial, max)
        self.initial = safeInitial
        self.max = safeMax
        self.factor = Swift.max(1.0, factor)
        self.current = safeInitial
    }

    /// The next sleep duration, clamped to `remaining` time before a deadline (when given), advancing the schedule.
    public mutating func nextDelay(remaining: TimeInterval? = nil) -> TimeInterval {
        let raw = current
        current = Swift.min(max, current * factor)
        if let remaining {
            return Swift.max(0, Swift.min(raw, remaining))
        }
        return raw
    }

    /// Repeatedly evaluates `check` until it returns a non-nil value, `isCancelled()` becomes true, or `deadline` passes.
    public static func wait<T>(initial: TimeInterval, max: TimeInterval, factor: Double = 1.5,
                               deadline: Date, now: () -> Date = Date.init,
                               sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
                               isCancelled: () -> Bool = CancelGate.isThreadCancelled,
                               check: () -> T?) -> T? {
        var poll = AdaptivePoll(initial: initial, max: max, factor: factor)
        while true {
            if isCancelled() { return nil }
            if let hit = check() { return hit }
            if isCancelled() { return nil }
            let remaining = deadline.timeIntervalSince(now())
            guard remaining > 0 else { return nil }
            let delay = poll.nextDelay(remaining: remaining)
            if delay > 0 { sleep(delay) }
        }
    }
}

/// Short-lived TTL cache used to avoid redundant window-server or Accessibility scans inside one request while keeping
/// safety checks fresh across waits and mutations. Thread-safe and testable with an injectable clock.
public final class ShortCache<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private let ttl: TimeInterval
    private let clock: () -> TimeInterval
    private var entry: (value: Value, storedAt: TimeInterval)?
    private var generation: UInt64 = 0

    public init(ttl: TimeInterval, clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.ttl = Swift.max(0, ttl)
        self.clock = clock
    }

    /// Returns the cached value when within `ttl` and `!fresh`; otherwise computes, stores (only if no invalidation
    /// raced during `compute` and the value did not already age past `ttl`), and returns a new value.
    public func get(fresh: Bool = false, compute: () -> Value) -> Value {
        let startedAt = clock()
        lock.lock()
        if !fresh, let cached = entry, startedAt - cached.storedAt <= ttl {
            lock.unlock()
            return cached.value
        }
        let startGen = generation
        lock.unlock()

        let value = compute()
        let finishedAt = clock()
        lock.lock()
        if generation == startGen && finishedAt - startedAt <= ttl {
            generation &+= 1
            entry = (value, startedAt)
        }
        lock.unlock()
        return value
    }

    /// Returns the cached value if fresh without recomputing.
    public func peek() -> Value? {
        let now = clock()
        lock.lock()
        defer { lock.unlock() }
        guard let cached = entry, now - cached.storedAt <= ttl else { return nil }
        return cached.value
    }

    public func invalidate() {
        lock.lock()
        generation &+= 1
        entry = nil
        lock.unlock()
    }
}

/// Pure status decoding for batched Accessibility attribute fetches (`AXUIElementCopyMultipleAttributeValues`).
/// Keeps error classification identical to single-attribute calls so fail-closed guarantees never relax.
public enum AXBatchStatus: Equatable, Sendable {
    case value
    case noValue
    case unsupported
    case failed(Int32)

    /// Classifies an Accessibility `AXError` raw value (`0` success, `-25212` noValue, `-25205` attributeUnsupported).
    public static func from(axErrorCode code: Int32) -> AXBatchStatus {
        switch code {
        case 0: return .value
        case -25212: return .noValue
        case -25205: return .unsupported
        default: return .failed(code)
        }
    }

    /// A malformed success cannot establish that the focused element is absent.
    public var explicitlyAbsent: Bool { self == .noValue || self == .unsupported }

    /// True when the target element answered cleanly (value present, empty, or attribute not applicable).
    /// False on timeouts, invalid elements, or disabled APIs so callers fail closed.
    public var isReadable: Bool {
        switch self {
        case .value, .noValue, .unsupported: return true
        case .failed: return false
        }
    }
}
