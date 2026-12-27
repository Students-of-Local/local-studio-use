import AppKit
import CoreGraphics
import HandsCore

// Native AppKit floating permission helper (`local-studio-computer grant`).
// Zero external dependencies: non-activating frosted panel with Local Studio's vector mark, native file drag-out
// for both `.app` bundles and CLI binaries, live System Settings tracking, and 250ms TCC polling.

enum PermissionGrantCLI {
    static func run(args: [String]) -> Int32 {
        if args.count == 2, ["--render-preview", "--render-preview-compact"].contains(args[0]) {
            return renderPreview(to: args[1], compact: args[0].hasSuffix("-compact"))
        }
        let options: PermissionHelper.GrantOptions
        switch PermissionHelper.parseGrantArgs(args) {
        case .failure(let error):
            let text = "local-studio-computer: \(error.message)\nusage: local-studio-computer grant [accessibility|screen-recording|all] [--no-ui] [--target <path>]\n"
            FileHandle.standardError.write(Data(text.utf8))
            return 2
        case .success(let parsed):
            options = parsed
        }

        let responsible = AccessibilityGrant.responsibleProgram()
        let env = ProcessInfo.processInfo.environment
        let ssh = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].contains { env[$0]?.isEmpty == false }
        let resolvedTargetPath = options.targetPath.flatMap {
            PermissionHelper.resolveTargetPath($0, helperPath: AccessibilityGrant.ownPath,
                                               responsiblePath: responsible.path, sshSession: ssh)
        }
        if options.targetPath != nil && resolvedTargetPath == nil {
            FileHandle.standardError.write(Data("Cannot verify the SSH program. Check lsu doctor.\n".utf8))
            return 1
        }
        let explicitTarget = resolvedTargetPath.map { AccessibilityGrant.program(at: $0) }
        let program = explicitTarget ?? responsible
        let externalTarget = explicitTarget != nil && program.path != responsible.path
        let target = PermissionHelper.dragTarget(for: URL(fileURLWithPath: program.path), displayName: program.name)
            ?? PermissionHelper.DragTarget(url: URL(fileURLWithPath: program.path), displayName: program.name, isAppBundle: !program.plain)
        if resolvedTargetPath != nil, !FileManager.default.fileExists(atPath: target.url.path) {
            let text = "local-studio-computer: target not found: \(target.url.path)\n"
            FileHandle.standardError.write(Data(text.utf8))
            return 2
        }
        let kinds = options.scope.kinds

        if options.noUI {
            return printStatus(kinds: kinds, target: target, externalTarget: externalTarget)
        }

        if !externalTarget {
            let missing = kinds.filter { !isGranted($0) }
            if missing.isEmpty {
                let names = kinds.map(\.title).joined(separator: " and ")
                print("\(target.displayName): \(names) already granted.")
                return 0
            }
        }

        // Only one guide can point at the active Settings pane. The OS releases the lock on exit.
        var directory = [CChar](repeating: 0, count: Int(PATH_MAX))
        let length = confstr(_CS_DARWIN_USER_TEMP_DIR, &directory, directory.count)
        guard length > 0 && length <= directory.count else { return 1 }
        let lockPath = (String(cString: directory) as NSString).appendingPathComponent("com.localstudio.use.grant.lock")
        let lock = open(lockPath, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            if lock >= 0 { close(lock) }
            FileHandle.standardError.write(Data("A permission guide may already be open. Finish or close it first.\n".utf8))
            return 1
        }
        defer { close(lock) }
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)

        let controller = PermissionFloaterController(kinds: kinds, target: target, externalTarget: externalTarget)
        let allGranted = controller.run()
        if allGranted {
            let names = kinds.map(\.title).joined(separator: " and ")
            print("\(target.displayName): \(names) granted.")
            return 0
        }
        if externalTarget { print("Check access from the original session with lsu grants --json.") }
        return externalTarget ? 0 : 1
    }

    static func isGranted(_ kind: PermissionHelper.PermissionKind) -> Bool {
        switch kind {
        case .accessibility: AXIsProcessTrusted()
        case .screenRecording: CGPreflightScreenCaptureAccess()
        }
    }

    private static func renderPreview(to path: String, compact: Bool) -> Int32 {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        let target = PermissionHelper.DragTarget(
            url: URL(fileURLWithPath: "/usr/libexec/sshd-session"),
            displayName: "sshd-session",
            isAppBundle: false
        )
        let panel = PermissionFloaterPanel(target: target, onClose: {}, onNext: {}, onOpenSettings: {})
        panel.configure(kind: .screenRecording, step: 1, total: 1, done: false, nextKind: nil, manualAdvance: true)
        if compact {
            let screen = CGRect(x: 0, y: 0, width: 1024, height: 768)
            let frame = PermissionHelper.frame(beside: screen, screens: [screen], size: PermissionHelper.floaterSize)
            panel.updateLayout(width: frame.width)
            panel.setFrame(frame, display: false)
        }
        guard let view = panel.contentView else { return 1 }
        view.layoutSubtreeIfNeeded()
        let bounds = view.bounds
        guard let rep = view.bitmapImageRepForCachingDisplay(in: bounds) else { return 1 }
        view.cacheDisplay(in: bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return 1 }
        do {
            try png.write(to: URL(fileURLWithPath: path))
            return 0
        } catch {
            FileHandle.standardError.write(Data("preview render failed: \(error)\n".utf8))
            return 1
        }
    }

    private static func printStatus(kinds: [PermissionHelper.PermissionKind], target: PermissionHelper.DragTarget, externalTarget: Bool) -> Int32 {
        var allOK = true
        for kind in kinds {
            if !externalTarget && isGranted(kind) {
                print("\(kind.title): granted (\(target.displayName))")
            } else {
                allOK = false
                print("\(kind.title): \(externalTarget ? "check in System Settings" : "missing")")
                print("  Open \(kind.settingsPath)")
                print("  Add and enable \(target.displayName) (\(target.url.path))")
            }
        }
        return allOK ? 0 : 1
    }
}

