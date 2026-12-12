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
        XCTAssertEqual(line?["error"]?["suggestion"], "Wait")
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

    func testUncertainStepAndFailedClosingReadAgreeOnTheWire() throws {
        let progress = RunSteps.Progress()
        progress.finish(RunSteps.line(1, click, .success(.object(["verified": true])), full: false))
        progress.begin(1)
        let timeout = HandsError(.timeout, "Deadline expired", suggestion: "Try again.")
        let (lines, stop) = RunSteps.lines(failed: timeout, progress: progress, group: 0..<3,
                                           steps: [click, click, click], window: 42)
        let result = RunSteps.answer(lines: lines, total: 3, stop: stop, read: nil, readError: timeout)
        let server = HandsMCP(version: "test", session: "test", perform: { _ in .success(result) })
        let request = #"{"id":1,"method":"tools/call","params":{"name":"run_steps","arguments":{"steps":[{"tool":"click","ref":"5"}]}}}"#
        let reply = try XCTUnwrap(server.handle(request))
        let parts = try XCTUnwrap(JSONValue.parse(reply)?["result"]?["content"]?.array)
        XCTAssertEqual(parts.count, 1)
        let wire = try XCTUnwrap(HandsEnvelope.decode(try XCTUnwrap(parts.first?["text"]?.string))?.data)
        XCTAssertEqual(wire["done"], 1)
        XCTAssertEqual(wire["of"], 3)
        XCTAssertEqual(wire["stopped"], "landing")
        XCTAssertEqual(wire["complete"], false)
        XCTAssertEqual(wire["read_error"], "Deadline expired")
        XCTAssertNil(wire["read"])
        let rows = try XCTUnwrap(wire["steps"]?.array)
        XCTAssertEqual(rows.count, 2)
        let step = try XCTUnwrap(rows.last)
        XCTAssertEqual(step["step"], 2)
        XCTAssertEqual(step["may_land"], true)
        XCTAssertEqual(step["error"]?["retry"], "never")
        XCTAssertEqual(step["error"]?["next_call"], HandsError.call("snapshot", ["window": 42, "since": "latest"]))
        let suggestion = try XCTUnwrap(step["error"]?["suggestion"]?.string)
        let note = try XCTUnwrap(wire["note"]?.string)
        for text in [suggestion, note] {
            XCTAssertTrue(text.contains("Do not repeat"), text)
            XCTAssertTrue(text.contains("window 42"), text)
            XCTAssertFalse(text.contains("again"), text)
            XCTAssertFalse(text.contains("below"), text)
        }
        XCTAssertTrue(note.contains("Step 2"))
        XCTAssertTrue(note.contains("Step 3"))
    }

    func testReadGuidanceTracksTheClosingSnapshot() throws {
        let progress = RunSteps.Progress()
        progress.begin(0)
        let timeout = HandsError(.timeout, "No reply", suggestion: "Check the window")
        let (lines, _) = RunSteps.lines(failed: timeout, progress: progress, group: 0..<1, steps: [click], window: 42)
        let snapshot = JSONValue.object(["format": "rows", "text": "[1] button"])
        for stop in [RunSteps.Stop.landing, .unverified, .opened] {
            for missing: JSONValue? in [nil, .null] {
                let result = RunSteps.answer(lines: lines, total: 1, stop: stop, read: missing, readError: nil)
                let note = try XCTUnwrap(result["note"]?.string)
                XCTAssertFalse(note.contains("below"), note)
                XCTAssertTrue(note.contains("snapshot"), note)
            }
            let result = RunSteps.answer(lines: lines, total: 1, stop: stop, read: snapshot, readError: nil)
            XCTAssertEqual(result["read"], snapshot)
            let note = try XCTUnwrap(result["note"]?.string)
            XCTAssertTrue(note.contains("closing snapshot"), note)
            if stop == .landing {
                XCTAssertTrue(note.contains("Do not repeat"))
                XCTAssertFalse(note.contains("again"))
            }
        }
    }

    func testStaleGroupRetainsTheRefusalWhileAMissingWindowIsGone() {
        let stale = HandsError(.staleRef, "Button changed", suggestion: "Read window 42")
        let (line, stop) = RunSteps.refused(stale, group: 1..<3, steps: [click, click, click], window: 42)
        XCTAssertEqual(stop, .failed)
        XCTAssertEqual(line?["step"], 2)
        XCTAssertEqual(line?["error"]?["code"], "stale_ref")
        XCTAssertEqual(line?["error"]?["retry"], "after_snapshot")
        XCTAssertEqual(line?["error"]?["next_call"], HandsError.call("snapshot", ["window": 42]))
        let gone = HandsError(.windowNotFound, "Window closed", suggestion: "List windows")
        let missing = RunSteps.refused(gone, group: 1..<3, steps: [click, click, click], window: 42)
        XCTAssertEqual(missing.stop, .gone)
        XCTAssertNil(missing.line)
    }

    func testLostActionReplyDoesNotInviteAnotherPress() {
        for verb in ["click", "press", "run-steps"] {
            let error = HandsError.noReply(verb: verb, connected: true)
            XCTAssertEqual(error.retry, .never)
            XCTAssertTrue(error.suggestion.contains("Do not repeat"), error.suggestion)
            XCTAssertFalse(error.suggestion.contains("again"), error.suggestion)
        }
        XCTAssertEqual(HandsError.noReply(verb: "snapshot", connected: true).retry, .safe)
        XCTAssertEqual(HandsError.noReply(verb: "click", connected: false).retry, .safe)
    }

    func testEngineVerdictControlsTimeoutAdviceAndLeavesOtherErrorsAlone() {
        for verdict: String? in [nil, "unsafe", "unknown"] {
            let timeout = EngineVerdict.failure(.timeout, message: "App busy", suggestion: "Try again.", verdict: verdict, mutating: true)
            XCTAssertEqual(timeout.retry, .never)
            XCTAssertTrue(timeout.suggestion.contains("Do not repeat"))
            XCTAssertFalse(timeout.suggestion.contains("again"))
        }
        let read = EngineVerdict.failure(.timeout, message: "No answer", suggestion: "Try again.", verdict: nil, mutating: false)
        XCTAssertEqual(read.retry, .never)
        XCTAssertTrue(read.suggestion.contains("read timed out"))
        XCTAssertFalse(read.suggestion.contains("action"))
        let safeRead = EngineVerdict.failure(.timeout, message: "Busy", suggestion: "Try later.", verdict: "safe", mutating: false)
        XCTAssertEqual(safeRead.retry, .safe)
        XCTAssertEqual(safeRead.suggestion, "Try later.")
        let safe = EngineVerdict.failure(.timeout, message: "No input", suggestion: "Try later.", verdict: "safe", mutating: true)
        XCTAssertEqual(safe.retry, .safe)
        XCTAssertEqual(safe.suggestion, "Try later.")
        let stale = EngineVerdict.failure(.staleRef, message: "Changed", suggestion: "Read the window.", verdict: "unknown", mutating: true)
        XCTAssertEqual(stale.retry, .afterSnapshot)
        XCTAssertEqual(stale.suggestion, "Read the window.")
    }

    func testCancelledInputSuggestsOnlyTheTargetSnapshot() {
        let cancelled = HandsError.uncertainAction("The caller stopped waiting.", window: 42)
        let result = HandsNextCall.fill(.failure(cancelled), window: 42)
        XCTAssertEqual(result.error?.retry, .never)
        XCTAssertEqual(result.error?.suggestion, "Do not repeat this action. Take a fresh snapshot of window 42 to check the result.")
        XCTAssertEqual(result.error?.nextCall, HandsError.call("snapshot", ["window": 42, "since": "latest"]))
    }

    func testDeadlineBetweenStepsNamesOnlyUnstartedWork() throws {
        let finished = RunSteps.line(1, click, .success(.object(["verified": true])), full: false)
        for total in 1...3 {
            let result = RunSteps.answer(lines: [finished], total: total, stop: .time, read: nil, readError: nil)
            let note = try XCTUnwrap(result["note"]?.string)
            XCTAssertFalse(note.contains("again"), note)
            XCTAssertFalse(note.contains("Step 1"), note)
            XCTAssertEqual(note.contains("did not run"), total > 1)
        }
    }
}
