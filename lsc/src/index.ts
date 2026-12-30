import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { RUN_EXAMPLE, drive, parseRun } from "./browser-run.ts";
import { ZeroExtBrowser, wrapUntrusted } from "./browser.ts";
import { COMMAND_NAME, ComputerClient, MCP_SERVER_NAME, findHelper, handsHowTo, runNativeGrant } from "./computer.ts";
import { runDoctor, runSetup } from "./doctor.ts";
import { type ToolScope, runMcpServer } from "./mcp.ts";
import { writePanel } from "./panel.ts";
import { runRepl } from "./repl.ts";
import { REPL_HELP, ROUTE_GUIDE } from "./routing.ts";
import { banner, c } from "./ui.ts";

declare const __LSC_BUILD__: { version?: string; commit?: string } | undefined;

const VERSION = typeof __LSC_BUILD__ !== "undefined" && __LSC_BUILD__?.version ? __LSC_BUILD__.version : "2.0.0";

function helpText(): string {
	return `${banner(`v${VERSION}`)}

Background computer use and zero-extension browser control for agents.
Private headless tabs. Zero browser extensions.

Local desktop default: Full Access (YOLO) on supported helpers. Agents can use personal
windows and launch unconfined apps. Check the effective access with lsu windows.
To restrict access first, set access to read_only or default in hands.json
(usually ~/.local-studio/browser/hands.json on Linux). On macOS, run
  defaults write local-studio-computer agentAccessMode read_only
Connectors are capped at Default. OS permissions still apply.

${ROUTE_GUIDE}

${c.bold("Core commands:")}
  ${c.cobalt(`${COMMAND_NAME} panel`)} [file.html]
      Create a bookmarks-bar tool for finding controls and collecting text in your current tab.
  ${c.cobalt(`${COMMAND_NAME} repl`)} [-e <code> | -f <file>] [--timeout <ms>] [--json]
      Run trusted JS for desktop apps and private tabs. See lsu repl --help for a console example.
  ${c.cobalt(`${COMMAND_NAME} mcp`)} [--connector] [--tools both|computer|browse]
      Run the stdio MCP server (native computer_* + zero-extension browse_* tools).
  ${c.cobalt(`${COMMAND_NAME} grant`)} [accessibility|screen-recording|all] [ssh|helper|<app>] [--no-ui] [--apply]
      Pop up the drag-and-drop icon beside System Settings (macOS) or enable Linux accessibility.
  ${c.cobalt(`${COMMAND_NAME} grants`)} [--json]
      Print live OS permission status from the native helper.
  ${c.cobalt(`${COMMAND_NAME} doctor`)} [--json]
      Check native helper, OS grants, zero-extension browsers, LSS integration, and MCP wiring.
  ${c.cobalt(`${COMMAND_NAME} setup`)} [--json]
      Register ${MCP_SERVER_NAME} MCP in Codex, OpenCode, OMP, Pi, Gemini CLI, and Cursor.

${c.bold("Direct background OS computer commands:")}
  ${c.cobalt(`${COMMAND_NAME} windows`)}
  ${c.cobalt(`${COMMAND_NAME} open`)} <app> [--reuse]
  ${c.cobalt(`${COMMAND_NAME} snapshot`)} <window> [--annotate] [--depth <n>] [--max <n>]
  ${c.cobalt(`${COMMAND_NAME} find`)} <window> <query> [--role <role>]
  ${c.cobalt(`${COMMAND_NAME} click`)} <ref> | --window <id> --label <text> [--role <role>]
  ${c.cobalt(`${COMMAND_NAME} type`)} --window <id> --label <text> --text <value> [--clear]
  ${c.cobalt(`${COMMAND_NAME} wait-for`)} <window> [--label <text>] [--role <role>] [--gone] [--timeout <ms>]
  ${c.cobalt(`${COMMAND_NAME} shot`)} <window> [--annotate] [--out <file.png>]
  ${c.cobalt(`${COMMAND_NAME} call`)} <verb> '<json-args>'

${c.bold("Zero-extension browser commands (no Chrome extension needed):")}
  ${c.cobalt(`${COMMAND_NAME} browse run`)} <url> ${RUN_EXAMPLE}
      One private page. Use approved non-secret values. Stops on failure. Verify before retrying.
  ${c.cobalt(`${COMMAND_NAME} browse read`)} <url> [--selector <css>]
  ${c.cobalt(`${COMMAND_NAME} browse read-urls`)} <url1> <url2> ... [--selector <css>]
  ${c.cobalt(`${COMMAND_NAME} browse snapshot`)} <url> [--all]
  ${c.cobalt(`${COMMAND_NAME} browse shot`)} <url> [--annotate] [--full-page] --out <file.png>
`;
}

