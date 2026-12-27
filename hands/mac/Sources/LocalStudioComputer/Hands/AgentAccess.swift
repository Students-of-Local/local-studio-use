import Foundation
import HandsCore

/// Recheck the saved policy on every call so live narrowing applies to existing sessions.
final class AgentAccess {
    static let shared = AgentAccess()
    private let saved = SavedAccessMode(
        localUse: ProcessInfo.processInfo.environment["LSU_LOCAL_DEFAULT_ACCESS"] == "full"
    ) {
        guard let value = UserDefaults.standard.object(forKey: AgentAccessMode.defaultsKey) else { return nil }
        return value as? String ?? "read_only"
    }

    private init() {
        if current != .standard { Trace.log("agent access at launch: \(current.rawValue)") }
    }

    var current: AgentAccessMode { saved.current }
}
