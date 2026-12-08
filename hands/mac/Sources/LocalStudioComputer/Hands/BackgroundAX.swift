import ApplicationServices
import HandsCore
import CoreGraphics
import Foundation

/// Single-IPC batched Accessibility attribute reads (`AXUIElementCopyMultipleAttributeValues`), preserving exact
/// per-attribute `AXError` semantics (`.noValue` vs `.attributeUnsupported` vs timeout/failure) so fail-closed checks
/// stay identical while cutting cross-process IPC round trips 3-6x.
enum AXBatch {
    struct Result {
        let topError: AXError
        let entries: [String: (value: CFTypeRef?, code: AXError)]

        var answered: Bool { topError == .success }

        func entry(_ attribute: String) -> (value: CFTypeRef?, code: AXError) {
            guard topError == .success else { return (nil, topError) }
            return entries[attribute] ?? (nil, .noValue)
        }

        func value(_ attribute: String) -> CFTypeRef? {
            let e = entry(attribute)
            return e.code == .success ? e.value : nil
        }

        func string(_ attribute: String) -> String? { value(attribute) as? String }
        func bool(_ attribute: String) -> Bool? { value(attribute) as? Bool }
        func int(_ attribute: String) -> Int? { (value(attribute) as? NSNumber)?.intValue }

        func status(_ attribute: String) -> AXBatchStatus {
            AXBatchStatus.from(axErrorCode: entry(attribute).code.rawValue)
        }
    }

    static func read(_ element: AXUIElement, attributes: [String], timeout: Float? = nil) -> Result {
        if let timeout {
            AXUIElementSetMessagingTimeout(element, timeout)
        }
        guard !attributes.isEmpty else { return Result(topError: .success, entries: [:]) }
        var rawValues: CFArray?
        let cfAttrs = attributes.map { $0 as CFString } as CFArray
        let top = AXUIElementCopyMultipleAttributeValues(element, cfAttrs, AXCopyMultipleAttributeOptions(rawValue: 0), &rawValues)
        guard top == .success, let values = rawValues else {
            return Result(topError: top == .success ? .failure : top, entries: [:])
        }
        let count = CFArrayGetCount(values)
        var entries: [String: (value: CFTypeRef?, code: AXError)] = Dictionary(minimumCapacity: attributes.count)
        for (i, attr) in attributes.enumerated() {
            guard i < count, let ptr = CFArrayGetValueAtIndex(values, i) else {
                entries[attr] = (nil, .noValue)
                continue
            }
            let obj = Unmanaged<AnyObject>.fromOpaque(ptr).takeUnretainedValue()
            let cfVal: CFTypeRef = obj
            if CFGetTypeID(cfVal) == AXValueGetTypeID() {
                let axVal = cfVal as! AXValue
                if AXValueGetType(axVal) == .axError {
                    var err = AXError.failure
                    AXValueGetValue(axVal, .axError, &err)
                    entries[attr] = (nil, err)
                    continue
                }
            }
            entries[attr] = (cfVal, .success)
        }
        return Result(topError: .success, entries: entries)
    }
}

/// What accessibility and the window server say about one process's windows right now: the facts the planner
/// decides on and the readings the delivery proof compares. Only reads. (`_AXUIElementGetWindow` is private; it is
/// looked up by name, and without it no window can be proven, so the route is refused.)
enum BackgroundAX {
    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError
    private static let getWindow: GetWindow? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
        .map { unsafeBitCast($0, to: GetWindow.self) }

    /// Short-lived window-server list cache (30 ms) to avoid hammering WindowServer multiple times inside a single
    /// request while keeping close-readback and post-wait checks fresh (`fresh: true`).
    private static let serverWindowListCache = ShortCache<[[String: Any]]>(ttl: 0.03)

