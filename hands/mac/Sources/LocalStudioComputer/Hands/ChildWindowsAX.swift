import AppKit
import ApplicationServices
import HandsCore

/// Reads an accessibility element into the shape the panel check needs. Only reads. Uses batched
/// `AXUIElementCopyMultipleAttributeValues` fetches so each node costs 1 IPC instead of 5-6, preserving
/// `AXTreeRead`'s exact bounded read and fail-closed sheet/dialog rules.
enum HandsAXTree {
    static let perLevel = AXTreeRead.perLevel
    static let timeout: Float = 0.25

    private static let nodeAttributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute]
    private static let nodeAttributesWithChildren = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXChildrenAttribute]
    private static let roleSubroleAttributes = [kAXRoleAttribute, kAXSubroleAttribute]

    /// The timeout is set on every element read: it holds only for the element it is set on, so a hung app's sheet read
    /// five levels down waited the system default at each one, on the main thread (#124 round 1 first-F4).
    private static func copy(_ e: AXUIElement, _ attribute: String) -> (CFTypeRef?, AXError) {
        AXUIElementSetMessagingTimeout(e, timeout)
        var out: CFTypeRef?
        let r = AXUIElementCopyAttributeValue(e, attribute as CFString, &out)
        return (r == .success ? out : nil, r)
    }

    private static func string(_ e: AXUIElement, _ attribute: String) -> String? { copy(e, attribute).0 as? String }

    static func role(_ e: AXUIElement) -> String? { string(e, kAXRoleAttribute) }

    /// A label's text.
    static func text(_ e: AXUIElement) -> String? {
        let batch = AXBatch.read(e, attributes: [kAXRoleAttribute, kAXValueAttribute], timeout: timeout)
        return batch.string(kAXRoleAttribute) == (kAXStaticTextRole as String) ? batch.string(kAXValueAttribute) : nil
    }

    /// What the window says it shows, and whether the app answered.
    static func document(_ e: AXUIElement) -> (path: String?, readable: Bool) {
        let (v, r) = copy(e, "AXDocument")
        return (v as? String, r == .success || r == .noValue || r == .attributeUnsupported)
    }

    /// Reads `(role, subrole)` in a single batched IPC call.
    static func roleAndSubrole(_ e: AXUIElement) -> (role: String?, subrole: String?) {
        let batch = AXBatch.read(e, attributes: roleSubroleAttributes, timeout: timeout)
        return (batch.string(kAXRoleAttribute), batch.string(kAXSubroleAttribute))
    }

    /// Reads a node's panel-relevant attributes (and optionally its children) in a single batched IPC call.
    /// Only fetches `AXValue` for `AXStaticText` so large text views are never copied needlessly.
    static func readNode(_ e: AXUIElement, needChildren: Bool) -> AXTreeRead.BatchedNode<AXUIElement> {
        let attrs = needChildren ? nodeAttributesWithChildren : nodeAttributes
        let batch = AXBatch.read(e, attributes: attrs, timeout: timeout)
        let role = batch.string(kAXRoleAttribute)
        let subrole = batch.string(kAXSubroleAttribute)
        let identifier = batch.string(kAXIdentifierAttribute)
        let title = batch.string(kAXTitleAttribute)
        let value = role == (kAXStaticTextRole as String) ? string(e, kAXValueAttribute) : nil
        let kids: [AXUIElement]
        let readable: Bool
        if needChildren {
            let entry = batch.entry(kAXChildrenAttribute)
            switch entry.code {
            case .success:
                kids = (entry.value as? [AXUIElement]) ?? []
                readable = true
            case .noValue, .attributeUnsupported:
                kids = []
                readable = true
            default:
                kids = []
                readable = false
            }
        } else {
            kids = []
            readable = true
        }
        return AXTreeRead.BatchedNode(role: role, subrole: subrole, identifier: identifier, title: title, value: value,
                                      children: kids, childrenReadable: readable)
    }

    /// The sheets among a window's own children, however many controls come before them, and whether all were looked at.
    static func sheets(_ kids: [AXUIElement]) -> (list: [AXUIElement], whole: Bool) {
        let read = AXTreeRead.windowChildrenBatched(kids, roleSubrole: roleAndSubrole)
        return (read.kids.filter { role($0) == "AXSheet" }, read.whole)
    }

    static func children(_ e: AXUIElement) -> (list: [AXUIElement], readable: Bool) {
        let (v, r) = copy(e, kAXChildrenAttribute)
        switch r {
        case .success: return ((v as? [AXUIElement]) ?? [], true)
        case .noValue, .attributeUnsupported: return ([], true)
        default: return ([], false)
        }
    }

    /// A window read `depth` levels down; any sheet met on the way, or the window itself when it is a dialog (or `deep`
    /// says so), is read to `AXTreeRead.childDepth` levels and must be read whole.
    static func node(_ e: AXUIElement, depth: Int, deep: Bool? = nil) -> AXNodeInfo {
        AXTreeRead.nodeBatched(e, depth: depth, deep: deep, roleSubrole: roleAndSubrole, readNode: readNode)
    }

    /// Whether a placed window is or holds an Open or Save panel (`PanelDetector.inspectBatched`).
    static func offLimits(_ e: AXUIElement, bundle: String) -> Bool {
        PanelDetector.inspectBatched(e, bundle: bundle, roleSubrole: roleAndSubrole, readNode: readNode)
    }

    /// Combined inspection for `ComputerHost.inspect`: reads AXDocument + root panel attributes + children in one IPC
    /// instead of separate `document`, `children`, and `offLimits` root calls.
    static func inspectWindow(_ e: AXUIElement, bundle: String) -> (document: String?, panel: Bool, readable: Bool) {
        let attrs = ["AXDocument", kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXChildrenAttribute]
        let batch = AXBatch.read(e, attributes: attrs, timeout: timeout)
        let docEntry = batch.entry("AXDocument")
        let docReadable = AXBatchStatus.from(axErrorCode: docEntry.code.rawValue).isReadable
        let kidsEntry = batch.entry(kAXChildrenAttribute)
        let kidsReadable = AXBatchStatus.from(axErrorCode: kidsEntry.code.rawValue).isReadable
        guard docReadable, kidsReadable, kidsEntry.code != .success || kidsEntry.value is [AXUIElement] else { return (nil, false, false) }

        let role = batch.string(kAXRoleAttribute)
        let rootNode = AXTreeRead.BatchedNode<AXUIElement>(
            role: role,
            subrole: batch.string(kAXSubroleAttribute),
            identifier: batch.string(kAXIdentifierAttribute),
            title: batch.string(kAXTitleAttribute),
            value: role == (kAXStaticTextRole as String) ? string(e, kAXValueAttribute) : nil,
            children: (kidsEntry.value as? [AXUIElement]) ?? [],
            childrenReadable: true
        )
        let asWindow = PanelDetector.readsAsWindow(bundle: bundle, identifier: rootNode.identifier)
        var usedRoot = false
        let tree = AXTreeRead.nodeBatched(e, depth: 1, deep: asWindow ? false : nil, roleSubrole: roleAndSubrole) { el, needChildren in
            if !usedRoot {
                usedRoot = true
                return rootNode
            }
            return readNode(el, needChildren: needChildren)
        }
        let panel = !tree.readable || PanelDetector.windowIsOffLimits(tree, asWindow: asWindow)
        return (docEntry.value as? String, panel, true)
    }
}

