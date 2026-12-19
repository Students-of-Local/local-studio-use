import CryptoKit
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import HandsCore

final class SkydiveEngineTests: XCTestCase {
    func testCancelGateCancelsActiveRequestAndStopsEpoch() {
        let gate = CancelGate()
        let tok = gate.begin(requestId: "i:42")
        XCTAssertFalse(gate.isCancelled(tok))
        XCTAssertFalse(gate.isCurrentCancelled())

        gate.cancel(requestId: "i:99")
        XCTAssertFalse(gate.isCancelled(tok))

        gate.cancel(requestId: "i:42")
        XCTAssertTrue(gate.isCancelled(tok))
        XCTAssertTrue(gate.isCurrentCancelled())
        gate.end(tok)

        let tok2 = gate.begin(requestId: "i:43")
        XCTAssertFalse(gate.isCancelled(tok2))
        let epochBefore = gate.currentEpoch
        let epochAfter = gate.stopAll()
        XCTAssertEqual(epochAfter, epochBefore + 1)
        XCTAssertTrue(gate.isCancelled(tok2))
        gate.end(tok2)
    }

    func testMCPHandlesHandsStopAndCancellationNotification() {
        var performed = false
        let gate = CancelGate()
        let server = HandsMCP(version: "0.1.0", session: "test", perform: { _ in
            performed = true
            return .success(.object([:]))
        }, cancelGate: gate)
        XCTAssertNil(server.handle(#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}"#))
        // A queued call for requestId 7 must not execute perform().
        let cancelledReply = server.handle(#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"windows","arguments":{}}}"#)
        XCTAssertFalse(performed)
        let parsedCancel = JSONValue.parse(cancelledReply ?? "")
        XCTAssertEqual(parsedCancel?["result"]?["isError"]?.bool, true)

        let replyText = server.handle(#"{"jsonrpc":"2.0","id":8,"method":"hands/stop","params":{}}"#)
        XCTAssertNotNil(replyText)
        let parsed = JSONValue.parse(replyText ?? "")
        XCTAssertEqual(parsed?["result"]?["stopped"]?.bool, true)
        XCTAssertNotNil(parsed?["result"]?["epoch"]?.int)

        // format:"rows" snapshot with marks emits the marks legend in its own text part.
        let marksServer = HandsMCP(version: "0.1.0", session: "test", perform: { _ in
            .success(.object([
                "format": "rows",
                "text": "[1] button \"Export\"",
                "marks": .array([ShotImage.MarkBox(id: 1, ref: "@s1:e1", role: "button", label: "Export", x: 10, y: 20, width: 80, height: 28).json]),
            ]))
        }, cancelGate: CancelGate())
        let rowsReply = marksServer.handle(#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"snapshot","arguments":{"window":7}}}"#)
        let parsedRows = JSONValue.parse(rowsReply ?? "")
        let parts = parsedRows?["result"]?["content"]?.array ?? []
        XCTAssertTrue(parts.contains { ($0["text"]?.string ?? "").contains("\"marks\"") })
    }

    func testUniversalLabelTargetingForToggleSelectScrollAndWaitFor() {
        for (name, args) in [
            ("toggle", ["window": JSONValue.int(7), "label": .string("Dark Mode")]),
            ("select", ["window": JSONValue.int(7), "label": .string("Format"), "option": .string("PDF")]),
            ("scroll", ["window": JSONValue.int(7), "label": .string("Layers"), "direction": .string("down")]),
            ("wait_for", ["window": JSONValue.int(7), "text": .string("Export"), "timeout_ms": .int(2000)]),
        ] {
            let parsed = HandsParse.call(name: name, arguments: args)
            if case .failure(let e) = parsed {
                XCTFail("\(name) should accept label/wait_for args, got: \(e.message)")
            }
        }

        // Wait_for rejects missing condition
        if case .success = HandsParse.call(name: "wait_for", arguments: ["window": .int(7)]) {
            XCTFail("wait_for without text/query/role should fail")
        }
        // Toggle rejects both ref and label
        if case .success = HandsParse.call(name: "toggle", arguments: ["ref": .string("1"), "window": .int(7), "label": .string("Dark")]) {
            XCTFail("toggle with both ref and label should fail")
        }
        // run_steps accepts wait_for step
        let steps = HandsParse.call(name: "run_steps", arguments: [
            "wait": .int(3),
            "steps": .array([
                .object(["tool": .string("click"), "args": .object(["window": .int(7), "text": .string("Export")])]),
                .object(["tool": .string("wait_for"), "args": .object(["window": .int(7), "text": .string("PDF"), "timeout_ms": .int(2500)])]),
            ]),
        ])
        if case .failure(let e) = steps {
            XCTFail("run_steps should allow wait_for: \(e.message)")
        }
    }

    func testSetOfMarksExtractsInteractiveBoundsAndAnnotatesPNG() throws {
        let tree: JSONValue = .object([
            "role": "window",
            "children": .array([
                .object(["ref_id": "@s1:e1", "role": "button", "name": "Export",
                         "bounds": .object(["x": .double(120), "y": .double(140), "width": .double(80), "height": .double(28)])]),
                .object(["ref_id": "@s1:e2", "role": "textfield", "name": "Filename",
                         "bounds": .object(["x": .double(120), "y": .double(190), "width": .double(200), "height": .double(24)])]),
                .object(["ref_id": "@s1:e3", "role": "group", "name": "Wrapper",
                         "bounds": .object(["x": .double(100), "y": .double(100), "width": .double(300), "height": .double(200)])]),
            ]),
        ])
        let marks = ShotImage.extractMarks(from: tree, windowOrigin: CGPoint(x: 100, y: 100), windowSize: CGSize(width: 400, height: 300))
        XCTAssertEqual(marks.count, 2)
        XCTAssertEqual(marks[0].id, 1)
        XCTAssertEqual(marks[0].ref, "@s1:e1")
        XCTAssertEqual(marks[0].x, 20)
        XCTAssertEqual(marks[0].y, 40)
        XCTAssertEqual(marks[1].id, 2)
        XCTAssertEqual(marks[1].label, "Filename")

        // Clipped partially offscreen bounds and huge/non-finite bounds are handled safely.
        let edgeTree: JSONValue = .object([
            "role": "window",
            "children": .array([
                .object(["ref_id": "@s1:e10", "role": "button", "name": "Clipped",
                         "bounds": .object(["x": .double(80), "y": .double(90), "width": .double(60), "height": .double(30)])]),
                .object(["ref_id": "@s1:e11", "role": "button", "name": "Huge",
                         "bounds": .object(["x": .double(100), "y": .double(100), "width": .double(1e20), "height": .double(28)])]),
            ]),
        ])
        let edgeMarks = ShotImage.extractMarks(from: edgeTree, windowOrigin: CGPoint(x: 100, y: 100), windowSize: CGSize(width: 400, height: 300))
        XCTAssertEqual(edgeMarks.count, 1)
        XCTAssertEqual(edgeMarks[0].x, 0)
        XCTAssertEqual(edgeMarks[0].y, 0)
        XCTAssertEqual(edgeMarks[0].width, 40)
        XCTAssertEqual(edgeMarks[0].height, 20)

        // Create a 400x300 blank white PNG and verify annotation draws cobalt pixels
        guard let ctx = CGContext(data: nil, width: 400, height: 300, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
            return XCTFail("CGContext creation failed")
        }
        ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
        let img = try XCTUnwrap(ctx.makeImage())
        let rawData = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(rawData, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, img, nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))

        let pic = ShotImage.Picture(png: rawData as Data, width: 400, height: 300, pointsPerPixel: 1.0, origin: .zero)
        let annotated = try XCTUnwrap(ShotImage.annotate(picture: pic, marks: marks))
        XCTAssertEqual(annotated.drawn, 2)
        XCTAssertNotEqual(annotated.png, pic.png)
        XCTAssertTrue(ShotImage.label(window: 7, pic, annotatedMarks: annotated.drawn).contains("Annotated with 2 Set-of-Marks badges"))
        let raw = rawData as Data
        func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
        let shot: JSONValue = .object(["path": "test.png", "sha256": .string(hash(raw)),
            "points": ShotImage.pointsJSON(CGSize(width: 400, height: 300)), "marks": .array(marks.map(\.json))])
        let server = HandsMCP(version: "test", session: "test", perform: { _ in .success(shot) }, readImage: { _ in raw })
        for verb in ["shot", "snapshot"] {
            let data: JSONValue = verb == "shot" ? shot : .object(["screenshot": shot, "marks": shot["marks"]!])
            let parts = try XCTUnwrap(server.imageParts(verb: verb, arguments: ["annotate": .bool(true)], data: data))
            let image = try XCTUnwrap(Data(base64Encoded: parts[1]["data"]?.string ?? ""))
            XCTAssertNotEqual(image, raw)
            XCTAssertTrue(parts[0]["text"]?.string?.contains(hash(image)) == true)
            XCTAssertTrue(parts[0]["text"]?.string?.contains("Annotated with 2") == true)
        }
    }

    func testMalformedFocusIsNotAbsent() {
        XCTAssertFalse(AXBatchStatus.value.explicitlyAbsent)
        XCTAssertFalse(AXBatchStatus.failed(-1).explicitlyAbsent)
        XCTAssertTrue(AXBatchStatus.noValue.explicitlyAbsent)
        XCTAssertTrue(AXBatchStatus.unsupported.explicitlyAbsent)
    }

    func testWaitChecksFreshnessAndCompleteness() {
        var now = 0.0, cancelled = false, calls = 0
        var request = HandsRequest(verb: "wait-for", args: ["text": "Export", "timeout_ms": .int(100)])
        let node: JSONValue = .object(["name": "Export", "role": "button"])
        let tree: JSONValue = .object(["tree": node])
        let missing = HandsError(.windowNotFound, "not ready", suggestion: "Wait")
        func run(_ observe: () -> Result<JSONValue, HandsError>) -> HandsEnvelope {
            WindowWait.poll(request, now: { now }, pause: { now += $0 }, cancelled: { cancelled }, observe: observe)
        }
        XCTAssertTrue(run { calls += 1; return calls == 1 ? .failure(missing) : .success(tree) }.ok)
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(run { .failure(missing) }.error?.code, .timeout)
        XCTAssertEqual(run { now += 0.2; return .success(tree) }.error?.code, .timeout)
        XCTAssertEqual(run { cancelled = true; return .success(tree) }.error?.code, .timeout)
        cancelled = false
        request.args["gone"] = .bool(true)
        var nested = node
        for _ in 0..<12 { nested = .object(["children": .array([nested])]) }
        let deep = nested
        XCTAssertEqual(run { .success(.object(["tree": deep])) }.error?.code, .timeout)
        XCTAssertEqual(run { .success(.object(["tree": .object(["subtree_truncated": .bool(true)])])) }.error?.code, .timeout)
        XCTAssertEqual(run { .success(.object(["complete": .bool(false), "tree": .object([:])])) }.error?.code, .timeout)
        XCTAssertTrue(run { .failure(missing) }.ok)
    }

    func testEnqueuedEpochRevokesQueuedCallAndInFlightWaitsAbortOnCustomGate() {
        let gate = CancelGate()
        let t1 = gate.begin(requestId: "i:1")
        let t2 = gate.begin(requestId: "i:2")
        // Cancelling i:2 must not cancel unrelated token t1.
        gate.cancel(requestId: "i:2")
        XCTAssertFalse(gate.isCancelled(t1))
        XCTAssertTrue(gate.isCancelled(t2))
        gate.end(t2)
        gate.end(t1)

        // Request queued at epoch E is revoked if hands/stop advances epoch before dequeue.
        var executed = false
        let queuedGate = CancelGate()
        let server = HandsMCP(version: "0.1.0", session: "test", perform: { _ in
            executed = true
            return .success(.object([:]))
        }, cancelGate: queuedGate)
        let enqueuedAt = queuedGate.currentEpoch
        _ = server.handle(#"{"jsonrpc":"2.0","id":10,"method":"hands/stop","params":{}}"#)
        let reply = server.handle(#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"windows","arguments":{}}}"#, enqueuedEpoch: enqueuedAt)
        XCTAssertFalse(executed)
        XCTAssertEqual(JSONValue.parse(reply ?? "")?["result"]?["isError"]?.bool, true)

        // Non-shared CancelGate propagates through HandsMCP.handle into wait loops so hands/stop aborts on the next poll.
        let liveGate = CancelGate()
        var waitPolls = 0
        var clock = Date(timeIntervalSince1970: 5000)
        var inUseCancelled = false
        var closeCancelled = false
        var textCancelled = false
        let liveServer = HandsMCP(version: "0.1.0", session: "test", perform: { _ in
            let outcome = InUseWait.run(
                bound: 20,
                poll: 0.25,
                now: { clock },
                sleep: { d in clock = clock.addingTimeInterval(d) },
                check: {
                    waitPolls += 1
                    if waitPolls == 1 { liveGate.stopAll() }
                    return .busy(.front)
                }
            )
            if case .refused(let e) = outcome, e.code == .timeout { inUseCancelled = true }
            closeCancelled = !CloseReadback.gone(timeout: 2, now: { clock }, sleep: { _ in }, listed: { true }, inModel: { false })
            if case .failure(let e) = TextTarget.pickWhenShown(text: "Save", role: nil, window: 7, within: 2, read: { .success(.object([:])) }, sleep: { _ in }, now: { clock }), e.code == .timeout {
                textCancelled = true
            }
            return .success(.object([:]))
        }, cancelGate: liveGate)
        _ = liveServer.handle(#"{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"windows","arguments":{}}}"#)
        XCTAssertEqual(waitPolls, 1)
        XCTAssertTrue(inUseCancelled)
        XCTAssertTrue(closeCancelled)
        XCTAssertTrue(textCancelled)
    }
}
