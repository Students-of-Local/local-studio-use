import Foundation

/// The drag helper: a floating panel beside System Settings with the responsible app or binary tile to drag into a
/// Privacy & Security list. It opens the requested pane, follows System Settings without covering the Privacy list,
/// transitions to a done state the moment the permission flips on, and dismisses cleanly. Plain geometry, target
/// resolution, argument parsing, and state machine in Foundation, tested without AppKit.
public enum PermissionHelper {
    public static let settingsBundleID = "com.apple.systempreferences"
    /// Legacy single-line drag helper size (kept for the Local Studio host app).
    public static let size = CGSize(width: 260, height: 92)
    /// Rich CLI drag floater size: brand header, draggable target tile, instruction line, and quick actions.
    public static let floaterSize = CGSize(width: 300, height: 156)
    public static let gap: CGFloat = 12
    /// System Settings' sidebar, the one part of its window the helper may cover when no screen has room beside it.
    public static let settingsSidebarWidth: CGFloat = 215
    /// How long to wait for System Settings to come up before giving up quietly.
    public static let waitForSettings: TimeInterval = 8
    /// System Settings may vanish from the list for a moment while it switches panes: closed only after this long.
    public static let goneAfter: TimeInterval = 0.8
    /// How long the "done" state stays before auto-dismissing or advancing to the next permission.
    public static let successFor: TimeInterval = 1.2

    // MARK: Permissions & Copy

    public enum PermissionKind: String, CaseIterable, Equatable, Sendable {
        case accessibility
        case screenRecording = "screen-recording"

        public var title: String {
            switch self {
            case .accessibility: "Accessibility"
            case .screenRecording: "Screen Recording"
            }
        }

        public var settingsPath: String {
            switch self {
            case .accessibility: "System Settings > Privacy & Security > Accessibility"
            case .screenRecording: "System Settings > Privacy & Security > Screen & System Audio Recording"
            }
        }

        public var paneURL: URL {
            switch self {
            case .accessibility:
                URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!
            case .screenRecording:
                URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!
            }
        }

        public func instruction(for displayName: String) -> String {
            let name = displayName.isEmpty ? "Local Studio" : displayName
            return "Drag \(name) into \(title), then switch it on"
        }

        public func doneLine(for displayName: String) -> String {
            let name = displayName.isEmpty ? "Local Studio" : displayName
            return "\(name) is on"
        }
    }

    public enum GrantScope: Equatable, Sendable {
        case accessibility
        case screenRecording
        case all

        public var kinds: [PermissionKind] {
            switch self {
            case .accessibility: [.accessibility]
            case .screenRecording: [.screenRecording]
            case .all: [.accessibility, .screenRecording]
            }
        }
    }

    public struct GrantOptions: Equatable, Sendable {
        public var scope: GrantScope
        public var noUI: Bool
        public var targetPath: String?
        public init(scope: GrantScope = .all, noUI: Bool = false, targetPath: String? = nil) {
            self.scope = scope
            self.noUI = noUI
            self.targetPath = targetPath
        }
    }

    public struct GrantArgError: Error, Equatable, Sendable {
        public let message: String
        public init(_ message: String) { self.message = message }
    }