// MARK: - Palette

private enum FloaterPalette {
    static func adaptive(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
        }
    }

    static func hex(_ rgb: UInt32, alpha: CGFloat = 1) -> NSColor {
        NSColor(
            srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255.0,
            green: CGFloat((rgb >> 8) & 0xFF) / 255.0,
            blue: CGFloat(rgb & 0xFF) / 255.0,
            alpha: alpha
        )
    }

    static let cobalt = hex(0x346BF1)
    static let cobaltLight = adaptive(light: hex(0x1B4ED8), dark: hex(0x346BF1))
    static let cobaltSoft = adaptive(light: hex(0x1B4ED8, alpha: 0.10), dark: hex(0x346BF1, alpha: 0.20))
    static let cobaltBorder = adaptive(light: hex(0x1B4ED8, alpha: 0.48), dark: hex(0x346BF1, alpha: 0.68))
    static let surfaceTint = adaptive(light: hex(0xFFFFFF, alpha: 0.88), dark: hex(0x111318, alpha: 0.86))
    static let tileFill = adaptive(light: hex(0xF6F8FA, alpha: 0.96), dark: hex(0x1A1E26, alpha: 0.94))
    static let tileHoverFill = adaptive(light: hex(0xFFFFFF, alpha: 0.99), dark: hex(0x212733, alpha: 0.98))
    static let buttonFill = adaptive(light: hex(0xEFF2F6, alpha: 0.92), dark: hex(0x1D222B, alpha: 0.92))
    static let buttonHoverFill = adaptive(light: hex(0xE3E8EF, alpha: 0.98), dark: hex(0x28303D, alpha: 0.98))
    static let border = adaptive(light: hex(0xD8DEE4, alpha: 0.95), dark: hex(0x282E38, alpha: 0.95))
    static let text = adaptive(light: hex(0x1F2328), dark: hex(0xECECEC))
    static let muted = adaptive(light: hex(0x59636E), dark: hex(0x8B949E))
    static let done = adaptive(light: hex(0x1A7F37), dark: hex(0x56D364))
    static let doneSoft = adaptive(light: hex(0x1A7F37, alpha: 0.14), dark: hex(0x56D364, alpha: 0.18))
}

// MARK: - Crisp Vector Checkmark & Close Glyph

private final class CheckmarkBadgeView: NSView {
    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        ctx.setShouldAntialias(true)

        let inset = bounds.insetBy(dx: 1, dy: 1)
        ctx.setFillColor(FloaterPalette.doneSoft.cgColor)
        ctx.fillEllipse(in: inset)
        ctx.setStrokeColor(FloaterPalette.done.cgColor)
        ctx.setLineWidth(1.6)
        ctx.strokeEllipse(in: inset)

        let check = CGMutablePath()
        check.move(to: CGPoint(x: bounds.width * 0.30, y: bounds.height * 0.52))
        check.addLine(to: CGPoint(x: bounds.width * 0.44, y: bounds.height * 0.66))
        check.addLine(to: CGPoint(x: bounds.width * 0.71, y: bounds.height * 0.36))
        ctx.addPath(check)
        ctx.setLineWidth(2.4)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.strokePath()
        ctx.restoreGState()
    }
}

private final class GripDotsView: NSView {
    var highlighted = false { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        ctx.setShouldAntialias(true)
        let color = highlighted ? FloaterPalette.cobalt : FloaterPalette.muted.withAlphaComponent(0.65)
        ctx.setFillColor(color.cgColor)
        let r: CGFloat = 1.4
        for row in 0..<3 {
            for col in 0..<2 {
                let cx = 3.0 + CGFloat(col) * 5.0
                let cy = 3.5 + CGFloat(row) * 5.0
                ctx.fillEllipse(in: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2))
            }
        }
        ctx.restoreGState()
    }
}

private final class GhostButton: NSButton {
    private var hovered = false { didSet { updateStyle() } }
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 6
        font = .systemFont(ofSize: 11, weight: .medium)
        updateStyle()
    }

    required init?(coder: NSCoder) { nil }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); updateStyle() }

    func updateStyle() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = (hovered ? FloaterPalette.buttonHoverFill : FloaterPalette.buttonFill).cgColor
            layer?.borderWidth = 0.5
            layer?.borderColor = FloaterPalette.border.cgColor
            contentTintColor = FloaterPalette.text
        }
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font ?? NSFont.systemFont(ofSize: 11, weight: .medium),
            .foregroundColor: FloaterPalette.text,
        ]
        attributedTitle = NSAttributedString(string: title, attributes: attrs)
    }

    override var title: String {
        didSet { updateStyle() }
    }
}

