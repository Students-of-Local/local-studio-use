import AppKit
import HandsCore

// `local-studio-computer mcp [--connector]`: Local Studio's computer-use helper, a stdio MCP server speaking the hands protocol
// (docs/hands-protocol.md in the Local Studio repo). Its tools act on Mac apps in the background through Accessibility.
// `--connector` is for an assistant on another machine: never more than Default access, and no managing verbs.

let usage = "usage: local-studio-computer mcp [--connector]\n       local-studio-computer grants --json\n       local-studio-computer grant [accessibility|screen-recording|all] [--no-ui] [--target <path>]\n"
let version = "0.1.0"

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "--version", "version":
    print("local-studio-computer \(version)")
    exit(0)
case "grants" where args.dropFirst() == ["--json"]:
    // What macOS allows, for the Local Studio app's settings page. It never asks macOS to prompt.
    print(AccessibilityGrant.report().text)
    exit(0)
case "grant":
    exit(PermissionGrantCLI.run(args: Array(args.dropFirst())))
case "mcp":
    break
default:
    FileHandle.standardError.write(Data(usage.utf8))
    exit(2)
}
let connector = args.dropFirst().contains("--connector")
if let extra = args.dropFirst().first(where: { $0 != "--connector" }) {
    FileHandle.standardError.write(Data("local-studio-computer: unknown option \(extra)\n\(usage)".utf8))
    exit(2)
}

// No Dock icon, no menu bar, never the active app: a background helper.
_ = NSApplication.shared
NSApp.setActivationPolicy(.prohibited)

// The engine's state folder, set before any engine queue exists (setenv isn't safe against other threads).
HandsEngine.prepareEnvironment()

let host = ComputerHost(workspace: NoAgentWorkspace())
let router = connector ? HandsRouter(cap: { $0.forRemote }, remote: true) : HandsRouter()
router.host = host.hands
_ = AgentLaunchFocus.shared
_ = AgentOwned.shared

var server = HandsMCP(version: version, session: "\(connector ? "connector" : "mcp"):\(getpid())",
                      perform: { router.handleRequest($0) },
                      readImage: { FileManager.default.contents(atPath: $0) })
server.grants = { AccessibilityGrant.report() }
if connector {
    server.name = HandsCaller.connectorServerName
    server.refuse = { WorkspaceVerbs.connectorRefusal(verb: $0) }
}

// Requests are read on a dedicated reader thread so `notifications/cancelled` and `hands/stop` interrupt an in-flight
// tool call immediately, while all other requests execute serially on `workerQueue` with their enqueue-time epoch.
// Never wait for the client to drain stdout on the reader. If it exhausts the
// response budget, revoke outstanding work and close the transport.
let writer = DispatchQueue(label: "local-studio-computer.mcp-writer")
let replies = DispatchSemaphore(value: 128)
func writeLine(_ text: String) {
    guard replies.wait(timeout: .now()) == .success else {
        server.cancelGate.stopAll()
        _exit(1)
    }
    writer.async {
        defer { replies.signal() }
        print(text)
        fflush(stdout)
    }
}
let workerQueue = DispatchQueue(label: "local-studio-computer.mcp-worker")
let mcpServer = server
let capacity = DispatchSemaphore(value: 64)
let reader = Thread {
    setvbuf(stdout, nil, _IOLBF, 0)
    while let line = readLine(strippingNewline: true) {
        guard !line.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
        if let msg = JSONValue.parse(line), let method = msg["method"]?.string,
           method == "notifications/cancelled" || method == "hands/stop" {
            if let reply = mcpServer.handle(line) { writeLine(reply) }
            continue
        }
        // Never block the reader on a full queue. Stop and cancellation bypass admission.
        guard line.utf8.count <= 1_048_576, capacity.wait(timeout: .now()) == .success else {
            if let id = JSONValue.parse(line)?["id"] {
                writeLine(JSONValue.object(["jsonrpc": "2.0", "id": id,
                    "error": .object(["code": .int(-32000), "message": "Request too large or queue full"])]).text)
            }
            continue
        }
        let enqueuedEpoch = mcpServer.cancelGate.currentEpoch
        workerQueue.async {
            defer { capacity.signal() }
            if let reply = mcpServer.handle(line, enqueuedEpoch: enqueuedEpoch) {
                writeLine(reply)
            }
        }
    }
    workerQueue.sync {}
    writer.sync {}
    exit(0)
}
reader.start()
RunLoop.main.run()