/// The windows of one process that the host does not place, as `ChildWindowRule` needs them: dialogs, alerts, palettes
/// (from the app's AXWindows) and sheets (children of its placed windows). Only reads, from the caller's thread; a short
/// timeout so a hung app costs a quarter second.
enum ChildWindowsAX {
    struct Reading {
        var children: [ChildWindowFacts]
        /// Placed windows that hold a sheet without a window number of its own, and which sheet (its element's identity): its
        /// elements are in that window's snapshot.
        var sheetsOn: [UInt32: Int]
        /// The app's main and focused windows at this look, for children whose own window is unknown (`ChildCollect.hint`).
        var main: UInt32? = nil
        var focused: UInt32? = nil
        /// Whether this look saw all of the app's windows (`ChildLook.complete`). One that didn't drops a child only once it
        /// aged out: a child it missed may still be there (#124 round 1 second-S1).
        var complete = true
        /// The placed windows whose children this look read, each the word on its own sheet; nil when all were (#330 first-F1).
        var sheetsRead: Set<UInt32>? = nil
    }

    static func read(pid: pid_t, placed: Set<UInt32>) -> Reading {
        // A system prompt's process is never read for an agent, by any path (rule 3).
        if isSystemPrompt(pid: pid) { return Reading(children: [], sheetsOn: [:]) }
        let app = AXUIElementCreateApplication(pid)
        // Batch windows + focused window + main window into 1 IPC call on `app`.
        let appBatch = AXBatch.read(app, attributes: [kAXWindowsAttribute, kAXFocusedWindowAttribute, kAXMainWindowAttribute], timeout: 0.25)
        let windowsEntry = appBatch.entry(kAXWindowsAttribute)
        guard windowsEntry.code == .success || windowsEntry.code == .noValue else {
            return Reading(children: [], sheetsOn: [:], complete: false, sheetsRead: [])
        }
        let list = (windowsEntry.value as? [AXUIElement]) ?? []
        var placedReadable = true, sheetsRead = Set<UInt32>()
        let running = NSRunningApplication(processIdentifier: pid)
        let name = running?.localizedName ?? "App", bundle = running?.bundleIdentifier ?? ""
        let process = running?.executableURL?.lastPathComponent ?? ""
        var sheetsOn: [UInt32: Int] = [:]

        func facts(_ el: AXUIElement, id: UInt32, parent: UInt32?) -> ChildWindowFacts {
            let batch = AXBatch.read(el, attributes: [kAXTitleAttribute, kAXSubroleAttribute, kAXRoleAttribute, kAXModalAttribute], timeout: 0.25)
            let title = batch.string(kAXTitleAttribute) ?? ""
            let subrole = batch.string(kAXSubroleAttribute)
            let role = batch.string(kAXRoleAttribute)
            let modalEntry = batch.entry(kAXModalAttribute)
            let modal = modalEntry.code == .success ? (modalEntry.value as? Bool) : nil
            // A sheet, dialog or alert (modal ones included) is read whole and checked as a possible file panel, or refused.
            let kind = ChildWindowRule.kind(role: role, subrole: subrole, modal: modal)
            let deep = kind == .sheet || kind == .dialog || kind == .alert
            return ChildWindowFacts(id: id, pid: pid, app: name, bundle: bundle, processName: process, title: title,
                                    role: role, subrole: subrole, modal: modal, parent: parent,
                                    panel: PanelDetector.childIsOffLimits(HandsAXTree.node(el, depth: 1, deep: deep ? true : nil), kind: kind))
        }

        // First every listed window and its attached sheets, then the children with their parents (`ChildCollect`), so a
        // sheet listed before its window still gets that window.
        var listed: [ChildCollect.Listed] = [], elements: [UInt32: AXUIElement] = [:]
        for el in list.prefix(ChildLook.maxWindows) {
            guard let id = BackgroundAX.windowID(of: el) else { continue }
            if placed.contains(id) {
                var sheets: [UInt32] = []
                let kids = HandsAXTree.children(el)
                let found = HandsAXTree.sheets(kids.list)
                if kids.readable && found.whole { sheetsRead.insert(id) } else { placedReadable = false }
                for c in found.list {
                    if let sid = BackgroundAX.windowID(of: c), sid != id {
                        sheets.append(sid)
                        if elements[sid] == nil { elements[sid] = c }
                    } else {
                        sheetsOn[id] = (sheetsOn[id] ?? 0) &* 31 &+ Int(bitPattern: CFHash(c))
                    }
                }
                listed.append(.init(id: id, placed: true, sheets: sheets))
            } else {
                var p: CFTypeRef?
                AXUIElementSetMessagingTimeout(el, 0.25)
                let axParent: UInt32? = AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &p) == .success && p != nil
                    && CFGetTypeID(p!) == AXUIElementGetTypeID() ? BackgroundAX.windowID(of: p as! AXUIElement) : nil
                listed.append(.init(id: id, placed: false, axParent: axParent))
                elements[id] = el
            }
        }
        // A panel that hides with its app in the background (Fonts) is left out of AXWindows but is the focused window.
        let focusedWinEl: AXUIElement? = appBatch.value(kAXFocusedWindowAttribute).flatMap {
            CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil
        }
        if let el = focusedWinEl, let id = BackgroundAX.windowID(of: el),
           HiddenPanel.unlisted(listed: listed.map(\.id) + Array(elements.keys), focused: id) != nil {
            listed.append(.init(id: id, placed: placed.contains(id)))
            elements[id] = el
        }
        let out = ChildCollect.assemble(listed).compactMap { c in elements[c.id].map { facts($0, id: c.id, parent: c.parent) } }
        // The app's main or focused window now: already fetched in `appBatch`.
        let unknown = out.contains { $0.parent == nil }
        let mainID: UInt32? = unknown ? appBatch.value(kAXMainWindowAttribute).flatMap {
            CFGetTypeID($0) == AXUIElementGetTypeID() ? BackgroundAX.windowID(of: $0 as! AXUIElement) : nil
        } : nil
        let focusedID: UInt32? = unknown ? focusedWinEl.flatMap(BackgroundAX.windowID(of:)) : nil
        return Reading(children: out, sheetsOn: sheetsOn, main: mainID, focused: focusedID,
                       complete: ChildLook.complete(listed: true, count: list.count, placedReadable: placedReadable), sheetsRead: sheetsRead)
    }

    /// The title and first texts of a dialog, alert or sheet `pid` shows, for saying why `open` got no window. Nil when it
    /// shows none, or can't be read.
    static func dialog(of pid: pid_t) -> String? {
        let look = read(pid: pid, placed: [])
        guard let d = look.children.first(where: { ["AXDialog", "AXSystemDialog"].contains($0.subrole) || $0.role == "AXSheet" }) else { return nil }
        let texts = element(pid: pid, id: d.id).map { HandsAXTree.children($0).list.compactMap(HandsAXTree.text) } ?? []
        let said = ([d.title] + texts).filter { !$0.isEmpty }.prefix(3).joined(separator: ": ")
        return said.isEmpty ? "untitled" : String(said.prefix(200))
    }

    /// Window `id` of `pid` as the app shows it now: in AXWindows, and whether it is the focused window.
    /// Batched into 1 IPC on `app`.
    private static func find(pid: pid_t, id: UInt32) -> (element: AXUIElement?, inWindows: Bool, focused: Bool) {
        let app = AXUIElementCreateApplication(pid)
        let batch = AXBatch.read(app, attributes: [kAXWindowsAttribute, kAXFocusedWindowAttribute], timeout: 0.25)
        let list = (batch.value(kAXWindowsAttribute) as? [AXUIElement]) ?? []
        let listed = list.first { BackgroundAX.windowID(of: $0) == id }
        let focused: AXUIElement? = batch.value(kAXFocusedWindowAttribute).flatMap {
            guard CFGetTypeID($0) == AXUIElementGetTypeID() else { return nil }
            let el = $0 as! AXUIElement
            return BackgroundAX.windowID(of: el) == id ? el : nil
        }
        return (listed ?? focused, listed != nil, focused != nil)
    }

    /// A child window the host doesn't place (a panel), hidden or not, for `Spaces.pressClose`.
    static func element(pid: pid_t, id: UInt32) -> AXUIElement? { find(pid: pid, id: id).element }

    /// Whether the app still shows child window `id` (`HiddenPanel.closed`): the window server keeps a closed panel.
    static func closed(pid: pid_t, id: UInt32) -> Bool {
        let f = find(pid: pid, id: id)
        return HiddenPanel.closed(inWindows: f.inWindows, focused: f.focused)
    }

    /// The process that owns a window number, and its name, from the window server (short-cached).
    static func owner(_ id: UInt32) -> (pid: pid_t, name: String)? {
        let list = BackgroundAX.allServerWindows()
        for w in list where (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id {
            guard let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { return nil }
            return (pid, w[kCGWindowOwnerName as String] as? String ?? "")
        }
        return nil
    }

    /// Whether `pid` shows macOS's authentication, password, keychain or permission prompts, by its bundle id, its
    /// executable or the window server's owner name. Read without touching accessibility.
    static func isSystemPrompt(pid: pid_t, serverName: String = "") -> Bool {
        let running = NSRunningApplication(processIdentifier: pid)
        let bundle = running?.bundleIdentifier ?? "", process = running?.executableURL?.lastPathComponent ?? ""
        return ChildWindowRule.isSystemPrompt(bundle: bundle, processName: process)
            || (!serverName.isEmpty && ChildWindowRule.isSystemPrompt(bundle: "", processName: serverName))
    }
}
