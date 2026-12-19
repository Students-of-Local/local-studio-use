import XCTest
import HandsCore

private final class MockAXElement {
    let role: String
    let subrole: String?
    let identifier: String?
    let title: String?
    let value: String?
    let children: [MockAXElement]
    let readable: Bool

    init(_ role: String, subrole: String? = nil, identifier: String? = nil, title: String? = nil,
         value: String? = nil, children: [MockAXElement] = [], readable: Bool = true) {
        self.role = role; self.subrole = subrole; self.identifier = identifier; self.title = title
        self.value = value; self.children = children; self.readable = readable
    }
}

final class SpeedAndSafetyTests: XCTestCase {
    // MARK: AdaptivePoll

    func testAdaptivePollBacksOffSmoothlyAndClampsToRemainingTime() {
        var poll = AdaptivePoll(initial: 0.02, max: 0.08, factor: 2.0)
        XCTAssertEqual(poll.nextDelay(), 0.02, accuracy: 0.0001)
        XCTAssertEqual(poll.nextDelay(), 0.04, accuracy: 0.0001)
        XCTAssertEqual(poll.nextDelay(), 0.08, accuracy: 0.0001)
        XCTAssertEqual(poll.nextDelay(), 0.08, accuracy: 0.0001)
        XCTAssertEqual(poll.nextDelay(remaining: 0.015), 0.015, accuracy: 0.0001)
        XCTAssertEqual(poll.nextDelay(remaining: -1), 0, accuracy: 0.0001)
    }

    func testAdaptivePollWaitStopsEarlyAndNeverOversleeps() {
        var clock = Date(timeIntervalSince1970: 1000)
        var sleeps: [TimeInterval] = []
        var checks = 0
        let hit: Int? = AdaptivePoll.wait(
            initial: 0.02, max: 0.1, factor: 2.0,
            deadline: clock.addingTimeInterval(0.05),
            now: { clock },
            sleep: { d in sleeps.append(d); clock = clock.addingTimeInterval(d) },
            check: {
                checks += 1
                return checks == 3 ? 42 : nil
            }
        )
        XCTAssertEqual(hit, 42)
        XCTAssertEqual(sleeps.count, 2)
        XCTAssertEqual(sleeps[0], 0.02, accuracy: 0.0001)
        XCTAssertEqual(sleeps[1], 0.03, accuracy: 0.0001) // clamped to 0.05 remaining instead of 0.04
    }

    // MARK: ShortCache

    func testShortCacheHitsWithinTTLExpiresAndSupportsFreshBypassAndInvalidation() {
        var now: TimeInterval = 10.0
        var calls = 0
        let cache = ShortCache<Int>(ttl: 0.05, clock: { now })

        XCTAssertNil(cache.peek())
        XCTAssertEqual(cache.get { calls += 1; return calls }, 1)
        XCTAssertEqual(cache.peek(), 1)

        // Within TTL: hits cache without recomputing.
        now = 10.03
        XCTAssertEqual(cache.get { calls += 1; return calls }, 1)
        XCTAssertEqual(calls, 1)

        // fresh: true bypasses cache and updates stored value.
        XCTAssertEqual(cache.get(fresh: true) { calls += 1; return calls }, 2)
        XCTAssertEqual(calls, 2)

        // After TTL expires: recomputes.
        now = 10.10
        XCTAssertNil(cache.peek())
        XCTAssertEqual(cache.get { calls += 1; return calls }, 3)

        // Invalidate forces recomputation immediately.
        cache.invalidate()
        XCTAssertEqual(cache.get { calls += 1; return calls }, 4)
    }

    // MARK: AXBatchStatus & Batched Tree Walks

    func testAXBatchStatusClassifiesErrorCodesFailClosed() {
        XCTAssertEqual(AXBatchStatus.from(axErrorCode: 0), .value)
        XCTAssertEqual(AXBatchStatus.from(axErrorCode: -25212), .noValue)
        XCTAssertEqual(AXBatchStatus.from(axErrorCode: -25205), .unsupported)
        XCTAssertEqual(AXBatchStatus.from(axErrorCode: -25204), .failed(-25204))

        XCTAssertTrue(AXBatchStatus.value.isReadable)
        XCTAssertTrue(AXBatchStatus.noValue.isReadable)
        XCTAssertTrue(AXBatchStatus.unsupported.isReadable)
        XCTAssertFalse(AXBatchStatus.failed(-25204).isReadable)
    }

