import XCTest
import HandsCore

final class ArgumentTests: XCTestCase {
    private var calls: [HandsRequest] = []

    private func call(_ name: String, _ arguments: JSONValue? = nil, refuse: HandsError? = nil) throws -> HandsEnvelope {
        var params: [String: JSONValue] = ["name": .string(name)]
        if let arguments { params["arguments"] = arguments }
        let request = JSONValue.object(["jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": .object(params)])
        var mcp = HandsMCP(version: "test", session: "test", perform: { req in
            self.calls.append(req)
            return .success(.object([:]))
        })
        mcp.refuse = { _ in refuse }
        let wire = try XCTUnwrap(mcp.handle(request.text))
        let response = try XCTUnwrap(JSONValue.parse(wire)?["result"])
        if response["isError"]?.bool == true {
            XCTAssertFalse(wire.contains("private"))
            XCTAssertFalse(wire.contains("78468394"))
        }
        let text = try XCTUnwrap(response["content"]?.array?.first?["text"]?.string)
        let env = try XCTUnwrap(HandsEnvelope.decode(text))
        if name == "run_steps", !env.ok {
            // An optional Swift property decodes both an absent key and an explicit null as nil.
            XCTAssertEqual(JSONValue.parse(text)?["error"]?["next_call"], .null)
        }
        XCTAssertEqual(response["isError"]?.bool, !env.ok)
        return env
    }

    func testWrongShapesNeverReachTheDispatcher() throws {
        for value: JSONValue in [.null, .array(["private"]), .object(["content": "private"])] {
            for (name, key) in [("type", "text"), ("set_value", "value"), ("press", "key"), ("click", "ref")] {
                var args: [String: JSONValue] = ["ref": "1"]
                args[key] = value
                let env = try call(name, .object(args))
                let e = try XCTUnwrap(env.error)
                XCTAssertEqual(e.code, .badArguments)
                XCTAssertTrue(e.message.contains(key))
            }
        }
        for value: JSONValue in [.null, .array([]), "private", false, 3] {
            XCTAssertEqual(try call("windows", value).error?.code, .badArguments)
        }
        XCTAssertTrue(calls.isEmpty)
    }

    func testRejectedScalarsStayOutOfTheErrorReply() throws {
        for key in ["format", "since", "max_elements"] {
            let value: JSONValue = key == "max_elements" ? .int(-78468394) : "private"
            let env = try call("snapshot", .object(["window": 1, key: value]))
            XCTAssertEqual(env.error?.code, .badArguments)
            XCTAssertTrue(env.error?.message.contains(key) == true)
        }
        let env = try call("click", .object(["ref": 1, "wait": 78468394]))
        XCTAssertEqual(env.error?.code, .badArguments)
        XCTAssertTrue(env.error?.message.contains("wait") == true)
        XCTAssertTrue(calls.isEmpty)
    }

    func testMalformedLastStepRunsNothing() throws {
        let good: JSONValue = .object(["tool": "click", "ref": 1])
        let prefix = Array(repeating: good, count: RunSteps.maxSteps - 1)
        let malformed: [JSONValue] = [
            .null, .array(["private"]), .object(["tool": "private"]),
            .object(["tool": "type", "args": .object(["ref": 5, "text": .object(["data": "private"])])]),
            .object(["tool": "click", "ref": "1", "args": .array(["private"])]),
            .object(["tool": "click", "ref": "1", "args": .null]),
            .object(["tool": "click", "ref": 1, "args": .object(["ref": 2])]),
            .object(["tool": "type", "ref": 7, "text": true, "args": .object(["text": 1])]),
            .object(["tool": "type", "ref": 7, "text": "é", "args": .object(["text": "e\u{301}"])])
        ]
        for last in malformed {
            let env = try call("run_steps", .object(["steps": .array(prefix + [last])]))
            let e = try XCTUnwrap(env.error)
            XCTAssertEqual(e.code, .badArguments)
            XCTAssertEqual(e.retry, .safe)
            XCTAssertTrue(e.message.contains("step 32"))
            XCTAssertTrue(e.suggestion.contains("Nothing ran."))
            XCTAssertTrue(calls.isEmpty)
        }
    }

    func testKnownNonActionToolsKeepTheirProtocolNames() throws {
        for name in ["snapshot", "open", "run_steps", "lend", "move", "status"] {
            let input = JSONValue.array([.object(["tool": .string(name)])])
            let env = try call("run_steps", .object(["steps": input]))
            XCTAssertTrue(env.error?.message.contains("step 1: \(name) can't be a step") == true)
        }
        XCTAssertTrue(calls.isEmpty)
    }

    func testDocumentedStringInputsReachTheDispatcherUnchanged() throws {
        for value: JSONValue in ["", "e\u{301} 🎨", true, false, 9, .double(3.5)] {
            XCTAssertTrue(try call("type", .object(["ref": 5, "text": value])).ok)
            XCTAssertEqual(calls.last?.string("ref"), "5")
            let text = try XCTUnwrap(calls.last?.string("text"))
            XCTAssertEqual(Array(text.utf8), Array((value.string ?? value.text).utf8))
        }
        let step: JSONValue = .object(["tool": "computer_type", "args": .object(["ref": 7, "text": "hello"]), "ref": 7, "wait": 1])
        let list = JSONValue.array([step, .object(["tool": "click", "ref": "3"])])
        XCTAssertTrue(try call("run_steps", .object(["steps": .string(list.text), "wait": "9"])).ok)
        let request = try XCTUnwrap(calls.last)
        XCTAssertEqual(request.int("wait"), 9)
        let steps = try RunSteps.parse(request.args["steps"], session: request.session, wait: request.int("wait")).get()
        XCTAssertEqual(steps.map { $0.int("wait") }, [1, 9])
        XCTAssertEqual(steps.first?.string("text"), "hello")
    }

    func testOmittedArgumentsAndRefusalsKeepTheirMeaning() throws {
        XCTAssertTrue(try call("windows").ok)
        XCTAssertTrue(try call("windows", .object([:])).ok)
        let refused = HandsError(.permissionDenied, "Unavailable", suggestion: "Choose another tool.")
        XCTAssertEqual(try call("windows", .null, refuse: refused).error?.code, .permissionDenied)
        XCTAssertEqual(try call("lend", .null).error?.code, .needsLend)
        XCTAssertEqual(calls.count, 2)
    }
}
