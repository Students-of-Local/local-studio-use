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
        let server = HandsMCP(version: "0.1.0", session: "test", perform: { _ in .success(.object([:])) })
        XCTAssertNil(server.handle(#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}"#))
        let replyText = server.handle(#"{"jsonrpc":"2.0","id":8,"method":"hands/stop","params":{}}"#)
        XCTAssertNotNil(replyText)
        let parsed = JSONValue.parse(replyText ?? "")
        XCTAssertEqual(parsed?["result"]?["stopped"]?.bool, true)
        XCTAssertNotNil(parsed?["result"]?["epoch"]?.int)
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
    }
}