    /// Parses arguments after `local-studio-computer grant`: `[accessibility|screen-recording|all] [ssh|helper|<target>] [--no-ui|--status] [--target <path>]`.
    public static func parseGrantArgs(_ args: [String]) -> Result<GrantOptions, GrantArgError> {
        var scope: GrantScope?
        var noUI = false
        var targetPath: String?
        var i = 0
        while i < args.count {
            let arg = args[i]
            switch arg {
            case "--no-ui", "--status":
                noUI = true
            case "--target":
                guard targetPath == nil else { return .failure(GrantArgError("Choose one grant target.")) }
                guard i + 1 < args.count, !args[i + 1].hasPrefix("-"),
                      !args[i + 1].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return .failure(GrantArgError("--target requires a file path"))
                }
                targetPath = args[i + 1]
                i += 1
            case "accessibility":
                if scope != nil { return .failure(GrantArgError("multiple permission scopes given: \(arg)")) }
                scope = .accessibility
            case "screen-recording", "screen_recording", "screenrecording":
                if scope != nil { return .failure(GrantArgError("multiple permission scopes given: \(arg)")) }
                scope = .screenRecording
            case "all":
                if scope != nil { return .failure(GrantArgError("multiple permission scopes given: \(arg)")) }
                scope = .all
            default:
                if arg.hasPrefix("-") {
                    return .failure(GrantArgError("unknown grant option \(arg)"))
                }
                if targetPath == nil {
                    targetPath = arg
                } else {
                    return .failure(GrantArgError("unknown grant option \(arg)"))
                }
            }
            i += 1
        }
        return .success(GrantOptions(scope: scope ?? .all, noUI: noUI, targetPath: targetPath))
    }

    /// Resolves short target aliases (`ssh`, `helper`, or a Mac app name) to a filesystem path.
    public static func resolveTargetPath(
        _ raw: String,
        helperPath: String,
        homeDirectory: String = NSHomeDirectory(),
        currentDirectory: String = FileManager.default.currentDirectoryPath,
        responsiblePath: String? = nil,
        sshSession: Bool = false,
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> String? {
        // A verified executable path may contain leading or trailing spaces in a filename.
        if raw.hasPrefix("/") { return raw }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower == "helper" || lower == "lsu" || lower == "local-studio-use" || lower == "local-studio-computer" {
            return helperPath
        }
        if lower == "ssh" || lower == "sshd" || lower == "sshd-session" {
            let paths = ["/usr/libexec/sshd-session", "/usr/sbin/sshd"]
            if let responsiblePath, paths.contains(responsiblePath) {
                return fileExists(responsiblePath) ? responsiblePath : nil
            }
            if sshSession { return nil }
            for candidate in paths where fileExists(candidate) {
                return candidate
            }
            return "/usr/libexec/sshd-session"
        }
        if !trimmed.isEmpty, !trimmed.contains("/"), !trimmed.hasPrefix("~") {
            let relative = (currentDirectory as NSString).appendingPathComponent(trimmed)
            if fileExists(relative) { return relative }
            let appName = trimmed.lowercased().hasSuffix(".app") ? trimmed : "\(trimmed).app"
            let roots = [
                "/Applications",
                (homeDirectory as NSString).appendingPathComponent("Applications"),
                "/System/Applications",
                "/System/Applications/Utilities",
            ]
            for root in roots {
                let candidate = (root as NSString).appendingPathComponent(appName)
                if fileExists(candidate) { return candidate }
            }
        }
        return trimmed
    }

    // MARK: Drag target

    /// The file the helper tile drags into System Settings: either an `.app` bundle (Local Studio, Terminal, T3 Code)
    /// or a standalone executable binary (`local-studio-computer`).
    public struct DragTarget: Equatable, Sendable {
        public let url: URL
        public let displayName: String
        public let isAppBundle: Bool

        public init(url: URL, displayName: String, isAppBundle: Bool) {
            self.url = url
            self.displayName = displayName
            self.isAppBundle = isAppBundle
        }
    }

    /// Resolves any responsible file URL (an `.app` bundle, an executable inside an `.app` bundle, or a standalone CLI
    /// binary) to the `DragTarget` macOS accepts in Privacy & Security lists.
    public static func dragTarget(for url: URL, displayName: String? = nil) -> DragTarget? {
        guard url.isFileURL else { return nil }
        let std = url.standardizedFileURL
        let path = std.path
        guard !path.isEmpty, path != "/" else { return nil }
        if let range = path.range(of: ".app/") {
            let bundlePath = String(path[..<range.lowerBound]) + ".app"
            let bundleURL = URL(fileURLWithPath: bundlePath)
            let name = cleanedDisplayName(displayName ?? bundleURL.deletingPathExtension().lastPathComponent, stripApp: true)
            return DragTarget(url: bundleURL, displayName: name, isAppBundle: true)
        }
        if std.pathExtension.lowercased() == "app" {
            let bundleURL = URL(fileURLWithPath: path)
            let name = cleanedDisplayName(displayName ?? bundleURL.deletingPathExtension().lastPathComponent, stripApp: true)
            return DragTarget(url: bundleURL, displayName: name, isAppBundle: true)
        }
        let binaryURL = URL(fileURLWithPath: path)
        let name = cleanedDisplayName(displayName ?? binaryURL.lastPathComponent, stripApp: false)
        return DragTarget(url: binaryURL, displayName: name, isAppBundle: false)
    }

    private static func cleanedDisplayName(_ raw: String, stripApp: Bool) -> String {
        var name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if stripApp, name.lowercased().hasSuffix(".app") {
            name.removeLast(4)
        }
        return name.isEmpty ? "Local Studio" : name
    }

    /// The `.app` bundle URL the legacy host helper carries, or nil for non-`.app` paths (e.g. `.build/debug`).
    public static func dragURL(bundleURL: URL) -> URL? {
        let std = bundleURL.standardizedFileURL
        guard std.isFileURL, std.pathExtension.lowercased() == "app" else { return nil }
        return std
    }

    // MARK: Window geometry

    /// One window from `CGWindowListCopyWindowInfo`: its owner, layer, alpha and bounds (window server coordinates, the
    /// top left of the main display at 0,0 and y growing down).
    public struct ServerWindow: Equatable, Sendable {
        public let pid: Int32
        public let layer: Int
        public let alpha: Double
        public let bounds: CGRect
        public init(pid: Int32, layer: Int, alpha: Double, bounds: CGRect) {
            self.pid = pid; self.layer = layer; self.alpha = alpha; self.bounds = bounds
        }
    }

    /// System Settings' main window: the largest visible normal-level window of its process. Its sheets and the
    /// authentication box are smaller, so they never win.
    public static func settingsWindow(in windows: [ServerWindow], pids: Set<Int32>) -> CGRect? {
        windows.filter { pids.contains($0.pid) && $0.layer == 0 && $0.alpha > 0 && $0.bounds.width >= 300 && $0.bounds.height >= 200 }
            .max { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }?.bounds
    }

    /// Window server bounds to AppKit's (origin at the bottom left of the main display, y up).
    public static func appKitRect(_ server: CGRect, mainDisplayHeight: CGFloat) -> CGRect {
        CGRect(x: server.minX, y: mainDisplayHeight - server.maxY, width: server.width, height: server.height)
    }

    /// Where the helper goes, in AppKit coordinates: beside System Settings on the right, else on the left, else under or
    /// over it, top-aligned with its content and kept on its screen. Never over the list on the right of its window: with no
    /// room anywhere outside, it sits at the bottom of the sidebar.
    public static func frame(beside settings: CGRect, screens: [CGRect], size: CGSize = size, gap: CGFloat = gap) -> CGRect {
        let screen = screens.max { overlap($0, settings) < overlap($1, settings) } ?? settings
        // Level with the top of the list, under System Settings' toolbar.
        let topY = min(settings.maxY - 52, screen.maxY) - size.height
        let y = clamp(topY, screen.minY, screen.maxY - size.height)
        let right = CGRect(x: settings.maxX + gap, y: y, width: size.width, height: size.height)
        if screen.contains(right) { return right }
        let left = CGRect(x: settings.minX - gap - size.width, y: y, width: size.width, height: size.height)
        if screen.contains(left) { return left }
        let x = clamp(settings.minX, screen.minX, screen.maxX - size.width)
        let below = CGRect(x: x, y: settings.minY - gap - size.height, width: size.width, height: size.height)
        if screen.contains(below) { return below }
        let above = CGRect(x: x, y: settings.maxY + gap, width: size.width, height: size.height)
        if screen.contains(above) { return above }
        // No room outside: narrower, at the bottom of the sidebar, so the list stays clear.
        let narrowWidth = max(120, min(size.width, settingsSidebarWidth - 2 * gap))
        let narrowHeight = min(size.height + 28, max(size.height, screen.height - 2 * gap))
        let narrowX = settings.minX + gap
        let narrowY = clamp(settings.minY + gap, screen.minY, screen.maxY - narrowHeight)
        return CGRect(x: narrowX, y: narrowY, width: narrowWidth, height: narrowHeight)
    }

    /// Fallback frame in the upper-right of the primary screen while waiting for System Settings to appear.
    public static func fallbackFrame(screens: [CGRect], size: CGSize = floaterSize, margin: CGFloat = 24) -> CGRect {
        let screen = screens.first ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let x = clamp(screen.maxX - size.width - margin, screen.minX, screen.maxX - size.width)
        let y = clamp(screen.maxY - size.height - margin, screen.minY, screen.maxY - size.height)
        return CGRect(x: x, y: y, width: size.width, height: size.height)
    }

    /// The part of System Settings' window that holds the list: everything right of its sidebar.
    public static func listArea(of settings: CGRect) -> CGRect {
        CGRect(x: settings.minX + settingsSidebarWidth, y: settings.minY,
               width: max(0, settings.width - settingsSidebarWidth), height: settings.height)
    }

    static func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let i = a.intersection(b)
        return i.isNull ? 0 : i.width * i.height
    }

    static func clamp(_ v: CGFloat, _ lo: CGFloat, _ hi: CGFloat) -> CGFloat { max(lo, min(v, max(lo, hi))) }

    // MARK: Single-pane phase state machine

    public enum Phase: Equatable, Sendable {
        /// The button was pressed; System Settings isn't up yet. Nothing on screen.
        case waiting(since: TimeInterval)
        /// On screen beside System Settings. `missingSince`: when System Settings dropped out of the list.
        case showing(missingSince: TimeInterval?)
        /// The permission came on: the tile says so, then the helper goes.
        case done(since: TimeInterval)
        case closed
    }

    /// One look at the world: System Settings' frame if it is on screen, and whether the permission is on now.
    public static func step(
        _ phase: Phase,
        now: TimeInterval,
        settings: CGRect?,
        granted: Bool,
        waitTimeout: TimeInterval = waitForSettings
    ) -> Phase {
        switch phase {
        case .waiting(let since):
            // Already on, or System Settings never came: there's nothing to help with.
            if granted { return .closed }
            if settings != nil { return .showing(missingSince: nil) }
            return now - since > waitTimeout ? .closed : phase
        case .showing(let missingSince):
            if granted { return .done(since: now) }
            if settings != nil { return .showing(missingSince: nil) }
            guard let missingSince else { return .showing(missingSince: now) }
            return now - missingSince >= goneAfter ? .closed : phase
        case .done(let since):
            return now - since >= successFor ? .closed : phase
        case .closed:
            return .closed
        }
    }

    /// Whether the panel is on screen in this phase.
    public static func isVisible(_ phase: Phase) -> Bool {
        switch phase {
        case .showing, .done: true
        case .waiting, .closed: false
        }
    }

    // MARK: Multi-permission flow state machine

    /// Walks one or more requested permissions in order (`all` -> Accessibility then Screen Recording), skipping any
    /// already granted and advancing cleanly to the next pane after the `done` confirmation dwell.
    public struct Flow: Equatable, Sendable {
        public enum Transition: Equatable, Sendable {
            case none
            case openPane(PermissionKind)
            case finished(allGranted: Bool)
        }

        public private(set) var queue: [PermissionKind]
        public private(set) var index: Int
        public private(set) var phase: Phase
        public let waitTimeout: TimeInterval

        public var current: PermissionKind? {
            index < queue.count && phase != .closed ? queue[index] : nil
        }

        public var nextPending: PermissionKind? {
            let nextIndex = index + 1
            return nextIndex < queue.count ? queue[nextIndex] : nil
        }

        public var stepNumber: Int { min(index + 1, queue.count) }
        public var totalSteps: Int { queue.count }
        public var isFinished: Bool { current == nil }

        public init(
            kinds: [PermissionKind],
            isGranted: (PermissionKind) -> Bool,
            now: TimeInterval,
            waitTimeout: TimeInterval = PermissionHelper.waitForSettings
        ) {
            var pending: [PermissionKind] = []
            for kind in kinds where !isGranted(kind) && !pending.contains(kind) {
                pending.append(kind)
            }
            self.queue = pending
            self.index = 0
            self.waitTimeout = waitTimeout
            self.phase = pending.isEmpty ? .closed : .waiting(since: now)
        }

        public mutating func step(now: TimeInterval, settings: CGRect?, isGranted: (PermissionKind) -> Bool) -> Transition {
            guard let kind = current else { return .finished(allGranted: queue.allSatisfy(isGranted)) }
            let grantedNow = isGranted(kind)
            let nextPhase = PermissionHelper.step(phase, now: now, settings: settings, granted: grantedNow, waitTimeout: waitTimeout)
            phase = nextPhase
            guard nextPhase == .closed else { return .none }
            if grantedNow {
                var candidate = index + 1
                while candidate < queue.count && isGranted(queue[candidate]) {
                    candidate += 1
                }
                if candidate < queue.count {
                    index = candidate
                    phase = .waiting(since: now)
                    return .openPane(queue[candidate])
                }
                index = queue.count
                return .finished(allGranted: true)
            }
            index = queue.count
            return .finished(allGranted: false)
        }

        /// Resets the `.waiting` deadline when the user explicitly re-opens System Settings.
        public mutating func resetWait(now: TimeInterval) {
            if case .waiting = phase {
                phase = .waiting(since: now)
            }
        }

        /// Manually advances to the next pending pane (used when helping grant an external `--target` app whose TCC
        /// state this process cannot poll directly).
        public mutating func advance(now: TimeInterval) -> Transition {
            let candidate = index + 1
            if candidate < queue.count {
                index = candidate
                phase = .waiting(since: now)
                return .openPane(queue[candidate])
            }
            index = queue.count
            phase = .closed
            return .finished(allGranted: false)
        }

        public mutating func dismiss() {
            index = queue.count
            phase = .closed
        }
    }

    /// Default copy lines (retained for the legacy host app across Privacy panes).
    public static let instruction = "Drag Local Studio into the list, then switch it on"
    public static let doneLine = "Local Studio is on"
}
