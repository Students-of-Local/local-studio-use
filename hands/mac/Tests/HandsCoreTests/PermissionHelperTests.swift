import XCTest
import HandsCore

final class PermissionHelperTests: XCTestCase {
    func testPermissionKindsHaveExpectedPaneURLsAndCopy() {
        XCTAssertEqual(
            PermissionHelper.PermissionKind.accessibility.paneURL.absoluteString,
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        )
        XCTAssertEqual(
            PermissionHelper.PermissionKind.screenRecording.paneURL.absoluteString,
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        )
        XCTAssertEqual(
            PermissionHelper.PermissionKind.accessibility.instruction(for: "Terminal"),
            "Drag Terminal into Accessibility, then switch it on"
        )
        XCTAssertEqual(
            PermissionHelper.PermissionKind.screenRecording.instruction(for: "local-studio-computer"),
            "Drag local-studio-computer into Screen Recording, then switch it on"
        )
        XCTAssertEqual(PermissionHelper.PermissionKind.accessibility.doneLine(for: "Local Studio"), "Local Studio is on")
        XCTAssertEqual(PermissionHelper.PermissionKind.screenRecording.doneLine(for: "T3 Code"), "T3 Code is on")
        XCTAssertEqual(PermissionHelper.PermissionKind.accessibility.instruction(for: ""), "Drag Local Studio into Accessibility, then switch it on")
    }

