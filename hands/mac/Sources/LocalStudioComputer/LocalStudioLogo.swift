import AppKit
import CoreGraphics
import QuartzCore

/// Official Local Studio mark geometry (disc minus 4-lobe cloud, plus the 3 lobe-intersection leaves),
/// matching Local Studio's macOS design source (`LogoMark.swift` / `1-body.svg`).
enum LocalStudioLogo {
    static let extent: CGFloat = 525
    private static let lobe: CGFloat = 87
    private static let topLeft = CGPoint(x: 196.9, y: 187.0)
    private static let topRight = CGPoint(x: 327.1, y: 187.0)
    private static let bottomLeft = CGPoint(x: 131.7, y: 299.9)
    private static let bottomRight = CGPoint(x: 392.3, y: 299.9)
    private static let base = CGRect(x: 131.7, y: 244, width: 392.3 - 131.7, height: 386.7 - 244)

    static let cobalt = NSColor(srgbRed: 0x34 / 255.0, green: 0x6B / 255.0, blue: 0xF1 / 255.0, alpha: 1)
    static let gradientStops: [CGColor] = [
        NSColor(srgbRed: 0xB6 / 255.0, green: 0xC8 / 255.0, blue: 0xFF / 255.0, alpha: 1).cgColor,
        NSColor(srgbRed: 0x5B / 255.0, green: 0x84 / 255.0, blue: 0xFF / 255.0, alpha: 1).cgColor,
        NSColor(srgbRed: 0x2A / 255.0, green: 0x3F / 255.0, blue: 0xE0 / 255.0, alpha: 1).cgColor,
    ]
    static let gradientLocations: [CGFloat] = [0.0, 0.55, 1.0]

    private static func circle(_ center: CGPoint, _ radius: CGFloat) -> CGPath {
        CGPath(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2), transform: nil)
    }

    static let disc: CGPath = circle(CGPoint(x: 262.008, y: 262.008), 262.008)
    static let cloud: CGPath = [topRight, bottomLeft, bottomRight]
        .reduce(circle(topLeft, lobe)) { $0.union(circle($1, lobe)) }
        .union(CGPath(rect: base, transform: nil))
    static let leaves: [CGPath] = [
        circle(topLeft, lobe).intersection(circle(bottomLeft, lobe)),
        circle(topLeft, lobe).intersection(circle(topRight, lobe)),
        circle(topRight, lobe).intersection(circle(bottomRight, lobe)),
    ]
    static let mark: CGPath = leaves.reduce(disc.subtracting(cloud)) { $0.union($1) }
    static let markBox = CGRect(x: 0, y: 0, width: extent, height: extent)

    static func fitTransform(in bounds: CGRect, flipped: Bool) -> CGAffineTransform {
        let scale = min(bounds.width / markBox.width, bounds.height / markBox.height)
        let x = bounds.minX + (bounds.width - markBox.width * scale) * 0.5
        let y = bounds.minY + (bounds.height - markBox.height * scale) * 0.5
        if flipped {
            return CGAffineTransform(translationX: x, y: y).scaledBy(x: scale, y: scale)
        }
        return CGAffineTransform(translationX: x, y: y + markBox.height * scale).scaledBy(x: scale, y: -scale)
    }

    static func drawMark(in ctx: CGContext, rect: CGRect, flipped: Bool, gradient: Bool = false, tint: CGColor = cobalt.cgColor) {
        var transform = fitTransform(in: rect, flipped: flipped)
        guard let fitted = mark.copy(using: &transform) else { return }
        ctx.saveGState()
        ctx.setShouldAntialias(true)
        ctx.setAllowsAntialiasing(true)
        ctx.addPath(fitted)
        if gradient, let space = CGColorSpace(name: CGColorSpace.sRGB),
           let cgGradient = CGGradient(colorsSpace: space, colors: gradientStops as CFArray, locations: gradientLocations)
        {
            ctx.clip(using: .evenOdd)
            let start = flipped ? CGPoint(x: rect.minX + rect.width * 0.28, y: rect.minY + rect.height * 0.22)
                                : CGPoint(x: rect.minX + rect.width * 0.28, y: rect.maxY - rect.height * 0.22)
            let end = flipped ? CGPoint(x: rect.minX + rect.width * 0.72, y: rect.minY + rect.height * 0.80)
                              : CGPoint(x: rect.minX + rect.width * 0.72, y: rect.maxY - rect.height * 0.80)
            ctx.drawLinearGradient(cgGradient, start: start, end: end, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        } else {
            ctx.setFillColor(tint)
            ctx.fillPath(using: .evenOdd)
        }
        ctx.restoreGState()
    }

    /// Crisp Local Studio icon for dragging plain CLI executables (such as `local-studio-computer`) into System Settings.
    static func appIconImage(size: CGFloat = 32) -> NSImage {
        let img = NSImage(size: NSSize(width: size, height: size))
        img.lockFocus()
        defer { img.unlockFocus() }
        if let ctx = NSGraphicsContext.current?.cgContext {
            let inset = size * 0.04
            let rect = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
            let card = CGPath(roundedRect: rect, cornerWidth: size * 0.22, cornerHeight: size * 0.22, transform: nil)
            ctx.saveGState()
            ctx.setShouldAntialias(true)
            ctx.addPath(card)
            ctx.setFillColor(NSColor(srgbRed: 0x0E / 255.0, green: 0x13 / 255.0, blue: 0x24 / 255.0, alpha: 1).cgColor)
            ctx.fillPath()
            let markInset = size * 0.14
            let markRect = CGRect(x: markInset, y: markInset, width: size - markInset * 2, height: size - markInset * 2)
            drawMark(in: ctx, rect: markRect, flipped: false, gradient: true)
            ctx.restoreGState()
        }
        return img
    }
}

