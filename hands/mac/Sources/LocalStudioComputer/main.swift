import AppKit
import HandsCore

// `local-studio-computer mcp [--connector]`: Local Studio's computer-use helper, a stdio MCP server speaking the hands protocol
// (docs/hands-protocol.md in the Local Studio repo). Its tools act on Mac apps in the background through Accessibility.
// `--connector` is for an assistant on another machine: never more than Default access, and no managing verbs.

let usage = "usage: local-studio-computer mcp [--connector]\n       local-studio-computer grants --json\n       local-studio-computer grant [accessibility|screen-recording|all] [--no-ui]\n"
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

// Dedicated stdin reader intercepts notifications/cancelled and hands/stop immediately (<1ms)
// without blocking behind an active worker call, while regular requests execute in strict FIFO order.
let stdoutLock = NSLock()
func writeLine(_ text: String) {
    stdoutLock.lock()
    print(text)
    fflush(stdout)
    stdoutLock.unlock()
}
let worker = DispatchQueue(label: "com.localstudio.computer.worker")
let reader = Thread {
    setvbuf(stdout, nil, _IOLBF, 0)
    while let line = readLine(strippingNewline: true) {
        guard !line.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
        if let msg = JSONValue.parse(line), case .object = msg, let method = msg["method"]?.string {
            if method == "notifications/cancelled" {
                if let key = CancelGate.idKey(msg["params"]?["requestId"]) {
                    CancelGate.shared.cancel(requestId: key)
                }
                continue
            }
            if method == "hands/stop", let id = msg["id"] {
                let epoch = CancelGate.shared.stopAll()
                let out = JSONValue.object(["jsonrpc": "2.0", "id": id, "result": .object(["stopped": .bool(true), "epoch": .int(Int(epoch))])]).text
                writeLine(out)
                continue
            }
        }
        worker.async {
            if let reply = server.handle(line) { writeLine(reply) }
        }
    }
    worker.sync {}
    exit(0)
}
reader.start()
RunLoop.main.run()