private final class CloseGlyphButton: NSButton {
    private var hovered = false { didSet { needsDisplay = true } }
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        title = ""
        setAccessibilityLabel("Close permission helper")
    }

    required init?(coder: NSCoder) { nil }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        ctx.setShouldAntialias(true)
        if hovered {
            ctx.setFillColor(FloaterPalette.buttonHoverFill.cgColor)
            ctx.fillEllipse(in: bounds.insetBy(dx: 1, dy: 1))
        }
        let stroke = hovered ? FloaterPalette.text : FloaterPalette.muted
        ctx.setStrokeColor(stroke.cgColor)
        ctx.setLineWidth(1.4)
        ctx.setLineCap(.round)
        let pad: CGFloat = 6.5
        ctx.move(to: CGPoint(x: pad, y: pad))
        ctx.addLine(to: CGPoint(x: bounds.width - pad, y: bounds.height - pad))
        ctx.move(to: CGPoint(x: bounds.width - pad, y: pad))
        ctx.addLine(to: CGPoint(x: pad, y: bounds.height - pad))
        ctx.strokePath()
        ctx.restoreGState()
    }
}

// MARK: - Draggable Target Tile (NSDraggingSource)

private final class DraggableTargetTileView: NSView, NSDraggingSource {
    private let target: PermissionHelper.DragTarget
    private let iconView = NSImageView()
    private let nameLabel = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(labelWithString: "")
    private let gripView = GripDotsView()
    private let targetIcon: NSImage
    private var mouseDownPoint: NSPoint?
    private var didStartDrag = false
    var onFailedDrop: (() -> Void)?
    private var hovered = false { didSet { updateChrome() } }
    private var dragging = false { didSet { updateChrome() } }
    private var tracking: NSTrackingArea?

    init(target: PermissionHelper.DragTarget) {
        self.target = target
        let icon: NSImage
        if !target.isAppBundle {
            icon = LocalStudioLogo.appIconImage(size: 36)
        } else {
            icon = NSWorkspace.shared.icon(forFile: target.url.path)
            icon.size = NSSize(width: 36, height: 36)
        }
        self.targetIcon = icon
        super.init(frame: .zero)

        wantsLayer = true
        layer?.cornerRadius = 11
        layer?.borderWidth = 1.5

        iconView.image = icon
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.translatesAutoresizingMaskIntoConstraints = false

        nameLabel.stringValue = target.displayName
        nameLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        nameLabel.textColor = FloaterPalette.text
        nameLabel.lineBreakMode = .byTruncatingMiddle
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        nameLabel.translatesAutoresizingMaskIntoConstraints = false

        subtitleLabel.font = .systemFont(ofSize: 10.5, weight: .regular)
        subtitleLabel.textColor = FloaterPalette.muted
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        subtitleLabel.translatesAutoresizingMaskIntoConstraints = false

        gripView.translatesAutoresizingMaskIntoConstraints = false

        addSubview(iconView)
        addSubview(nameLabel)
        addSubview(subtitleLabel)
        addSubview(gripView)

        NSLayoutConstraint.activate([
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 36),
            iconView.heightAnchor.constraint(equalToConstant: 36),

            gripView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            gripView.centerYAnchor.constraint(equalTo: centerYAnchor),
            gripView.widthAnchor.constraint(equalToConstant: 12),
            gripView.heightAnchor.constraint(equalToConstant: 17),

            nameLabel.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 10),
            nameLabel.trailingAnchor.constraint(lessThanOrEqualTo: gripView.leadingAnchor, constant: -8),
            nameLabel.topAnchor.constraint(equalTo: topAnchor, constant: 8),

            subtitleLabel.leadingAnchor.constraint(equalTo: nameLabel.leadingAnchor),
            subtitleLabel.trailingAnchor.constraint(lessThanOrEqualTo: gripView.leadingAnchor, constant: -8),
            subtitleLabel.topAnchor.constraint(equalTo: nameLabel.bottomAnchor, constant: 1),
        ])

        update(compact: false)
        updateChrome()
    }

    required init?(coder: NSCoder) { nil }

    func update(compact: Bool) {
        nameLabel.font = .systemFont(ofSize: compact ? 11.5 : 13, weight: .semibold)
        subtitleLabel.stringValue = "Drag this icon"
        toolTip = target.url.path
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        frame.contains(point) ? self : nil
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: dragging ? .closedHand : .openHand)
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        window?.invalidateCursorRects(for: self)
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        window?.invalidateCursorRects(for: self)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateChrome()
    }

    private func updateChrome() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = ((hovered || dragging) ? FloaterPalette.tileHoverFill : FloaterPalette.tileFill).cgColor
            layer?.borderColor = ((hovered || dragging) ? FloaterPalette.cobaltBorder : FloaterPalette.border).cgColor
        }
        gripView.highlighted = hovered || dragging
    }

    override func mouseDown(with event: NSEvent) {
        mouseDownPoint = convert(event.locationInWindow, from: nil)
        didStartDrag = false
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDragged(with event: NSEvent) {
        guard !didStartDrag, let origin = mouseDownPoint else { return }
        let current = convert(event.locationInWindow, from: nil)
        let dist = hypot(current.x - origin.x, current.y - origin.y)
        guard dist >= 3 else { return }
        didStartDrag = true
        dragging = true
        window?.invalidateCursorRects(for: self)

        // NSURL natively conforms to NSPasteboardWriting with file URL representations accepted by System Settings.
        let item = NSDraggingItem(pasteboardWriter: target.url as NSURL)
        let preview = dragPreviewImage()
        let dragRect = NSRect(x: current.x - preview.size.width * 0.5, y: current.y - preview.size.height * 0.5,
                              width: preview.size.width, height: preview.size.height)
        item.setDraggingFrame(dragRect, contents: preview)
        beginDraggingSession(with: [item], event: event, source: self)
    }

    override func mouseUp(with event: NSEvent) {
        mouseDownPoint = nil
        didStartDrag = false
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        .copy
    }

    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        dragging = false
        mouseDownPoint = nil
        didStartDrag = false
        window?.invalidateCursorRects(for: self)
        if operation.isEmpty { onFailedDrop?() }
    }

    private func dragPreviewImage() -> NSImage {
        let size = NSSize(width: 48, height: 48)
        let image = NSImage(size: size)
        image.lockFocus()
        defer { image.unlockFocus() }
        let card = NSBezierPath(roundedRect: NSRect(origin: .zero, size: size).insetBy(dx: 2, dy: 2), xRadius: 11, yRadius: 11)
        FloaterPalette.tileFill.setFill()
        card.fill()
        FloaterPalette.cobalt.setStroke()
        card.lineWidth = 1.5
        card.stroke()
        targetIcon.draw(in: NSRect(x: 8, y: 8, width: 32, height: 32))
        return image
    }
}