function flagValue(args: string[], flag: string): string | undefined {
	const i = args.indexOf(flag);
	return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function hasFlag(args: string[], ...flags: string[]): boolean {
	return flags.some((f) => args.includes(f));
}

function positionalArgs(args: string[], valueFlags: Set<string>): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (valueFlags.has(a)) {
			i++;
			continue;
		}
		if (a.startsWith("-")) continue;
		out.push(a);
	}
	return out;
}

function parseWindowId(raw: string | undefined): number | undefined {
	if (raw === undefined || !raw.trim()) return undefined;
	const n = Number(raw);
	return Number.isSafeInteger(n) ? n : undefined;
}

async function runSingleComputerVerb(verb: string, args: Record<string, unknown>, outFile?: string): Promise<number> {
	const helper = findHelper();
	if (!helper) {
		process.stderr.write(`Local Studio Use native helper not found. ${handsHowTo()}\n`);
		return 1;
	}
	const client = new ComputerClient(helper.path, "local");
	try {
		await client.loadLocal(15_000);
		const res = await client.call(verb, args);
		for (const item of res.content) {
			if (item.type === "image" && item.data && outFile) {
				mkdirSync(dirname(outFile), { recursive: true });
				writeFileSync(outFile, Buffer.from(item.data, "base64"));
				process.stdout.write(`Saved screenshot to ${outFile}\n`);
			} else if (item.type === "text" && item.text) {
				process.stdout.write(`${item.text}\n`);
			}
		}
		return res.isError ? 1 : 0;
	} catch (err) {
		process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	} finally {
		client.close();
	}
}

