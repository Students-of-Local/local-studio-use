import XCTest
import HandsCore

final class RunStepsRecoveryTests: XCTestCase {
    private let click = HandsRequest(verb: "click", args: ["ref": "@read:5"])

    func testStoppedRunKeepsTheFailedStepsRetryAndRead() throws {
        let failure = HandsError(.staleRef, "Button changed", suggestion: "Read it again")
        let env = HandsNextCall.fill(.failure(failure), window: 42)
        let lines = [
            RunSteps.line(1, click, .success(.object(["verified": true])), full: false),
            RunSteps.line(2, click, env, full: true)
        ]
        let read = JSONValue.object(["format": "rows", "text": "[1] button"])
        let result = RunSteps.answer(lines: lines, total: 3, stop: .failed, read: read, readError: nil)
        let server = HandsMCP(version: "test", session: "test", perform: { _ in .success(result) })
        let request = #"{"id":1,"method":"tools/call","params":{"name":"run_steps","arguments":{"steps":[{"tool":"click","ref":"5"}]}}}"#
        let reply = try XCTUnwrap(server.handle(request))
        let parts = try XCTUnwrap(JSONValue.parse(reply)?["result"]?["content"]?.array)
        XCTAssertEqual(parts.last?["text"], "[1] button")
        let text = try XCTUnwrap(parts.first?["text"]?.string)
        let wire = try XCTUnwrap(HandsEnvelope.decode(text)?.data)
        XCTAssertEqual(wire["done"], 1)
        XCTAssertEqual(wire["complete"], false)
        let steps = try XCTUnwrap(wire["steps"]?.array)
        XCTAssertEqual(steps.count, 2)
        XCTAssertNil(steps[0]["error"])
        XCTAssertEqual(steps[1]["error"]?["retry"], "after_snapshot")
        XCTAssertEqual(steps[1]["error"]?["next_call"], HandsError.call("snapshot", ["window": 42]))
    }

    func testRefusalKeepsExplicitNoNextCall() {
        let denied = HandsError(.timeout, "App busy", suggestion: "Wait", retry: .never, nextCall: .null)
        let (line, stop) = RunSteps.refused(denied, group: 0..<1, steps: [click], window: 42)
        XCTAssertEqual(stop, .failed)
        XCTAssertEqual(line?["error"]?["retry"], "never")
        XCTAssertEqual(line?["error"]?["next_call"], .null)
    }

    func testTransactionFailedBeforeAnyStepBegan() {
        let timeout = HandsError(.timeout, "Deadline expired", suggestion: "Check the window")
        let (lines, stop) = RunSteps.lines(failed: timeout, progress: .init(), group: 0..<1, steps: [click], window: 42)
        XCTAssertEqual(stop, .failed)
        XCTAssertNil(lines.first?["may_land"])
        XCTAssertEqual(lines.first?["error"]?["next_call"], HandsError.call("snapshot", ["window": 42, "since": "latest"]))
    }

    func testTimeoutDuringActionNeverSuggestsRepeatingIt() {
        let progress = RunSteps.Progress()
        progress.begin(0)
        let timeout = HandsError(.timeout, "Deadline expired", suggestion: "Check the window")
        let (lines, stop) = RunSteps.lines(failed: timeout, progress: progress, group: 0..<1, steps: [click], window: 42)
        XCTAssertEqual(stop, .landing)
        XCTAssertEqual(lines.first?["may_land"], true)
        XCTAssertEqual(lines.first?["error"]?["retry"], "never")
        XCTAssertEqual(lines.first?["error"]?["next_call"], HandsError.call("snapshot", ["window": 42, "since": "latest"]))
    }
}