    func testBatchedPanelInspectionUsesOneCallPerNodeAndPreservesFailClosedSafety() {
        func runInspect(_ root: MockAXElement, bundle: String = "com.example.app") -> (offLimits: Bool, nodeCalls: Int, roleSubroleCalls: Int) {
            var nodeCalls = 0
            var rsCalls = 0
            let offLimits = PanelDetector.inspectBatched(
                root,
                bundle: bundle,
                roleSubrole: { el in
                    rsCalls += 1
                    return (el.role, el.subrole)
                },
                readNode: { el, needChildren in
                    nodeCalls += 1
                    return AXTreeRead.BatchedNode(
                        role: el.role, subrole: el.subrole, identifier: el.identifier, title: el.title, value: el.value,
                        children: needChildren ? el.children : [], childrenReadable: needChildren ? el.readable : true
                    )
                }
            )
            return (offLimits, nodeCalls, rsCalls)
        }

        // Plain window with 5 controls: root (1 call) + 5 children (5 calls) = 6 batched calls total (instead of ~35 sequential calls).
        let buttons = (0..<5).map { _ in MockAXElement("AXButton") }
        let plain = MockAXElement("AXWindow", subrole: "AXStandardWindow", title: "Doc", children: buttons)
        let plainRes = runInspect(plain)
        XCTAssertFalse(plainRes.offLimits)
        XCTAssertEqual(plainRes.nodeCalls, 6)
        XCTAssertEqual(plainRes.roleSubroleCalls, 0)

        // Unreadable window fails closed.
        let unreadable = MockAXElement("AXWindow", subrole: "AXStandardWindow", readable: false)
        XCTAssertTrue(runInspect(unreadable).offLimits)

        // Save sheet past the first 40 children is detected with batched (role, subrole) scanning.
        let manyButtons = (0..<44).map { _ in MockAXElement("AXButton") }
        let saveSheet = MockAXElement("AXSheet", children: [MockAXElement("AXTextField"), MockAXElement("AXPopUpButton")])
        let withSheet = MockAXElement("AXWindow", subrole: "AXStandardWindow", children: manyButtons + [saveSheet])
        let sheetRes = runInspect(withSheet)
        XCTAssertTrue(sheetRes.offLimits)
        XCTAssertEqual(sheetRes.roleSubroleCalls, 5, "only scanned the 5 elements past perLevel (40) once each")

        // System Settings window (AXDialog + Main) is allowed when readable and holding no sheet.
        let settings = MockAXElement("AXWindow", subrole: "AXDialog", identifier: "Main", children: [MockAXElement("AXSplitGroup")])
        XCTAssertFalse(runInspect(settings, bundle: "com.apple.systempreferences").offLimits)
    }

    // MARK: Fail-Closed Foreground & In-Use Protection

    func testUserUseFailsClosedWhenFrontmostAppIsUnknown() {
        let use = UserUse()
        let now = Date(timeIntervalSince1970: 5000)

        let state = use.state(42, frontNow: nil, now: now)
        XCTAssertEqual(state, .unknown)
        XCTAssertTrue(state.busy)
        XCTAssertTrue(use.inUse(42, frontNow: nil, now: now))

        // Reads still proceed, while acting verbs fail closed and wait (never bypass via .otherWindow).
        XCTAssertEqual(
            InUseRule.decide(verb: "snapshot", state: .unknown, onAgentWorkspace: true, isFocusedWindow: false, isMainWindow: false, delivery: .headlessAX),
            .proceed
        )
        XCTAssertEqual(
            InUseRule.decide(verb: "click", state: .unknown, onAgentWorkspace: true, isFocusedWindow: false, isMainWindow: false, delivery: .headlessAX),
            .wait
        )
        XCTAssertEqual(
            InUseRule.decide(verb: "press", state: .unknown, onAgentWorkspace: true, isFocusedWindow: false, isMainWindow: false, delivery: .posted),
            .wait
        )
    }

    func testBackgroundPlannerFailsClosedWhenFrontmostAppIsUnknown() {
        let facts = BackgroundFacts(
            kind: .pointer, app: "TextEdit", pid: 77, window: 123, scope: .agentWorkspace,
            pidIsAgentOwned: true, windowOwnerPid: 77, axWindowResolved: true, siblingWindows: 0,
            condition: .normal, hasSheetOrPanel: false, focusedWindow: 123, focusedElementWindow: 123,
            targetIsFront: false, transports: TransportSupport(skyLight: true), block: nil,
            verifier: .ax, pointInsideWindow: true, pointInTitleBar: false, focusedElementUnplaced: false,
            onAgentWorkspace: true, frontAppKnown: false
        )
        switch BackgroundPlanner.plan(facts) {
        case .success:
            XCTFail("must fail closed when frontmost app cannot be determined")
        case .failure(let error):
            XCTAssertEqual(error.code, .actionFailed)
            XCTAssertTrue(error.message.contains("front app could not be read"))
        }
    }

    // MARK: Immediate Focus Restoration on Agent Open