    static func allServerWindows(fresh: Bool = false) -> [[String: Any]] {
        serverWindowListCache.get(fresh: fresh) {
            (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? []
        }
    }

    static func invalidateServerWindowCache() {
        serverWindowListCache.invalidate()
    }

    static var canMapWindows: Bool { getWindow != nil }

    /// Short timeout: an app that does not answer must not hold the queue.
    private static func app(_ pid: pid_t) -> AXUIElement {
        let e = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(e, 0.5)
        return e
    }

    static func windowID(of e: AXUIElement) -> UInt32? {
        guard let getWindow else { return nil }
        var id: UInt32 = 0
        return getWindow(e, &id) == .success && id != 0 ? id : nil
    }

    private static func copy(_ e: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var out: CFTypeRef?
        return AXUIElementCopyAttributeValue(e, attribute as CFString, &out) == .success ? out : nil
    }

    struct AppWindow {
        var element: AXUIElement
        var id: UInt32
        var minimized: Bool
    }

    /// A read with what the app answered, for a caller that must tell "none" from "didn't answer".
    private static func read(_ e: AXUIElement, _ attribute: String) -> (value: CFTypeRef?, code: AXError) {
        var out: CFTypeRef?
        let code = AXUIElementCopyAttributeValue(e, attribute as CFString, &out)
        return (code == .success ? out : nil, code)
    }

    /// The app's accessibility windows with their window-server ids, and how many it lists that cannot be mapped to
    /// one (a panel being made, a window `_AXUIElementGetWindow` has no answer for). The unmapped count is kept so a
    /// caller can fail closed: a key could land in a window nobody can name.
    static func windows(pid: pid_t) -> (mapped: [AppWindow], unmapped: Int) {
        let (raw, code) = read(app(pid), kAXWindowsAttribute)
        // A list that couldn't be read counts as one window nobody can name.
        guard code == .success || code == .noValue else { return ([], 1) }
        let list = (raw as? [AXUIElement]) ?? []
        var mapped: [AppWindow] = []
        var unmapped = 0
        for w in list {
            guard let id = windowID(of: w) else { unmapped += 1; continue }
            mapped.append(AppWindow(element: w, id: id, minimized: (copy(w, kAXMinimizedAttribute) as? Bool) ?? false))
        }
        return (mapped, unmapped)
    }

    /// How many sheets window `id` of `pid` holds now (AXSheet children, with a window number of their own or not); nil
    /// when it can't be told (the app didn't list it, a listed window is a sheet or has no number, or its children didn't
    /// answer), so a caller reads everything instead.
    static func sheetCount(pid: pid_t, window id: UInt32) -> Int? {
        let list = windows(pid: pid)
        guard list.unmapped == 0, !list.mapped.contains(where: { HandsAXTree.role($0.element) == "AXSheet" }),
              let el = list.mapped.first(where: { $0.id == id })?.element else { return nil }
        AXUIElementSetMessagingTimeout(el, 0.25)
        let kids = HandsAXTree.children(el)
        let found = HandsAXTree.sheets(kids.list)
        guard kids.readable, found.whole else { return nil }
        return found.list.count
    }

    /// The window's own state, for shortcuts that change the window and not an element (Save).
    /// Batched into one IPC call for title, edited, and children.
    static func windowReading(_ w: AXUIElement) -> WindowReading {
        let batch = AXBatch.read(w, attributes: [kAXTitleAttribute, "AXEdited", kAXChildrenAttribute])
        let title = batch.string(kAXTitleAttribute)
        let edited = batch.bool("AXEdited")
        let kids = (batch.value(kAXChildrenAttribute) as? [AXUIElement]) ?? []
        let sheets = kids.filter { (copy($0, kAXRoleAttribute) as? String) == "AXSheet" }.count
        return WindowReading(titleDigest: title.map(ElementReading.digest), edited: edited, sheets: sheets)
    }

    /// How far down the window's title bar reaches, from its top edge, in points: the lowest of its close, minimize
    /// and zoom buttons plus a margin. 0 for a window without them.
    /// Batched: 1 IPC for the three buttons on `w`, 1 IPC per button for position + size.
    static func titleBarHeight(_ w: AXUIElement, windowTop: CGFloat) -> CGFloat {
        let buttonNames = [kAXCloseButtonAttribute, kAXMinimizeButtonAttribute, kAXZoomButtonAttribute]
        let buttons = AXBatch.read(w, attributes: buttonNames)
        var bottom: CGFloat?
        for name in buttonNames {
            guard let b = buttons.value(name), CFGetTypeID(b) == AXUIElementGetTypeID() else { continue }
            let geom = AXBatch.read(b as! AXUIElement, attributes: [kAXPositionAttribute, kAXSizeAttribute])
            guard let p = geom.value(kAXPositionAttribute), let sz = geom.value(kAXSizeAttribute) else { continue }
            var pt = CGPoint.zero, size = CGSize.zero
            AXValueGetValue(p as! AXValue, .cgPoint, &pt)
            AXValueGetValue(sz as! AXValue, .cgSize, &size)
            bottom = max(bottom ?? 0, pt.y + size.height)
        }
        guard let bottom else { return 0 }
        return max(0, bottom - windowTop) + 6
    }

    /// The window an element is in: asked of the private call first, then of the element's own window attribute.
    static func placedWindow(of e: AXUIElement) -> UInt32? {
        if let id = windowID(of: e) { return id }
        if let w = copy(e, kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() { return windowID(of: w as! AXUIElement) }
        return nil
    }

    /// Where the app's keys go: its focused window, its focused element, and the window that element is in. An element
    /// that exists but cannot be placed is reported as such, never as "no element". Batched into 1 IPC on `app`.
    static func focus(pid: pid_t) -> (window: UInt32?, element: AXUIElement?, elementWindow: UInt32?, unplaced: Bool) {
        let a = app(pid)
        let batch = AXBatch.read(a, attributes: [kAXFocusedWindowAttribute, kAXFocusedUIElementAttribute])
        let window: UInt32? = batch.value(kAXFocusedWindowAttribute).flatMap {
            CFGetTypeID($0) == AXUIElementGetTypeID() ? windowID(of: $0 as! AXUIElement) : nil
        }
        let focusedEntry = batch.entry(kAXFocusedUIElementAttribute)
        guard let raw = focusedEntry.value, focusedEntry.code == .success, CFGetTypeID(raw) == AXUIElementGetTypeID() else {
            let unplaced = focusedEntry.code != .success && focusedEntry.code != .noValue && focusedEntry.code != .attributeUnsupported
            return (window, nil, nil, unplaced)
        }
        let el = raw as! AXUIElement
        let w = placedWindow(of: el)
        return (window, el, w, w == nil)
    }

    /// Whether `window` is the app's focused window and whether it is its main window (`AXFocusedWindow`, `AXMainWindow`),
    /// for the in-use rule: an accessibility action on a window that is neither may go ahead while the user uses the app.
    /// An app that says it has no such window answers false; one that can't be read, or a window that can't be mapped to an
    /// id, answers nil, which never lets an action through. Batched into 1 IPC on `app`.
    static func isFocusedOrMain(_ window: UInt32, pid: pid_t) -> (focused: Bool?, main: Bool?) {
        let a = app(pid)
        let batch = AXBatch.read(a, attributes: [kAXFocusedWindowAttribute, kAXMainWindowAttribute])
        func matches(_ attribute: String) -> Bool? {
            let entry = batch.entry(attribute)
            switch entry.code {
            case .success:
                guard let out = entry.value, CFGetTypeID(out) == AXUIElementGetTypeID(), let id = windowID(of: out as! AXUIElement) else { return nil }
                return id == window
            case .noValue: return false
            default: return nil
            }
        }
        return (matches(kAXFocusedWindowAttribute), matches(kAXMainWindowAttribute))
    }

    /// A reading of one element: what it is (role and the element's own hash), what it holds (hashed), what is selected.
    /// Batched into 1 IPC for role, value, selected range, and owning window.
    static func reading(of e: AXUIElement) -> ElementReading {
        let batch = AXBatch.read(e, attributes: [kAXRoleAttribute, kAXValueAttribute, kAXSelectedTextRangeAttribute, kAXWindowAttribute])
        let role = batch.string(kAXRoleAttribute) ?? ""
        var value: String?
        // Only a string or a number: other value types print with addresses and would differ on every read.
        if let v = batch.value(kAXValueAttribute) { value = (v as? String) ?? (v as? NSNumber).map { "\($0)" } }
        var selection: (Int, Int)?
        if let r = batch.value(kAXSelectedTextRangeAttribute), CFGetTypeID(r) == AXValueGetTypeID() {
            var range = CFRange()
            if AXValueGetValue(r as! AXValue, .cfRange, &range) { selection = (range.location, range.length) }
        }
        let placed: UInt32? = windowID(of: e) ?? batch.value(kAXWindowAttribute).flatMap {
            CFGetTypeID($0) == AXUIElementGetTypeID() ? windowID(of: $0 as! AXUIElement) : nil
        }
        return ElementReading.text(window: placed, identity: ElementReading.identity(role: role, element: CFHash(e)), value: value, selection: selection,
                                   attributes: value.flatMap { attributesDescription(e, length: $0.utf16.count) })
    }

    /// The text's attributes (fonts, underline...) run by run, as one string to hash. nil when the element does not answer.
    static func attributesDescription(_ e: AXUIElement, length: Int) -> String? {
        guard length > 0, length < 100_000 else { return nil }
        var range = CFRange(location: 0, length: length)
        guard let param = AXValueCreate(.cfRange, &range) else { return nil }
        var out: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(e, kAXAttributedStringForRangeParameterizedAttribute as CFString, param, &out) == .success,
              let attributed = out as? NSAttributedString else { return nil }
        var runs: [(range: NSRange, attributes: [AnyHashable: Any])] = []
        attributed.enumerateAttributes(in: NSRange(location: 0, length: attributed.length), options: []) { attrs, r, _ in
            runs.append((r, attrs as [AnyHashable: Any]))
        }
        return StableAttributes.runs(runs)
    }

    /// The window server's word on one window: its owner and its frame in screen coordinates. Windows parked
    /// out of view are listed too. Uses the short-lived server window cache unless `fresh` is requested.
    static func serverWindow(_ id: UInt32, fresh: Bool = false) -> (pid: Int32, frame: CGRect)? {
        let list = allServerWindows(fresh: fresh)
        for w in list where (w[kCGWindowNumber as String] as? Int) == Int(id) {
            guard let pid = w[kCGWindowOwnerPID as String] as? Int, let b = w[kCGWindowBounds as String] as? [String: Any],
                  let x = b["X"] as? CGFloat, let y = b["Y"] as? CGFloat, let width = b["Width"] as? CGFloat, let height = b["Height"] as? CGFloat else { return nil }
            return (Int32(pid), CGRect(x: x, y: y, width: width, height: height))
        }
        return nil
    }
}
