import Foundation

/// A missing reference does not imply a missing control. Only a complete read proves absence.
public enum WindowWait {
    public static func inspect(_ data: JSONValue, request: HandsRequest) -> (match: JSONValue?, complete: Bool) {
        let terms = (request.string("query") ?? request.string("text") ?? "").lowercased()
            .split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        func roleKey(_ s: String) -> String { s.lowercased().replacingOccurrences(of: " ", with: "") }
        let role = request.string("role").map(roleKey)
        var complete = data["complete"]?.bool != false && data["truncated"]?.bool != true
        var match: JSONValue?
        func walk(_ node: JSONValue) {
            guard let o = node.object else { complete = false; return }
            let children = o["children"]?.array ?? []
            if o["subtree_truncated"]?.bool == true || (o["children_count"]?.int ?? 0) > children.count { complete = false }
            let r = o["role"]?.string ?? ""
            let labels = ["name", "title", "value", "description"].compactMap { o[$0]?.string }.filter { !$0.isEmpty }
            let hay = ([r] + labels).joined(separator: " ").lowercased()
            if (role == nil || role == roleKey(r)), terms.isEmpty || terms.contains(where: { hay.contains($0) }) {
                match = .object(["ref": o["ref_id"] ?? o["ref"] ?? .null, "role": .string(r), "label": .string(labels.first ?? r)])
                return
            }
            for child in children where match == nil { walk(child) }
        }
        walk(data["tree"] ?? .null)
        return (match, complete)
    }

    public static func poll(_ request: HandsRequest, now: () -> Double = { ProcessInfo.processInfo.systemUptime },
                            pause: (Double) -> Void = Thread.sleep(forTimeInterval:),
                            cancelled: () -> Bool = CancelGate.isThreadCancelled,
                            observe: () -> Result<JSONValue, HandsError>) -> HandsEnvelope {
        let start = now(), ms = min(30_000, max(50, request.int("timeout_ms") ?? 5000))
        let deadline = start + Double(ms) / 1000
        var poll = AdaptivePoll(initial: 0.025, max: 0.1)
        let gone = request.bool("gone")
        var incomplete = false
        while !cancelled(), now() < deadline {
            let result = observe()
            guard !cancelled(), now() < deadline else { break }
            var answer: [String: JSONValue] = ["window": request.args["window"] ?? .null]
            var satisfied = false
            switch result {
            case .failure(let error):
                guard error.code == .windowNotFound || error.code == .appNotFound else { return .failure(error) }
                satisfied = gone
            case .success(let data):
                let (match, complete) = inspect(data, request: request)
                incomplete = !complete
                satisfied = gone ? complete && match == nil : match != nil
                answer["matched"] = match
                answer["target"] = data["target"]
            }
            let end = now()
            guard !cancelled(), end < deadline else { break }
            if satisfied {
                answer[gone ? "gone" : "found"] = .bool(true)
                answer["elapsed_ms"] = .int(Int((end - start) * 1000))
                return .success(.object(answer))
            }
            pause(poll.nextDelay(remaining: deadline - end))
        }
        let reason = cancelled() ? "cancelled" : incomplete ? "incomplete accessibility tree" : "timed out"
        return .failure(HandsError(.timeout, "wait_for: \(reason)", suggestion: "Check the window with snapshot.", retry: .safe, nextCall: .null))
    }
}