// MARK: - Floating Non-Activating NSPanel

private final class PermissionFloaterPanel: NSPanel {
    private let effectView = NSVisualEffectView()
    private let tintView = NSView()
    private let activeContainer = NSView()
    private let doneContainer = NSView()

    private let markView = LocalStudioMarkView()
    private let brandLabel = NSTextField(labelWithString: "Local Studio Use")
    private let panePill = NSTextField(labelWithString: "")
    private let closeButton = CloseGlyphButton()
    private let tileView: DraggableTargetTileView
    private let instructionLabel = NSTextField(wrappingLabelWithString: "")
    private let settingsButton = GhostButton()
    private let revealButton = GhostButton()
    private let copyButton = GhostButton()
    private let nextButton = GhostButton()
    private let statusDot = NSView()
    private let statusLabel = NSTextField(labelWithString: "Waiting")

    private let checkBadge = CheckmarkBadgeView()
    private let doneTitleLabel = NSTextField(labelWithString: "")
    private let doneSubLabel = NSTextField(labelWithString: "")

    private let target: PermissionHelper.DragTarget
    private let onClose: () -> Void
    private let onNext: () -> Void
    private let onOpenSettings: () -> Void
    private var settingsWidthConstraint: NSLayoutConstraint?
    private var revealGapConstraint: NSLayoutConstraint?
    private var revealWidthConstraint: NSLayoutConstraint?
    private var copyResetTimer: Timer?
    private var manualAdvance = false
    private var hasNextStep = false
    private var currentKind: PermissionHelper.PermissionKind?
    private var stepLabel = ""
    private var failedDrop = false

