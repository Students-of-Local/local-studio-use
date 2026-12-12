import Foundation
import XCTest
@testable import HandsCore

final class RowRecoveryTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1000)
    private func rows(_ name: String, _ sid: String) -> [SnapshotRows.Row] {
        SnapshotRows.rows(of: .object(["role": "window", "children": .array([
            .object(["role": "button", "name": "Cancel", "ref_id": .string("@\(sid):e1")]),
            .object(["role": "button", "name": .string(name), "ref_id": .string("@\(sid):e7")])
        ])]))
    }

    func testRecoveryReadStillProtectsTheNextAction() {
        for (window, name) in [(UInt32(42), "Discard"), (43, "Save")] {
            var memory = SnapshotRowsMemory()
            func read(_ sid: String, _ w: UInt32, _ label: String, listed: Bool = true) {
                memory.remember(session: "a", window: w, view: .full, snapshot: sid, rows: rows(label, sid), now: now, listed: listed)
            }
            func refused(_ w: UInt32) {
                guard case .refused(let code, let message, let latest) = memory.resolve(bare: 7, session: "a", now: now) else {
                    return XCTFail("An ambiguous row resolved")
                }
                XCTAssertEqual(code, .staleBareRow)
                let error = SnapshotRowsMemory.error(code, message, latest: latest)
                XCTAssertEqual(error.nextCall, HandsError.call("snapshot", ["window": .int(Int(w))]))
                XCTAssertFalse(error.suggestion.contains(":e5"))
                XCTAssertTrue(error.suggestion.contains("window \(w)"))
                XCTAssertTrue(error.suggestion.contains("another window"))
            }
            read("s1", 42, "Archive", listed: false)
            refused(42)
            read("s2", 42, "Save")
            XCTAssertEqual(memory.resolve(bare: 7, session: "a", now: now), .ref("@s2:e7"))
            read("s3", window, name)
            refused(window)
            read("s4", window, name)
            XCTAssertEqual(memory.resolve(bare: 7, session: "a", now: now), .ref("@s4:e7"))
            read("s5", window, "Archive")
            refused(window)
            read("s6", window, "Archive")
            read("s7", window, "Archive")
            XCTAssertEqual(memory.resolve(bare: 7, session: "a", now: now), .ref("@s7:e7"))
        }
    }

    func testExpiredOrUnrelatedReadsDoNotBlockARow() {
        var memory = SnapshotRowsMemory()
        for (session, name) in [("a", "Save"), ("b", "Open"), ("a", "Discard")] {
            memory.remember(session: session, window: 42, view: .full, snapshot: name, rows: rows(name, name), now: now)
        }
        XCTAssertEqual(memory.resolve(bare: 7, session: "b", now: now), .ref("@Open:e7"))
        let later = now.addingTimeInterval(SnapshotRowsMemory.horizon)
        XCTAssertEqual(memory.resolve(bare: 7, session: "a", now: later), .ref("@Discard:e7"))
    }

    func testOnlyACompleteReadSuggestsBareNumbers() {
        let items = rows("Save", "s1")
        for (query, max) in [("Save", 2), ("", 1), ("", 2)] {
            let result = SnapshotRows.render(items, snapshot: "s1", window: 42, title: "Notes", app: "Editor", refs: 2,
                                             query: query, max: max)
            let listed = SnapshotRowsMemory.kind(since: false, query: query, rows: items.count, max: max).listed
            XCTAssertEqual(result.contains("act by row number"), listed)
            if !listed { XCTAssertTrue(result.contains("@s1:eN")) }
        }
    }
}
