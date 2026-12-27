import Foundation
import HandsCore

/// Recheck the saved policy on every call so live narrowing applies to existing sessions.
final class AgentAccess {
    static let shared = AgentAccess()
    private let saved: SavedAccessMode

    private init() {
        let local = ProcessInfo.processInfo.environment["LSU_LOCAL_DEFAULT_ACCESS"] == "full"
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Preferences/local-studio-computer.plist")
        saved = SavedAccessMode(localUse: local) {
            let value = UserDefaults.standard.object(forKey: AgentAccessMode.defaultsKey)
            if local { return SavedAccessMode.preference(at: file, current: value) }
            guard let value else { return nil }
            return value as? String ?? "read_only"
        }
        if current != .standard { Trace.log("agent access at launch: \(current.rawValue)") }
    }

    var current: AgentAccessMode { saved.current }
}