    init(
        target: PermissionHelper.DragTarget,
        onClose: @escaping () -> Void,
        onNext: @escaping () -> Void,
        onOpenSettings: @escaping () -> Void
    ) {
        self.target = target
        self.onClose = onClose
        self.onNext = onNext
        self.onOpenSettings = onOpenSettings
        self.tileView = DraggableTargetTileView(target: target)

        let rect = NSRect(origin: .zero, size: PermissionHelper.floaterSize)
        super.init(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)

        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        level = .floating
        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = true
        hidesOnDeactivate = false
        isMovableByWindowBackground = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        buildUI()
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    private func buildUI() {
        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.cornerRadius = 16
        effectView.layer?.masksToBounds = true
        contentView = effectView

        tintView.wantsLayer = true
        tintView.layer?.cornerRadius = 16
        tintView.layer?.borderWidth = 1
        tintView.translatesAutoresizingMaskIntoConstraints = false
        effectView.addSubview(tintView)

        activeContainer.translatesAutoresizingMaskIntoConstraints = false
        doneContainer.translatesAutoresizingMaskIntoConstraints = false
        doneContainer.isHidden = true
        tintView.addSubview(activeContainer)
        tintView.addSubview(doneContainer)

        markView.translatesAutoresizingMaskIntoConstraints = false

        brandLabel.font = .systemFont(ofSize: 12, weight: .semibold)
        brandLabel.textColor = FloaterPalette.text
        brandLabel.translatesAutoresizingMaskIntoConstraints = false

        panePill.font = .systemFont(ofSize: 10.5, weight: .semibold)
        panePill.textColor = FloaterPalette.adaptive(light: FloaterPalette.hex(0x1B4ED8), dark: FloaterPalette.hex(0x7FA6FF))
        panePill.wantsLayer = true
        panePill.layer?.cornerRadius = 5
        panePill.alignment = .center
        panePill.lineBreakMode = .byTruncatingTail
        panePill.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        panePill.translatesAutoresizingMaskIntoConstraints = false

        closeButton.target = self
        closeButton.action = #selector(closePressed)
        closeButton.translatesAutoresizingMaskIntoConstraints = false

        tileView.translatesAutoresizingMaskIntoConstraints = false
        tileView.onFailedDrop = { [weak self] in
            self?.failedDrop = true
            self?.updateInstruction()
        }

        instructionLabel.font = .systemFont(ofSize: 11.5, weight: .medium)
        instructionLabel.textColor = FloaterPalette.text
        instructionLabel.maximumNumberOfLines = 3
        instructionLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        instructionLabel.translatesAutoresizingMaskIntoConstraints = false

        settingsButton.title = "Settings"
        settingsButton.target = self
        settingsButton.action = #selector(openSettingsPressed)
        settingsButton.translatesAutoresizingMaskIntoConstraints = false

        revealButton.title = "Reveal"
        revealButton.target = self
        revealButton.action = #selector(revealPressed)
        revealButton.translatesAutoresizingMaskIntoConstraints = false

        copyButton.title = "Copy path"
        copyButton.target = self
        copyButton.action = #selector(copyPathPressed)
        copyButton.translatesAutoresizingMaskIntoConstraints = false

        nextButton.title = "Next"
        nextButton.target = self
        nextButton.action = #selector(nextPressed)
        nextButton.isHidden = true
        nextButton.translatesAutoresizingMaskIntoConstraints = false

        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 3
        statusDot.layer?.backgroundColor = FloaterPalette.cobalt.cgColor
        statusDot.translatesAutoresizingMaskIntoConstraints = false

        statusLabel.font = .systemFont(ofSize: 10.5, weight: .medium)
        statusLabel.textColor = FloaterPalette.muted
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        for sub in [markView, brandLabel, panePill, closeButton, tileView, instructionLabel, settingsButton, revealButton, copyButton, nextButton, statusDot, statusLabel] {
            activeContainer.addSubview(sub)
        }

        checkBadge.translatesAutoresizingMaskIntoConstraints = false
        doneTitleLabel.font = .systemFont(ofSize: 14, weight: .semibold)
        doneTitleLabel.textColor = FloaterPalette.text
        doneTitleLabel.alignment = .center
        doneTitleLabel.translatesAutoresizingMaskIntoConstraints = false

        doneSubLabel.font = .systemFont(ofSize: 11.5, weight: .regular)
        doneSubLabel.textColor = FloaterPalette.muted
        doneSubLabel.alignment = .center
        doneSubLabel.translatesAutoresizingMaskIntoConstraints = false

        for sub in [checkBadge, doneTitleLabel, doneSubLabel] {
            doneContainer.addSubview(sub)
        }
        // The hidden confirmation must not force the drag panel wider than the Settings sidebar.
        for label in [doneTitleLabel, doneSubLabel] {
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            label.lineBreakMode = .byWordWrapping
            label.maximumNumberOfLines = 2
        }

        let settingsWidth = settingsButton.widthAnchor.constraint(equalToConstant: 60)
        let revealGap = revealButton.leadingAnchor.constraint(equalTo: settingsButton.trailingAnchor, constant: 5)
        let revealWidth = revealButton.widthAnchor.constraint(equalToConstant: 52)
        self.revealWidthConstraint = revealWidth
        self.settingsWidthConstraint = settingsWidth
        self.revealGapConstraint = revealGap

        NSLayoutConstraint.activate([
            tintView.topAnchor.constraint(equalTo: effectView.topAnchor),
            tintView.bottomAnchor.constraint(equalTo: effectView.bottomAnchor),
            tintView.leadingAnchor.constraint(equalTo: effectView.leadingAnchor),
            tintView.trailingAnchor.constraint(equalTo: effectView.trailingAnchor),

            activeContainer.topAnchor.constraint(equalTo: tintView.topAnchor),
            activeContainer.bottomAnchor.constraint(equalTo: tintView.bottomAnchor),
            activeContainer.leadingAnchor.constraint(equalTo: tintView.leadingAnchor),
            activeContainer.trailingAnchor.constraint(equalTo: tintView.trailingAnchor),

            doneContainer.topAnchor.constraint(equalTo: tintView.topAnchor),
            doneContainer.bottomAnchor.constraint(equalTo: tintView.bottomAnchor),
            doneContainer.leadingAnchor.constraint(equalTo: tintView.leadingAnchor),
            doneContainer.trailingAnchor.constraint(equalTo: tintView.trailingAnchor),

            markView.leadingAnchor.constraint(equalTo: activeContainer.leadingAnchor, constant: 12),
            markView.topAnchor.constraint(equalTo: activeContainer.topAnchor, constant: 10),
            markView.widthAnchor.constraint(equalToConstant: 18),
            markView.heightAnchor.constraint(equalToConstant: 18),

            brandLabel.leadingAnchor.constraint(equalTo: markView.trailingAnchor, constant: 6),
            brandLabel.centerYAnchor.constraint(equalTo: markView.centerYAnchor),

            panePill.leadingAnchor.constraint(equalTo: brandLabel.trailingAnchor, constant: 6),
            panePill.trailingAnchor.constraint(lessThanOrEqualTo: closeButton.leadingAnchor, constant: -6),
            panePill.centerYAnchor.constraint(equalTo: markView.centerYAnchor),
            panePill.heightAnchor.constraint(equalToConstant: 18),

            closeButton.trailingAnchor.constraint(equalTo: activeContainer.trailingAnchor, constant: -10),
            closeButton.centerYAnchor.constraint(equalTo: markView.centerYAnchor),
            closeButton.widthAnchor.constraint(equalToConstant: 20),
            closeButton.heightAnchor.constraint(equalToConstant: 20),

            tileView.topAnchor.constraint(equalTo: markView.bottomAnchor, constant: 8),
            tileView.leadingAnchor.constraint(equalTo: activeContainer.leadingAnchor, constant: 12),
            tileView.trailingAnchor.constraint(equalTo: activeContainer.trailingAnchor, constant: -12),
            tileView.heightAnchor.constraint(equalToConstant: 50),

            instructionLabel.topAnchor.constraint(equalTo: tileView.bottomAnchor, constant: 8),
            instructionLabel.leadingAnchor.constraint(equalTo: activeContainer.leadingAnchor, constant: 12),
            instructionLabel.trailingAnchor.constraint(equalTo: activeContainer.trailingAnchor, constant: -12),

            settingsButton.leadingAnchor.constraint(equalTo: activeContainer.leadingAnchor, constant: 12),
            settingsButton.bottomAnchor.constraint(equalTo: activeContainer.bottomAnchor, constant: -10),
            settingsWidth,
            settingsButton.heightAnchor.constraint(equalToConstant: 22),

            revealGap,
            revealButton.centerYAnchor.constraint(equalTo: settingsButton.centerYAnchor),
            revealWidth,
            revealButton.heightAnchor.constraint(equalToConstant: 22),

            copyButton.leadingAnchor.constraint(equalTo: revealButton.trailingAnchor, constant: 5),
            copyButton.centerYAnchor.constraint(equalTo: settingsButton.centerYAnchor),
            copyButton.widthAnchor.constraint(equalToConstant: 68),
            copyButton.heightAnchor.constraint(equalToConstant: 22),

            nextButton.trailingAnchor.constraint(equalTo: activeContainer.trailingAnchor, constant: -12),
            nextButton.centerYAnchor.constraint(equalTo: settingsButton.centerYAnchor),
            nextButton.widthAnchor.constraint(equalToConstant: 54),
            nextButton.heightAnchor.constraint(equalToConstant: 22),

            statusLabel.trailingAnchor.constraint(equalTo: activeContainer.trailingAnchor, constant: -12),
            statusLabel.centerYAnchor.constraint(equalTo: settingsButton.centerYAnchor),

            statusDot.trailingAnchor.constraint(equalTo: statusLabel.leadingAnchor, constant: -5),
            statusDot.centerYAnchor.constraint(equalTo: statusLabel.centerYAnchor),
            statusDot.widthAnchor.constraint(equalToConstant: 6),
            statusDot.heightAnchor.constraint(equalToConstant: 6),

            checkBadge.centerXAnchor.constraint(equalTo: doneContainer.centerXAnchor),
            checkBadge.topAnchor.constraint(equalTo: doneContainer.topAnchor, constant: 30),
            checkBadge.widthAnchor.constraint(equalToConstant: 42),
            checkBadge.heightAnchor.constraint(equalToConstant: 42),

            doneTitleLabel.topAnchor.constraint(equalTo: checkBadge.bottomAnchor, constant: 12),
            doneTitleLabel.leadingAnchor.constraint(equalTo: doneContainer.leadingAnchor, constant: 16),
            doneTitleLabel.trailingAnchor.constraint(equalTo: doneContainer.trailingAnchor, constant: -16),

            doneSubLabel.topAnchor.constraint(equalTo: doneTitleLabel.bottomAnchor, constant: 4),
            doneSubLabel.leadingAnchor.constraint(equalTo: doneContainer.leadingAnchor, constant: 16),
            doneSubLabel.trailingAnchor.constraint(equalTo: doneContainer.trailingAnchor, constant: -16),
        ])

        refreshColors()
    }

    func refreshColors() {
        effectView.effectiveAppearance.performAsCurrentDrawingAppearance {
            tintView.layer?.backgroundColor = FloaterPalette.surfaceTint.cgColor
            tintView.layer?.borderColor = FloaterPalette.border.cgColor
            panePill.layer?.backgroundColor = FloaterPalette.cobaltSoft.cgColor
            statusDot.layer?.backgroundColor = FloaterPalette.cobalt.cgColor
        }
    }

    func configure(
        kind: PermissionHelper.PermissionKind,
        step: Int,
        total: Int,
        done: Bool,
        nextKind: PermissionHelper.PermissionKind?,
        manualAdvance: Bool
    ) {
        self.manualAdvance = manualAdvance
        self.hasNextStep = nextKind != nil
        if currentKind != kind { failedDrop = false }
        currentKind = kind
        refreshColors()
        stepLabel = total > 1 ? " \(step)/\(total)" : ""
        updateInstruction()
        doneTitleLabel.stringValue = kind.doneLine(for: target.displayName)
        doneSubLabel.stringValue = nextKind.map { "Opening \($0.title) next..." } ?? "Ready for Local Studio Use"
        updateLayout(width: frame.width)

        if done && doneContainer.isHidden {
            doneContainer.alphaValue = 0
            doneContainer.isHidden = false
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                activeContainer.animator().alphaValue = 0
                doneContainer.animator().alphaValue = 1
            } completionHandler: { [weak self] in
                self?.activeContainer.isHidden = true
            }
        } else if !done && !doneContainer.isHidden {
            activeContainer.alphaValue = 0
            activeContainer.isHidden = false
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                doneContainer.animator().alphaValue = 0
                activeContainer.animator().alphaValue = 1
            } completionHandler: { [weak self] in
                self?.doneContainer.isHidden = true
            }
        }
    }

    private func updateInstruction() {
        instructionLabel.stringValue = failedDrop
            ? "Copy path. Click +, press ⇧⌘G, paste, add it and turn it on."
            : "Drop it into the Settings list, then turn it on."
    }

    func updateLayout(width: CGFloat) {
        let compact = width < 240
        if let kind = currentKind {
            panePill.stringValue = "  \(kind.title)\(compact ? "" : stepLabel)  "
        }
        tileView.update(compact: compact)
        brandLabel.stringValue = compact ? "" : "Local Studio Use"
        settingsButton.isHidden = compact
        settingsWidthConstraint?.constant = compact ? 0 : 60
        revealGapConstraint?.constant = compact ? (manualAdvance ? -5 : 0) : 5
        revealWidthConstraint?.constant = compact && manualAdvance ? 0 : 52
        if manualAdvance {
            statusDot.isHidden = true
            statusLabel.isHidden = true
            nextButton.title = hasNextStep ? "Next" : "Done"
            nextButton.isHidden = false
            revealButton.isHidden = compact
        } else {
            revealButton.isHidden = false
            nextButton.isHidden = true
            statusDot.isHidden = compact
            statusLabel.isHidden = compact
        }
    }

    @objc private func openSettingsPressed() {
        onOpenSettings()
    }

    @objc private func revealPressed() {
        NSWorkspace.shared.activateFileViewerSelecting([target.url])
    }

    @objc private func copyPathPressed() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(target.url.path, forType: .string)
        copyButton.title = "Copied"
        copyResetTimer?.invalidate()
        copyResetTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
            self?.copyButton.title = "Copy path"
        }
    }

    @objc private func nextPressed() {
        onNext()
    }

    @objc private func closePressed() {
        onClose()
    }
}