async function runBrowseCommand(args: string[]): Promise<number> {
	const sub = args[0];
	const rest = args.slice(1);
	if (!sub || sub === "--help" || sub === "-h") {
		process.stdout.write(helpText());
		return 0;
	}
	const browser = new ZeroExtBrowser();
	const controller = new AbortController();
	const interrupt = () => {
		controller.abort();
		if (sub !== "run") void browser.shutdown().catch(() => {});
	};
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	try {
		switch (sub) {
			case "run": {
				if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
					process.stdout.write(`Usage: ${COMMAND_NAME} browse run <url> ${RUN_EXAMPLE}\n` +
						"Use fill <label> <value>, click <label>, wait <visible text> or read <#id>.\n" +
						"Quote multiword labels. Use approved non-secret values. Verify before repeating an edit.\n");
					return 0;
				}
				let plan;
				try {
					plan = parseRun(rest[0], rest.slice(1));
				} catch (error) {
					process.stderr.write(`${error instanceof Error ? error.message : "Invalid steps"}\n`);
					return 2;
				}
				const result = await browser.withTab("about:blank", page =>
					drive(page, plan, true, controller.signal, () => {}));
				process.stdout.write(wrapUntrusted(JSON.stringify(result)) + "\n");
				return result.ok ? 0 : 1;
			}
			case "read": {
				const sel = flagValue(rest, "--selector");
				const url = positionalArgs(rest, new Set(["--selector"]))[0];
				if (!url) {
					process.stderr.write(`Usage: ${COMMAND_NAME} browse read <url> [--selector <css>]\n`);
					return 2;
				}
				const text = await browser.withTab(url, async (p) => `${await p.title()} (${await p.url()})\n\n${await p.read({ selector: sel })}`);
				process.stdout.write(`${wrapUntrusted(text)}\n`);
				return 0;
			}
			case "read-urls": {
				const sel = flagValue(rest, "--selector");
				const urls = positionalArgs(rest, new Set(["--selector"]));
				if (!urls.length) {
					process.stderr.write(`Usage: ${COMMAND_NAME} browse read-urls <url1> <url2> ...\n`);
					return 2;
				}
				const pages = await browser.readUrls(urls, { selector: sel });
				process.stdout.write(`${wrapUntrusted(JSON.stringify(pages, null, 2))}\n`);
				return 0;
			}
			case "snapshot": {
				const url = positionalArgs(rest, new Set())[0];
				if (!url) {
					process.stderr.write(`Usage: ${COMMAND_NAME} browse snapshot <url> [--all]\n`);
					return 2;
				}
				const snap = await browser.withTab(url, (p) => p.snapshot({ interactive: !hasFlag(rest, "--all") }));
				process.stdout.write(`${wrapUntrusted(snap.text)}\n`);
				return 0;
			}
			case "shot": {
				const out = flagValue(rest, "--out");
				const url = positionalArgs(rest, new Set(["--out"]))[0];
				if (!url) {
					process.stderr.write(`Usage: ${COMMAND_NAME} browse shot <url> [--annotate] [--full-page] --out <file.png>\n`);
					return 2;
				}
				const shot = await browser.withTab(url, (p) =>
					p.screenshot({ annotate: hasFlag(rest, "--annotate"), fullPage: hasFlag(rest, "--full-page") }),
				);
				if (out) {
					mkdirSync(dirname(out), { recursive: true });
					writeFileSync(out, Buffer.from(shot.base64, "base64"));
					process.stdout.write(`${JSON.stringify({ saved: out, marks: shot.marks ?? 0 })}\n`);
				} else {
					process.stdout.write(`${JSON.stringify({ bytes: shot.base64.length, marks: shot.marks ?? 0 })}\n`);
				}
				return 0;
			}
			default:
				process.stderr.write(`Unknown browse subcommand '${sub}'. Run '${COMMAND_NAME} --help'.\n`);
				return 2;
		}
	} catch (err) {
		process.stderr.write(`${COMMAND_NAME} browse error: ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		await browser.shutdown();
	}
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
	const cmd = argv[0];
	const rest = argv.slice(1);

	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		process.stdout.write(helpText());
		return 0;
	}
	if (cmd === "-v" || cmd === "--version" || cmd === "version") {
		process.stdout.write(`${VERSION}\n`);
		return 0;
	}

	switch (cmd) {
		case "panel":
			return writePanel(rest);
		case "repl": {
			if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
				process.stdout.write(REPL_HELP);
				return 0;
			}
			const timeoutStr = flagValue(rest, "--timeout");
			if (hasFlag(rest, "--timeout") && (!Number.isSafeInteger(Number(timeoutStr)) || Number(timeoutStr) <= 0 || Number(timeoutStr) > 2147483647)) {
				process.stderr.write("Use a positive --timeout in milliseconds.\n");
				return 2;
			}
			return runRepl({
				code: flagValue(rest, "-e") ?? flagValue(rest, "--eval"),
				file: flagValue(rest, "-f") ?? flagValue(rest, "--file"),
				timeoutMs: timeoutStr ? Number(timeoutStr) : undefined,
				json: hasFlag(rest, "--json"),
			});
		}
		case "mcp": {
			let tools: ToolScope = "both";
			let scoped = false;
			for (let i = 0; i < rest.length; ++i) {
				if (rest[i] === "--connector") continue;
				const value = rest[i] === "--tools" ? rest[++i] : undefined;
				if (scoped || (value !== "computer" && value !== "browse" && value !== "both")) {
					process.stderr.write(`Usage: ${COMMAND_NAME} mcp [--tools computer|browse|both] [--connector]\n`);
					return 2;
				}
				tools = value;
				scoped = true;
			}
			if (hasFlag(rest, "--connector") && tools === "browse") {
				process.stderr.write("Choose computer, browse or both. Connector mode supports only computer tools.\n");
				return 2;
			}
			await runMcpServer({
				connector: hasFlag(rest, "--connector"),
				tools,
				version: VERSION,
			});
			return 0;
		}
		case "grant":
		case "grants":
			return runNativeGrant([cmd, ...rest]);
		case "doctor":
			return runDoctor({ json: hasFlag(rest, "--json") });
		case "setup":
			return runSetup({ json: hasFlag(rest, "--json"), command: flagValue(rest, "--command") });
		case "browse":
			return runBrowseCommand(rest);
		case "windows":
			return runSingleComputerVerb("windows", {});
		case "open": {
			const app = positionalArgs(rest, new Set())[0];
			if (!app) {
				process.stderr.write(`Usage: ${COMMAND_NAME} open <app> [--reuse]\n`);
				return 2;
			}
			return runSingleComputerVerb("open", { app, ...(hasFlag(rest, "--reuse") ? { new_window: false } : {}) });
		}
		case "snapshot": {
			const win = parseWindowId(positionalArgs(rest, new Set(["--depth", "--max", "--query"]))[0]);
			if (win === undefined) {
				process.stderr.write(`Usage: ${COMMAND_NAME} snapshot <window-id> [--annotate] [--screenshot] [--depth <n>] [--max <n>] [--query <text>]\n`);
				return 2;
			}
			const depth = flagValue(rest, "--depth");
			const max = flagValue(rest, "--max");
			const query = flagValue(rest, "--query");
			const annotate = hasFlag(rest, "--annotate");
			return runSingleComputerVerb("snapshot", {
				window: win,
				...(annotate ? { screenshot: true, annotate: true } : hasFlag(rest, "--screenshot") ? { screenshot: true } : {}),
				...(depth ? { depth: Number(depth) } : {}),
				...(max ? { max_elements: Number(max) } : {}),
				...(query ? { query } : {}),
			});
		}
		case "find": {
			const pos = positionalArgs(rest, new Set(["--role"]));
			const win = parseWindowId(pos[0]);
			if (win === undefined || pos.length < 2) {
				process.stderr.write(`Usage: ${COMMAND_NAME} find <window-id> <text> [--role <role>]\n`);
				return 2;
			}
			const role = flagValue(rest, "--role");
			return runSingleComputerVerb("find", { window: win, text: pos[1], ...(role ? { role } : {}) });
		}
		case "click": {
			const win = parseWindowId(flagValue(rest, "--window"));
			const text = flagValue(rest, "--text") ?? flagValue(rest, "--label");
			const role = flagValue(rest, "--role");
			const pos = positionalArgs(rest, new Set(["--window", "--text", "--label", "--role"]))[0];
			const args = win !== undefined && text ? { window: win, text, ...(role ? { role } : {}) } : !hasFlag(rest, "--window") && pos ? { ref: pos } : undefined;
			if (!args) {
				process.stderr.write(`Usage: ${COMMAND_NAME} click <ref> | ${COMMAND_NAME} click --window <id> --text <label>\n`);
				return 2;
			}
			return runSingleComputerVerb("click", args);
		}
		case "type": {
			const win = parseWindowId(flagValue(rest, "--window"));
			const label = flagValue(rest, "--label");
			const ref = flagValue(rest, "--ref");
			const text = flagValue(rest, "--text");
			if (!text || (!ref && !(win !== undefined && label))) {
				process.stderr.write(`Usage: ${COMMAND_NAME} type --window <id> --label <label> --text <value>\n`);
				return 2;
			}
			const clear = hasFlag(rest, "--clear");
			return runSingleComputerVerb(clear ? "set_value" : "type", {
				...(ref ? { ref } : { window: win, label }),
				...(clear ? { value: text } : { text }),
			});
		}
		case "wait-for": {
			const win = parseWindowId(positionalArgs(rest, new Set(["--text", "--label", "--query", "--role", "--timeout"]))[0]);
			if (win === undefined) {
				process.stderr.write(`Usage: ${COMMAND_NAME} wait-for <window-id> [--text <text>] [--query <q>] [--role <role>] [--gone] [--timeout <ms>]\n`);
				return 2;
			}
			const text = flagValue(rest, "--text") ?? flagValue(rest, "--label");
			const query = flagValue(rest, "--query");
			const role = flagValue(rest, "--role");
			const timeout = flagValue(rest, "--timeout");
			return runSingleComputerVerb("wait_for", {
				window: win,
				...(text ? { text } : {}),
				...(query ? { query } : {}),
				...(role ? { role } : {}),
				...(hasFlag(rest, "--gone") ? { gone: true } : {}),
				...(timeout ? { timeout_ms: Number(timeout) } : {}),
			});
		}
		case "shot": {
			const out = flagValue(rest, "--out");
			const win = parseWindowId(positionalArgs(rest, new Set(["--out"]))[0]);
			if (win === undefined) {
				process.stderr.write(`Usage: ${COMMAND_NAME} shot <window-id> [--annotate] [--out <file.png>]\n`);
				return 2;
			}
			return runSingleComputerVerb("shot", { window: win, ...(hasFlag(rest, "--annotate") ? { annotate: true } : {}) }, out);
		}
		case "close": {
			const win = parseWindowId(positionalArgs(rest, new Set())[0]);
			if (win === undefined) {
				process.stderr.write(`Usage: ${COMMAND_NAME} close <window-id>\n`);
				return 2;
			}
			return runSingleComputerVerb("close", { window: win });
		}
		case "call": {
			const verb = rest[0];
			const jsonStr = rest[1] ?? "{}";
			if (!verb) {
				process.stderr.write(`Usage: ${COMMAND_NAME} call <verb> '<json-args>'\n`);
				return 2;
			}
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(jsonStr) as Record<string, unknown>;
			} catch (err) {
				process.stderr.write(`Invalid JSON args: ${err instanceof Error ? err.message : String(err)}\n`);
				return 2;
			}
			return runSingleComputerVerb(verb, parsed);
		}
		default:
			process.stderr.write(`Unknown command '${cmd}'. Run '${COMMAND_NAME} --help' for usage.\n`);
			return 2;
	}
}

function isDirectRun(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(realpathSync(entry)).href === pathToFileURL(realpathSync(new URL(import.meta.url))).href;
	} catch {
		return pathToFileURL(entry).href === import.meta.url;
	}
}

if (isDirectRun()) {
	main().then((code) => {
		process.exitCode = code;
	});
}