    func testDragTargetSupportsAppBundlesNestedExecutablesAndCLIBinaries() {
        let appURL = URL(fileURLWithPath: "/Applications/Local Studio.app")
        let appTarget = PermissionHelper.dragTarget(for: appURL)
        XCTAssertEqual(appTarget, PermissionHelper.DragTarget(url: appURL, displayName: "Local Studio", isAppBundle: true))
        XCTAssertEqual(PermissionHelper.dragURL(bundleURL: appURL), appURL)

        let nestedExe = URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal")
        let nestedTarget = PermissionHelper.dragTarget(for: nestedExe)
        XCTAssertEqual(
            nestedTarget,
            PermissionHelper.DragTarget(url: URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app"), displayName: "Terminal", isAppBundle: true)
        )

        let cliURL = URL(fileURLWithPath: "/Users/alice/.local/bin/local-studio-computer")
        let cliTarget = PermissionHelper.dragTarget(for: cliURL)
        XCTAssertEqual(cliTarget, PermissionHelper.DragTarget(url: cliURL, displayName: "local-studio-computer", isAppBundle: false))
        XCTAssertNil(PermissionHelper.dragURL(bundleURL: cliURL))

        let nonFile = URL(string: "https://example.com/app")!
        XCTAssertNil(PermissionHelper.dragTarget(for: nonFile))
        XCTAssertNil(PermissionHelper.dragTarget(for: URL(fileURLWithPath: "/")))
    }

    func testParseGrantArgsHandlesAllScopesAndNoUI() {
        XCTAssertEqual(PermissionHelper.parseGrantArgs([]), .success(.init(scope: .all, noUI: false)))
        XCTAssertEqual(PermissionHelper.parseGrantArgs(["--no-ui"]), .success(.init(scope: .all, noUI: true)))
        XCTAssertEqual(PermissionHelper.parseGrantArgs(["accessibility"]), .success(.init(scope: .accessibility, noUI: false)))
        XCTAssertEqual(PermissionHelper.parseGrantArgs(["screen-recording", "--no-ui"]), .success(.init(scope: .screenRecording, noUI: true)))
        XCTAssertEqual(PermissionHelper.parseGrantArgs(["--no-ui", "screen_recording"]), .success(.init(scope: .screenRecording, noUI: true)))
        XCTAssertEqual(PermissionHelper.parseGrantArgs(["all"]), .success(.init(scope: .all, noUI: false)))

        if case .success = PermissionHelper.parseGrantArgs(["--bogus"]) {
            XCTFail("unknown option should fail")
        }
        if case .success = PermissionHelper.parseGrantArgs(["accessibility", "screen-recording"]) {
            XCTFail("duplicate scopes should fail")
        }
    }

    func testSinglePanePhaseTransitions() {
        let rect = CGRect(x: 200, y: 200, width: 715, height: 600)
        var phase: PermissionHelper.Phase = .waiting(since: 10)
        XCTAssertFalse(PermissionHelper.isVisible(phase))

        // Waiting timeout closes quietly.
        XCTAssertEqual(PermissionHelper.step(phase, now: 19, settings: nil, granted: false), .closed)
        // Already granted while waiting closes immediately without flashing UI.
        XCTAssertEqual(PermissionHelper.step(phase, now: 11, settings: nil, granted: true), .closed)

        // Settings appears -> showing.
        phase = PermissionHelper.step(phase, now: 11, settings: rect, granted: false)
        XCTAssertEqual(phase, .showing(missingSince: nil))
        XCTAssertTrue(PermissionHelper.isVisible(phase))

        // Brief flicker during pane switch (< goneAfter) stays showing and recovers.
        phase = PermissionHelper.step(phase, now: 12, settings: nil, granted: false)
        XCTAssertEqual(phase, .showing(missingSince: 12))
        phase = PermissionHelper.step(phase, now: 12.5, settings: rect, granted: false)
        XCTAssertEqual(phase, .showing(missingSince: nil))

        // Settings closed for >= goneAfter -> closed.
        let disappearing = PermissionHelper.step(phase, now: 13, settings: nil, granted: false)
        XCTAssertEqual(PermissionHelper.step(disappearing, now: 13.9, settings: nil, granted: false), .closed)

        // Grant flips ON -> done dwell for successFor -> closed.
        phase = PermissionHelper.step(phase, now: 14, settings: rect, granted: true)
        XCTAssertEqual(phase, .done(since: 14))
        XCTAssertTrue(PermissionHelper.isVisible(phase))
        XCTAssertEqual(PermissionHelper.step(phase, now: 15.0, settings: rect, granted: true), .done(since: 14))
        XCTAssertEqual(PermissionHelper.step(phase, now: 15.25, settings: rect, granted: true), .closed)
    }

    func testMultiPermissionFlowAdvancesFromAccessibilityToScreenRecording() {
        let rect = CGRect(x: 200, y: 200, width: 715, height: 600)
        var granted: Set<PermissionHelper.PermissionKind> = []

        var flow = PermissionHelper.Flow(kinds: [.accessibility, .screenRecording], isGranted: { granted.contains($0) }, now: 0)
        XCTAssertEqual(flow.current, .accessibility)
        XCTAssertEqual(flow.nextPending, .screenRecording)
        XCTAssertEqual(flow.stepNumber, 1)
        XCTAssertEqual(flow.totalSteps, 2)

        // System Settings opens -> showing Accessibility.
        XCTAssertEqual(flow.step(now: 0.5, settings: rect, isGranted: { granted.contains($0) }), .none)
        XCTAssertEqual(flow.phase, .showing(missingSince: nil))

        // User enables Accessibility -> done dwell.
        granted.insert(.accessibility)
        XCTAssertEqual(flow.step(now: 1.0, settings: rect, isGranted: { granted.contains($0) }), .none)
        XCTAssertEqual(flow.phase, .done(since: 1.0))

        // After 1.2s done dwell -> smoothly opens Screen Recording pane.
        XCTAssertEqual(flow.step(now: 2.3, settings: rect, isGranted: { granted.contains($0) }), .openPane(.screenRecording))
        XCTAssertEqual(flow.current, .screenRecording)
        XCTAssertNil(flow.nextPending)
        XCTAssertEqual(flow.stepNumber, 2)
        XCTAssertEqual(flow.phase, .waiting(since: 2.3))

        // Screen Recording pane visible -> user enables it -> done dwell -> finished(allGranted: true).
        XCTAssertEqual(flow.step(now: 2.6, settings: rect, isGranted: { granted.contains($0) }), .none)
        granted.insert(.screenRecording)
        XCTAssertEqual(flow.step(now: 3.0, settings: rect, isGranted: { granted.contains($0) }), .none)
        XCTAssertEqual(flow.phase, .done(since: 3.0))
        XCTAssertEqual(flow.step(now: 4.3, settings: rect, isGranted: { granted.contains($0) }), .finished(allGranted: true))
        XCTAssertTrue(flow.isFinished)
    }

    func testMultiPermissionFlowSkipsAlreadyGrantedAndStopsWhenSettingsCloses() {
        let rect = CGRect(x: 200, y: 200, width: 715, height: 600)
        let already: Set<PermissionHelper.PermissionKind> = [.accessibility]
        var flow = PermissionHelper.Flow(kinds: [.accessibility, .screenRecording], isGranted: { already.contains($0) }, now: 0)
        XCTAssertEqual(flow.current, .screenRecording)
        XCTAssertEqual(flow.totalSteps, 1)

        // Settings opens, then closes without granting -> finished(allGranted: false).
        _ = flow.step(now: 0.5, settings: rect, isGranted: { already.contains($0) })
        _ = flow.step(now: 1.0, settings: nil, isGranted: { already.contains($0) })
        XCTAssertEqual(flow.step(now: 2.0, settings: nil, isGranted: { already.contains($0) }), .finished(allGranted: false))

        // Already all granted starts finished immediately.
        let doneFlow = PermissionHelper.Flow(kinds: [.accessibility, .screenRecording], isGranted: { _ in true }, now: 0)
        XCTAssertTrue(doneFlow.isFinished)
    }

    func testFramePlacementNeverOverlapsSystemSettingsListArea() {
        let screens = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
        let cases: [(name: String, settings: CGRect, screens: [CGRect])] = [
            ("room on right", CGRect(x: 100, y: 150, width: 715, height: 600), screens),
            ("pushed right, room on left", CGRect(x: 700, y: 150, width: 715, height: 600), screens),
            ("wide centered, room below", CGRect(x: 120, y: 240, width: 1200, height: 550), screens),
            ("wide bottom, room above", CGRect(x: 120, y: 20, width: 1200, height: 600), screens),
            ("fills entire screen, sidebar fallback", CGRect(x: 0, y: 0, width: 1440, height: 900), screens),
            ("tight laptop screen", CGRect(x: 0, y: 0, width: 715, height: 520), [CGRect(x: 0, y: 0, width: 715, height: 520)]),
            ("second monitor", CGRect(x: 1540, y: 120, width: 715, height: 600), [screens[0], CGRect(x: 1440, y: 0, width: 1440, height: 900)]),
        ]
        for c in cases {
            let panel = PermissionHelper.frame(beside: c.settings, screens: c.screens)
            let list = PermissionHelper.listArea(of: c.settings)
            XCTAssertTrue(panel.intersection(list).isNull || panel.intersection(list).isEmpty,
                          "\(c.name): panel \(panel) overlapped listArea \(list)")
        }
    }

    func testSettingsWindowSelectionAndCoordinateFlip() {
        let windows = [
            PermissionHelper.ServerWindow(pid: 99, layer: 0, alpha: 1, bounds: CGRect(x: 0, y: 0, width: 1200, height: 900)), // wrong pid
            PermissionHelper.ServerWindow(pid: 42, layer: 3, alpha: 1, bounds: CGRect(x: 100, y: 100, width: 800, height: 700)), // wrong layer
            PermissionHelper.ServerWindow(pid: 42, layer: 0, alpha: 0, bounds: CGRect(x: 100, y: 100, width: 800, height: 700)), // invisible
            PermissionHelper.ServerWindow(pid: 42, layer: 0, alpha: 1, bounds: CGRect(x: 300, y: 200, width: 260, height: 180)), // sheet/auth too small
            PermissionHelper.ServerWindow(pid: 42, layer: 0, alpha: 1, bounds: CGRect(x: 150, y: 120, width: 715, height: 600)), // main window
        ]
        let picked = PermissionHelper.settingsWindow(in: windows, pids: [42])
        XCTAssertEqual(picked, CGRect(x: 150, y: 120, width: 715, height: 600))
        XCTAssertEqual(
            PermissionHelper.appKitRect(CGRect(x: 150, y: 120, width: 715, height: 600), mainDisplayHeight: 900),
            CGRect(x: 150, y: 180, width: 715, height: 600)
        )
    }

    func testDragURLRejectsBuildDirectoryAndParseGrantArgsSupportsTarget() {
        XCTAssertNil(PermissionHelper.dragURL(bundleURL: URL(fileURLWithPath: "/tmp/hands/.build/debug")))
        XCTAssertEqual(
            PermissionHelper.dragURL(bundleURL: URL(fileURLWithPath: "/Applications/Local Studio.app"))?.path,
            "/Applications/Local Studio.app"
        )
        XCTAssertEqual(
            try? PermissionHelper.parseGrantArgs(["accessibility", "--target", "/Applications/T3 Code.app"]).get(),
            PermissionHelper.GrantOptions(scope: .accessibility, noUI: false, targetPath: "/Applications/T3 Code.app")
        )
        if case .success = PermissionHelper.parseGrantArgs(["--target"]) {
            XCTFail("expected error when --target has no path")
        }
        for args in [["--target", "--no-ui"], ["ssh", "--target", "helper"]] {
            if case .success = PermissionHelper.parseGrantArgs(args) {
                XCTFail("Ambiguous permission target should be refused")
            }
        }
    }

    func testLegacyHostContractAndFloaterSizeAndManualAdvance() {
        // Legacy host app contract preserved verbatim.
        XCTAssertEqual(PermissionHelper.size, CGSize(width: 260, height: 92))
        XCTAssertEqual(PermissionHelper.floaterSize, CGSize(width: 300, height: 156))
        XCTAssertEqual(PermissionHelper.instruction, "Drag Local Studio into the list, then switch it on")

        // Non-standardized .app path resolves as an app bundle.
        let nonStd = URL(fileURLWithPath: "/Applications/Local Studio.app/Contents/..")
        let target = PermissionHelper.dragTarget(for: nonStd)
        XCTAssertEqual(target?.isAppBundle, true)
        XCTAssertEqual(target?.url.path, "/Applications/Local Studio.app")

        // Floater size placement also avoids the Privacy list area.
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let settings = CGRect(x: 100, y: 150, width: 715, height: 600)
        let placed = PermissionHelper.frame(beside: settings, screens: [screen], size: PermissionHelper.floaterSize)
        XCTAssertEqual(placed.size, PermissionHelper.floaterSize)
        XCTAssertTrue(placed.intersection(PermissionHelper.listArea(of: settings)).isNull)

        // Manual advance steps through all panes for external --target mode.
        var flow = PermissionHelper.Flow(kinds: [.accessibility, .screenRecording], isGranted: { _ in false }, now: 0)
        XCTAssertEqual(flow.current, .accessibility)
        XCTAssertEqual(flow.advance(now: 1), .openPane(.screenRecording))
        XCTAssertEqual(flow.current, .screenRecording)
        XCTAssertEqual(flow.advance(now: 2), .finished(allGranted: false))
        XCTAssertTrue(flow.isFinished)
    }

    func testGrantTargetAliasesAndFallbackFrame() {
        for path in ["/usr/libexec/sshd-session", "/usr/sbin/sshd"] {
            XCTAssertEqual(PermissionHelper.resolveTargetPath("ssh", helperPath: "/bin/h", responsiblePath: path,
                                                              sshSession: true, fileExists: { _ in true }), path)
        }
        XCTAssertNil(PermissionHelper.resolveTargetPath("ssh", helperPath: "/bin/h", responsiblePath: "/bin/other",
                                                       sshSession: true, fileExists: { _ in true }))
        XCTAssertEqual(PermissionHelper.resolveTargetPath("MyApp.app", helperPath: "/bin/h", currentDirectory: "/tmp/test",
                                                         fileExists: { _ in true }), "/tmp/test/MyApp.app")
        XCTAssertEqual(PermissionHelper.resolveTargetPath("/tmp/target ", helperPath: "/bin/h"), "/tmp/target ")
        XCTAssertEqual(
            try? PermissionHelper.parseGrantArgs(["screen-recording", "ssh"]).get(),
            PermissionHelper.GrantOptions(scope: .screenRecording, noUI: false, targetPath: "ssh")
        )
        XCTAssertEqual(
            try? PermissionHelper.parseGrantArgs(["--status", "helper"]).get(),
            PermissionHelper.GrantOptions(scope: .all, noUI: true, targetPath: "helper")
        )
        XCTAssertEqual(
            PermissionHelper.resolveTargetPath("ssh", helperPath: "/usr/local/bin/local-studio-computer", fileExists: { $0 == "/usr/libexec/sshd-session" }),
            "/usr/libexec/sshd-session"
        )
        XCTAssertEqual(
            PermissionHelper.resolveTargetPath("ssh", helperPath: "/usr/local/bin/local-studio-computer", fileExists: { $0 == "/usr/sbin/sshd" }),
            "/usr/sbin/sshd"
        )
        XCTAssertEqual(
            PermissionHelper.resolveTargetPath("helper", helperPath: "/opt/local-studio/bin/local-studio-computer", fileExists: { _ in false }),
            "/opt/local-studio/bin/local-studio-computer"
        )
        XCTAssertEqual(
            PermissionHelper.resolveTargetPath("T3 Code", helperPath: "/bin/h", homeDirectory: "/tmp/test-home", fileExists: { $0 == "/Applications/T3 Code.app" }),
            "/Applications/T3 Code.app"
        )
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let fb = PermissionHelper.fallbackFrame(screens: [screen], size: PermissionHelper.floaterSize)
        XCTAssertTrue(screen.contains(fb))
        XCTAssertEqual(fb.size, PermissionHelper.floaterSize)

        var slowFlow = PermissionHelper.Flow(kinds: [.screenRecording], isGranted: { _ in false }, now: 0, waitTimeout: 300)
        XCTAssertEqual(slowFlow.step(now: 20, settings: nil, isGranted: { _ in false }), .none)
        XCTAssertEqual(slowFlow.phase, .waiting(since: 0))
        slowFlow.resetWait(now: 25)
        XCTAssertEqual(slowFlow.phase, .waiting(since: 25))
    }
}