// MARK: - Live Tracking & Polling Controller

private final class PermissionFloaterController {
    private let target: PermissionHelper.DragTarget
    private let externalTarget: Bool
    private var flow: PermissionHelper.Flow
    private var panel: PermissionFloaterPanel?
    private var timer: Timer?
    private var lastFrame: CGRect?
    private var allGranted = false
    private var dismissed = false
    private var screenRecordingLiveGranted = false
    private var lastScreenProbeTime: TimeInterval = 0
    private var screenProbeInFlight = false
    private let probeQueue = DispatchQueue(label: "local-studio-computer.grant-probe")

    init(kinds: [PermissionHelper.PermissionKind], target: PermissionHelper.DragTarget, externalTarget: Bool = false) {
        self.target = target
        self.externalTarget = externalTarget
        self.screenRecordingLiveGranted = !externalTarget && PermissionGrantCLI.isGranted(.screenRecording)
        let initialCheck: (PermissionHelper.PermissionKind) -> Bool = { kind in
            externalTarget ? false : PermissionGrantCLI.isGranted(kind)
        }
        self.flow = PermissionHelper.Flow(
            kinds: kinds,
            isGranted: initialCheck,
            now: ProcessInfo.processInfo.systemUptime,
            waitTimeout: 300
        )
    }