    func testFocusReturnRefreshesLastPersonOnSeedAndRestoresImmediately() {
        let t0 = Date(timeIntervalSince1970: 2000)
        var ret = FocusReturn(lastPerson: 100)

        // User switched to app 200 before `open`: seed updates lastPerson so focus returns to 200, not stale 100.
        ret.seed(front: 200, agentOwned: false)
        XCTAssertEqual(ret.lastPerson, 200)

        // An agent-owned app never overwrites lastPerson.
        ret.seed(front: 300, agentOwned: true)
        XCTAssertEqual(ret.lastPerson, 200)

        // Agent launches pid 400; if pid 400 is already frontmost on launch completion, restoreIfActive returns 200 immediately.
        ret.watch(pid: 400, now: t0, until: t0.addingTimeInterval(8))
        XCTAssertEqual(ret.restoreIfActive(pid: 400, frontNow: 400, now: t0.addingTimeInterval(0.2)), .returnTo(200))
        XCTAssertEqual(ret.restoreIfActive(pid: 400, frontNow: 200, now: t0.addingTimeInterval(0.3)), .none)

        // Respects maxReturns bound so nothing fights forever.
        XCTAssertEqual(ret.restoreIfActive(pid: 400, frontNow: 400, now: t0.addingTimeInterval(0.4)), .returnTo(200))
        XCTAssertEqual(ret.restoreIfActive(pid: 400, frontNow: 400, now: t0.addingTimeInterval(0.5)), .returnTo(200))
        XCTAssertEqual(ret.restoreIfActive(pid: 400, frontNow: 400, now: t0.addingTimeInterval(0.6)), .none)

        // Expired watch never steals focus.
        XCTAssertEqual(ret.restoreIfActive(pid: 400, frontNow: 400, now: t0.addingTimeInterval(10)), .none)
    }

    func testInUseWaitAndCloseReadbackUseAdaptiveBackoff() {
        var clock = Date(timeIntervalSince1970: 3000)
        var inUseSleeps: [TimeInterval] = []
        var calls = 0
        let outcome = InUseWait.run(
            bound: 1.0,
            poll: 0.25,
            now: { clock },
            sleep: { d in inUseSleeps.append(d); clock = clock.addingTimeInterval(d) },
            check: {
                calls += 1
                return calls >= 3 ? .ready : .busy(.front)
            }
        )
        guard case .ready = outcome else { return XCTFail("expected ready") }
        XCTAssertEqual(inUseSleeps.count, 2)
        XCTAssertEqual(inUseSleeps[0], 0.05, accuracy: 0.0001)
        XCTAssertEqual(inUseSleeps[1], 0.075, accuracy: 0.0001)

        var closeSleeps: [TimeInterval] = []
        var closeCalls = 0
        let gone = CloseReadback.gone(
            timeout: 1.0,
            interval: 0.1,
            now: { clock },
            sleep: { d in closeSleeps.append(d); clock = clock.addingTimeInterval(d) },
            listed: { closeCalls += 1; return closeCalls < 3 },
            inModel: { false }
        )
        XCTAssertTrue(gone)
        XCTAssertEqual(closeSleeps.count, 2)
        XCTAssertEqual(closeSleeps[0], 0.02, accuracy: 0.0001)
        XCTAssertEqual(closeSleeps[1], 0.03, accuracy: 0.0001)
    }

    func testShortCacheRejectsStaleWriteAfterInvalidateAndSlowCompute() {
        var now: TimeInterval = 10.0
        let cache = ShortCache<String>(ttl: 0.05, clock: { now })

        // Invalidate during an in-flight compute must not store the pre-invalidation value.
        let v1 = cache.get {
            cache.invalidate()
            return "stale-pre-mutation"
        }
        XCTAssertEqual(v1, "stale-pre-mutation")
        XCTAssertNil(cache.peek())

        // Slow compute exceeding ttl must not populate the cache as fresh.
        let v2 = cache.get {
            now += 0.2
            return "slow-stale"
        }
        XCTAssertEqual(v2, "slow-stale")
        XCTAssertNil(cache.peek())
    }

    func testAXTreeReadRefetchesChildrenForAXSheetRootAtDepthZeroAndDeepFalse() {
        let sheet = AXTreeRead.nodeBatched(
            "sheetRoot",
            depth: 0,
            deep: false,
            perLevel: 8,
            childDepth: 2,
            roleSubrole: { _ in (nil, nil) },
            readNode: { id, needChildren in
                if id == "sheetRoot" {
                    return AXTreeRead.BatchedNode(
                        role: "AXSheet",
                        subrole: nil,
                        identifier: nil,
                        title: "Save",
                        value: nil,
                        children: needChildren ? ["unreadableChild"] : [],
                        childrenReadable: needChildren ? false : true
                    )
                }
                return AXTreeRead.BatchedNode(role: "AXGroup", subrole: nil, identifier: nil, title: nil, value: nil, children: [], childrenReadable: true)
            }
        )
        XCTAssertEqual(sheet.role, "AXSheet")
        XCTAssertFalse(sheet.readable, "AXSheet root with depth:0, deep:false must refetch children and fail closed when unreadable")
    }
}