/// Vector Local Studio mark view, supporting static cobalt emblem or subtle pulsing three-leaf activity animation.
final class LocalStudioMarkView: NSView {
    var animated = false {
        didSet {
            if animated != oldValue { updateAnimation() }
        }
    }

    var useGradient = true {
        didSet { needsDisplay = true }
    }

    private let stage = CALayer()
    private let cloudLayer = CAShapeLayer()
    private let leafLayers = (0..<3).map { _ in CAShapeLayer() }

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.addSublayer(stage)
        stage.addSublayer(cloudLayer)
        leafLayers.forEach(stage.addSublayer)
        cloudLayer.fillColor = LocalStudioLogo.cobalt.cgColor
        cloudLayer.opacity = 0.24
        leafLayers.forEach { $0.fillColor = LocalStudioLogo.cobalt.cgColor }
        stage.isHidden = true
    }

    required init?(coder: NSCoder) { nil }

    override func layout() {
        super.layout()
        guard animated, bounds.width > 0, bounds.height > 0 else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        stage.frame = bounds
        var fit = LocalStudioLogo.fitTransform(in: bounds, flipped: false)
        cloudLayer.path = LocalStudioLogo.cloud.copy(using: &fit)
        for (layer, leaf) in zip(leafLayers, LocalStudioLogo.leaves) {
            guard let path = leaf.copy(using: &fit) else { continue }
            let box = path.boundingBoxOfPath
            var shift = CGAffineTransform(translationX: -box.minX, y: -box.minY)
            layer.bounds = CGRect(origin: .zero, size: box.size)
            layer.position = CGPoint(x: box.midX, y: box.midY)
            layer.path = path.copy(using: &shift)
        }
        CATransaction.commit()
    }

    override func draw(_ dirtyRect: NSRect) {
        guard !animated, let ctx = NSGraphicsContext.current?.cgContext else { return }
        LocalStudioLogo.drawMark(in: ctx, rect: bounds, flipped: true, gradient: useGradient)
    }

    private func updateAnimation() {
        stage.isHidden = !animated
        needsLayout = true
        needsDisplay = true
        leafLayers.forEach { $0.removeAllAnimations() }
        guard animated else { return }
        layoutSubtreeIfNeeded()
        let now = stage.convertTime(CACurrentMediaTime(), from: nil)
        let times: [NSNumber] = [0, 0.2, 0.45, 1]
        for (index, leaf) in leafLayers.enumerated() {
            let opacity = CAKeyframeAnimation(keyPath: "opacity")
            opacity.values = [0.3, 1.0, 0.3, 0.3]
            opacity.keyTimes = times
            let scale = CAKeyframeAnimation(keyPath: "transform.scale")
            scale.values = [0.86, 1.14, 0.92, 0.86]
            scale.keyTimes = times
            let group = CAAnimationGroup()
            group.animations = [opacity, scale]
            group.duration = 1.4
            group.repeatCount = .infinity
            group.beginTime = now + Double(index) * 0.2
            group.fillMode = .backwards
            leaf.add(group, forKey: "pulse")
        }
    }
}