    private func liveIsGranted(_ kind: PermissionHelper.PermissionKind) -> Bool {
        if externalTarget { return false }
        switch kind {
        case .accessibility:
            return AXIsProcessTrusted()
        case .screenRecording:
            if screenRecordingLiveGranted { return true }
            if CGPreflightScreenCaptureAccess() {
                screenRecordingLiveGranted = true
                return true
            }
            return false
        }
    }

    private func maybeProbeScreenRecording(now: TimeInterval) {
        guard !externalTarget, !screenRecordingLiveGranted, !screenProbeInFlight else { return }
        guard flow.current == .screenRecording else { return }
        guard now - lastScreenProbeTime >= 0.75 else { return }
        lastScreenProbeTime = now
        screenProbeInFlight = true
        // Spawn a fresh child probe using our verified absolute executable path so macOS SkyLight does not serve a
        // stale per-process negative cache and `$PATH` invocations never resolve relative to the working directory.
        let ownPath = AccessibilityGrant.ownPath
        guard ownPath.hasPrefix("/") else {
            screenProbeInFlight = false
            return
        }
        let exe = URL(fileURLWithPath: ownPath).resolvingSymlinksInPath()
        guard exe.isFileURL, exe.path.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: exe.path) else {
            screenProbeInFlight = false
            return
        }
        probeQueue.async { [weak self] in
            let proc = Process()
            proc.executableURL = exe
            proc.arguments = ["grant", "screen-recording", "--no-ui"]
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            let ok: Bool
            do {
                try proc.run()
                proc.waitUntilExit()
                ok = proc.terminationStatus == 0
            } catch {
                ok = false
            }
            DispatchQueue.main.async {
                guard let self else { return }
                self.screenProbeInFlight = false
                if ok { self.screenRecordingLiveGranted = true }
            }
        }
    }

    func run() -> Bool {
        guard let first = flow.current else { return true }
        let floater = PermissionFloaterPanel(
            target: target,
            onClose: { [weak self] in
                self?.dismiss(allGranted: false)
            },
            onNext: { [weak self] in
                self?.advanceManual()
            },
            onOpenSettings: { [weak self] in
                guard let self, let current = self.flow.current else { return }
                self.flow.resetWait(now: ProcessInfo.processInfo.systemUptime)
                self.openPane(current)
            }
        )
        self.panel = floater
        let initialScreens = NSScreen.screens.map(\.visibleFrame)
        let startFrame = PermissionHelper.fallbackFrame(screens: initialScreens, size: PermissionHelper.floaterSize)
        floater.setFrame(startFrame, display: true)
        floater.configure(kind: first, step: flow.stepNumber, total: flow.totalSteps, done: false,
                          nextKind: flow.nextPending, manualAdvance: externalTarget)
        floater.orderFrontRegardless()
        lastFrame = startFrame
        openPane(first)

        timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            self?.tick()
        }
        if let timer {
            RunLoop.main.add(timer, forMode: .common)
        }
        tick()
        if !dismissed {
            NSApp.run()
        }
        return allGranted
    }

    private func advanceManual() {
        let now = ProcessInfo.processInfo.systemUptime
        switch flow.advance(now: now) {
        case .openPane(let next):
            openPane(next)
            updatePanel(settingsRect: currentSettingsRect())
        case .finished(let ok):
            dismiss(allGranted: ok)
        case .none:
            break
        }
    }

    private func openPane(_ kind: PermissionHelper.PermissionKind) {
        NSWorkspace.shared.open(kind.paneURL)
    }

    private func tick() {
        let now = ProcessInfo.processInfo.systemUptime
        maybeProbeScreenRecording(now: now)
        let settingsRect = currentSettingsRect()
        let transition = flow.step(now: now, settings: settingsRect, isGranted: liveIsGranted)

        switch transition {
        case .openPane(let next):
            openPane(next)
            updatePanel(settingsRect: settingsRect)
        case .finished(let ok):
            dismiss(allGranted: ok)
        case .none:
            updatePanel(settingsRect: settingsRect)
        }
    }

    private func updatePanel(settingsRect: CGRect?) {
        guard let panel, let kind = flow.current else { return }
        let visible = PermissionHelper.isVisible(flow.phase)
        if !visible {
            // Keep the drag icon visible at fallbackFrame while System Settings is opening (.waiting).
            if case .waiting = flow.phase {
                panel.configure(
                    kind: kind,
                    step: flow.stepNumber,
                    total: flow.totalSteps,
                    done: false,
                    nextKind: flow.nextPending,
                    manualAdvance: externalTarget
                )
                if !panel.isVisible { panel.orderFrontRegardless() }
                return
            }
            if panel.isVisible { panel.orderOut(nil) }
            return
        }
        let isDone: Bool = {
            if case .done = flow.phase { return true }
            return false
        }()
        panel.configure(
            kind: kind,
            step: flow.stepNumber,
            total: flow.totalSteps,
            done: isDone,
            nextKind: flow.nextPending,
            manualAdvance: externalTarget
        )

        if let settingsRect {
            let screens = NSScreen.screens.map(\.visibleFrame)
            let desired = PermissionHelper.frame(beside: settingsRect, screens: screens, size: PermissionHelper.floaterSize)
            let moved = lastFrame.map {
                abs($0.origin.x - desired.origin.x) > 1 || abs($0.origin.y - desired.origin.y) > 1
                    || abs($0.width - desired.width) > 1 || abs($0.height - desired.height) > 1
            } ?? true
            if moved {
                panel.updateLayout(width: desired.width)
                panel.setFrame(desired, display: true, animate: lastFrame != nil)
                lastFrame = desired
            }
        }
        if !panel.isVisible {
            panel.orderFrontRegardless()
        }
    }

    private func currentSettingsRect() -> CGRect? {
        let pids = Set(NSWorkspace.shared.runningApplications
            .filter { $0.bundleIdentifier == PermissionHelper.settingsBundleID }
            .map(\.processIdentifier))
        guard !pids.isEmpty else { return nil }
        let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let windows: [PermissionHelper.ServerWindow] = raw.compactMap { w in
            guard let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue,
                  let b = (w[kCGWindowBounds as String] as? NSDictionary).flatMap({ CGRect(dictionaryRepresentation: $0) }) else { return nil }
            return PermissionHelper.ServerWindow(pid: pid, layer: layer, alpha: alpha, bounds: b)
        }
        guard let serverBounds = PermissionHelper.settingsWindow(in: windows, pids: pids) else { return nil }
        let mainHeight = NSScreen.screens.first(where: { $0.frame.origin == .zero })?.frame.height
            ?? NSScreen.main?.frame.height ?? 900
        return PermissionHelper.appKitRect(serverBounds, mainDisplayHeight: mainHeight)
    }

    private func dismiss(allGranted: Bool) {
        guard !dismissed else { return }
        dismissed = true
        self.allGranted = allGranted
        flow.dismiss()
        timer?.invalidate()
        timer = nil
        panel?.orderOut(nil)
        panel = nil
        NSApp.stop(nil)
        // Wake NSApp.run immediately with a no-op application event.
        if let wakeup = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [],
                                           timestamp: 0, windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0) {
            NSApp.postEvent(wakeup, atStart: true)
        }
    }
}
