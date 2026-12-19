import XCTest
import HandsCore

final class BackgroundBatchTests: XCTestCase {
    private let batch = #"{"id":1,"method":"tools/call","params":{"name":"run_steps","arguments":{"wait":0,"steps":[{"tool":"click","window":10,"text":"Preview"},{"tool":"click","window":42,"text":"Details"},{"tool":"press","ref":"@preview:e1","key":"Return"},{"tool":"click","window":42,"text":"Close"}]}}}"#

    private func busyCheck(_ step: HandsRequest, focused: Bool? = false, main: Bool? = false) -> InUseWait.Step {
        let verdict = InUseRule.decide(verb: step.verb, state: .front, onAgentWorkspace: true,
                                       isFocusedWindow: focused, isMainWindow: main, delivery: RunSteps.delivery(step))
        return InUseWait.step(mode: .standard, scope: .onAgentWorkspace, state: .front, verdict: verdict)
    }

    func testMixedGroupNamesBlockingKeyAndFirstUnstartedStepOnWire() throws {
        try checkBlockedBatch(batch)
        try checkBlockedBatch(batch.replacingOccurrences(of: #""wait":0,"#, with: ""))
    }

    private func checkBlockedBatch(_ request: String) throws {
        var checked: [String] = [], dispatched: [Int] = []
        let server = HandsMCP(version: "test", session: "test", perform: { req in
            let parsed = RunSteps.parse(req.args["steps"], session: req.session, wait: req.int("wait"))
            guard case .success(let steps) = parsed else { return .success(.null) }
            let windows = [10, 42, 42, 42]
            var lines: [JSONValue] = [], stop: RunSteps.Stop?
            for group in RunSteps.groups(windows) {
                let id = windows[group.lowerBound]
                let result = RunSteps.preflight(group: group, steps: steps, window: id) { step in
                    checked.append(step.verb)
                    XCTAssertEqual(step.int("wait"), req.int("wait"))
                    guard id == 42, case .busy(let state) = self.busyCheck(step) else { return nil }
                    return InUseWait.refusal(app: "Editor", state: state, waited: InUseRule.bound(step.int("wait")))
                }
                if let result {
                    if let line = result.line { lines.append(line) }
                    stop = result.stop
                    break
                }
                for i in group {
                    dispatched.append(i + 1)
                    lines.append(RunSteps.line(i + 1, steps[i], .success(.object(["verified": true])), full: false))
                }
            }
            let read = JSONValue.object(["format": "rows", "text": "[1] button Details"])
            return .success(RunSteps.answer(lines: lines, total: steps.count, stop: stop, read: read, readError: nil))
        })
        let reply = try XCTUnwrap(server.handle(request))
        let parts = try XCTUnwrap(JSONValue.parse(reply)?["result"]?["content"]?.array)
        XCTAssertEqual(checked, ["click", "click", "press"])
        XCTAssertEqual(dispatched, [1])
        XCTAssertEqual(parts.last?["text"], "[1] button Details")
        let wire = try XCTUnwrap(HandsEnvelope.decode(try XCTUnwrap(parts.first?["text"]?.string))?.data)
        XCTAssertEqual([wire["done"], wire["of"]], [1, 4])
        XCTAssertEqual(wire["complete"], false)
        XCTAssertEqual(wire["stopped"], "failed")
        let lines = try XCTUnwrap(wire["steps"]?.array)
        XCTAssertEqual(lines.count, 2)
        XCTAssertEqual(lines.first?["verified"], true)
        let action = try XCTUnwrap(lines.last?.object?.filter { $0.key != "error" })
        XCTAssertEqual([action["step"], action["blocked_step"]], [2, 3])
        XCTAssertEqual([action["tool"], action["blocked_tool"]], ["click", "press"])
        let error = try XCTUnwrap(lines.last?["error"])
        XCTAssertEqual(error["code"], "in_use")
        XCTAssertEqual(error["retry"], "safe")
        XCTAssertEqual(error["next_call"], HandsError.call("snapshot", ["window": 42]))
        XCTAssertTrue(try XCTUnwrap(error["message"]?.string).contains("Step 3 (press)"))
        let note = try XCTUnwrap(wire["note"]?.string)
        XCTAssertTrue(note.contains("Steps 2 through 4 did not run"), note)
        XCTAssertTrue(note.contains("closing snapshot"), note)
        XCTAssertTrue(note.contains("Do not repeat earlier steps"), note)
    }

    func testWaitZeroChecksOnceAndNeverBypassesFocus() throws {
        let params = try XCTUnwrap(JSONValue.parse(batch)?["params"]?["arguments"])
        let cases: [(Int?, Int, TimeInterval)] = [(0, 1, 0), (nil, 84, 20)]
        for (wait, checks, seconds) in cases {
            let steps = try RunSteps.parse(params["steps"], session: "test", wait: wait).get()
            let click = steps[1], key = steps[2]
            XCTAssertEqual(busyCheck(click), .ready)
            for unsafe: Bool? in [true, nil] {
                XCTAssertEqual(busyCheck(click, focused: unsafe), .busy(.front))
                XCTAssertEqual(busyCheck(click, main: unsafe), .busy(.front))
            }
            var now = Date(timeIntervalSince1970: 0), count = 0
            let limit = InUseRule.bound(RunSteps.clamped(key, left: 40).int("wait"))
            let outcome = InUseWait.run(bound: limit, now: { now }, sleep: { now.addTimeInterval($0) }) {
                count += 1
                return busyCheck(key)
            }
            XCTAssertEqual(outcome, .timedOut(.front, waited: seconds))
            XCTAssertEqual(count, checks)
        }
    }

    func testSemanticGroupStaysEligibleAndAFirstRefusalStopsIt() throws {
        let raw = try XCTUnwrap(JSONValue.parse(#"[{"tool":"click","ref":"1"},{"tool":"toggle","ref":"2","wait":3}]"#))
        let steps = try RunSteps.parse(raw, session: "test", wait: 0).get()
        var waits: [Int] = []
        let allowed = RunSteps.preflight(group: steps.indices, steps: steps, window: 42) { step in
            XCTAssertEqual(self.busyCheck(step), .ready)
            waits.append(step.int("wait") ?? -1)
            return nil
        }
        XCTAssertNil(allowed)
        XCTAssertEqual(waits, [0, 3])
        var count = 0
        let refused = RunSteps.preflight(group: steps.indices, steps: steps, window: 42) { _ in
            count += 1
            return InUseWait.refusal(app: "Editor", state: .front, waited: 0)
        }
        XCTAssertEqual(count, 1)
        let line = try XCTUnwrap(refused?.line)
        XCTAssertEqual([line["step"], line["blocked_step"]], [1, 1])
        XCTAssertEqual(line["blocked_tool"], "click")
        let result = RunSteps.answer(lines: [line], total: steps.count, stop: refused?.stop, read: nil, readError: nil)
        XCTAssertEqual(result["done"], 0)
        let note = try XCTUnwrap(result["note"]?.string)
        XCTAssertTrue(note.contains("Steps 1 through 2 did not run"), note)
        XCTAssertTrue(note.contains("fresh snapshot"), note)
    }

    func testOtherRefusalsAndDeliveryFailuresKeepTheirRecovery() throws {
        let click = HandsRequest(verb: "click", args: ["ref": "1"])
        let denied = HandsError(.permissionDenied, "Read only", suggestion: "Read the window", nextCall: .null)
        let refused = RunSteps.preflight(group: 0..<1, steps: [click], window: 42) { _ in denied }
        XCTAssertEqual(refused?.stop, .failed)
        XCTAssertEqual(refused?.line?["error"]?["next_call"], .null)
        let closed = HandsError(.windowNotFound, "Closed", suggestion: "List windows")
        let gone = RunSteps.preflight(group: 0..<1, steps: [click], window: 42) { _ in closed }
        XCTAssertEqual(gone?.stop, .gone)
        XCTAssertNil(gone?.line)

        // An in_use error after a transaction began is not proof that its current step never ran.
        let error = InUseWait.refusal(app: "Editor", state: .front, waited: nil)
        let line = RunSteps.line(1, click, .failure(error), full: true, window: 42)
        XCTAssertNil(line["blocked_step"])
        let result = RunSteps.answer(lines: [line], total: 1, stop: .failed, read: nil, readError: nil)
        XCTAssertFalse(try XCTUnwrap(result["note"]?.string).contains("did not run"))
    }

    func testWindowAndBatchGuidanceShowNonblockingOption() throws {
        let window = HandsWindow(id: 42, pid: 17, app: "Editor", workspace: 2)
        let row = HandsWindowList.entry(window, scope: .onAgentWorkspace, inUse: .front)
        let note = try XCTUnwrap(row["in_use_note"]?.string)
        XCTAssertTrue(note.contains("wait:0"), note)
        XCTAssertTrue(note.contains("Reads"), note)
        let tools = try XCTUnwrap(HandsMCP.toolList().array)
        let windows = try XCTUnwrap(tools.first { $0["name"] == "windows" }?["description"]?.string)
        XCTAssertTrue(windows.contains("in_use_note"), windows)
        XCTAssertTrue(windows.contains("wait:0"), windows)
        let description = try XCTUnwrap(tools.first { $0["name"] == "run_steps" }?["description"]?.string)
        let start = try XCTUnwrap(description.firstIndex(of: "{"))
        let args = try XCTUnwrap(JSONValue.parse(String(description[start...]))?.object)
        let request = try HandsParse.call(name: "run_steps", arguments: args, session: "test").get()
        XCTAssertEqual(request.int("wait"), 0)
    }
}
