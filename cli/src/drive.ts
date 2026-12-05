/**
 * Direct CLI driving for browser tabs and desktop computer use (`local-studio-browser open|read|text|find|click|fill|type|press|eval|shot|computer`).
 * Connects to the same warm native-host bridge socket and native computer-use helper as MCP, giving bash-native agents,
 * scripts, and humans zero-schema-overhead control in the session's background tab group.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { formatSnapshot, type Snapshot } from "../../src/bridge/format.ts";
import { BridgeClient, BridgeRpcError, isConnectionError, NOT_CONNECTED } from "./client.ts";
import { ComputerClient, computerReport, localComputerHelper } from "./computer.ts";
import { COMMAND_NAME } from "./self.ts";
import { c, sym } from "./ui.ts";

export class DriveUsageError extends Error {}

export interface DriveOptions {
	session?: string;
	tab?: string;
	json: boolean;
	interactive?: boolean;
	maxNodes?: string;
	maxText?: string;
	double?: boolean;
	right?: boolean;
	submit?: boolean;
	repeat?: string;
	full?: boolean;
	out?: string;
}

const REF_RE = /^@?((?:f\d+_)?e\d+)$/;

/**
 * Parse a CLI target into either `{ ref }` (`e12`, `@e12`, `f1_e3`, `@f1_e3`) or `{ selector }`.
 * Accepts `@eN` so agents switching from CLI tools like agent-browser keep their muscle memory.
 */
export function parseTarget(raw: string): { ref: string } | { selector: string } {
	const trimmed = raw.trim();
	if (!trimmed) throw new DriveUsageError("Target cannot be empty.");
	const match = REF_RE.exec(trimmed);
	if (match) return { ref: match[1] };
	return { selector: trimmed };
}

export function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw)) throw new DriveUsageError(`${flag} must be a non-negative integer.`);
	return Number(raw);
}

export function parseTabId(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw) || Number(raw) <= 0) throw new DriveUsageError("--tab must be a positive tab id.");
	return Number(raw);
}

function sessionName(opt?: string): string {
	const name = opt?.trim() || process.env.LOCAL_STUDIO_SESSION?.trim() || "cli";
	return name;
}

async function callBridge<T>(method: string, params: Record<string, unknown>, session: string): Promise<T> {
	const client = new BridgeClient({ name: `cli:${session}`, session, named: true });
	try {
		try {
			await client.connect();
		} catch (err) {
			if (isConnectionError(err) || (err instanceof Error && err.message.startsWith("The bridge at "))) throw new Error(NOT_CONNECTED);
			throw err;
		}
		if (!client.extensionConnected) throw new Error(NOT_CONNECTED);
		return (await client.call(method, params)) as T;
	} catch (err) {
		if (err instanceof BridgeRpcError) throw new Error(`${err.rpc.code}: ${err.rpc.message}`);
		throw err;
	} finally {
		client.close();
	}
}

function printJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printActionResult(summary: string, res: Record<string, unknown>, json: boolean): void {
	if (json) {
		printJson(res);
		return;
	}
	const lines: string[] = [summary];
	if (typeof res.effect === "string" && res.effect) lines.push(res.effect);
	if (typeof res.changes === "string" && res.changes) lines.push(res.changes);
	if (Array.isArray(res.newTabs) && res.newTabs.length) {
		const tabs = res.newTabs.map((t) => {
			const tab = t as { tabId?: number; url?: string; title?: string };
			return `tab ${tab.tabId ?? "?"}: ${tab.title || tab.url || ""}`.trim();
		});
		lines.push(`New tabs: ${tabs.join("; ")}`);
	}
	if (typeof res.dialog === "string" && res.dialog) lines.push(`Dialog: ${res.dialog}`);
	process.stdout.write(`${lines.join("\n")}\n`);
}

export async function runDrive(command: string, positional: string[], opts: DriveOptions): Promise<number> {
	const session = sessionName(opts.session);
	const tabId = parseTabId(opts.tab);
	const tabParam = tabId !== undefined ? { tabId } : {};

	switch (command) {
		case "open": {
			const url = positional[0];
			if (!url) throw new DriveUsageError(`Usage: ${COMMAND_NAME} open <url|back|forward> [--session <name>] [--tab ID] [--json]`);
			const res = await callBridge<{ tabId?: number; url?: string; title?: string; loading?: boolean }>("navigate", { url, ...tabParam }, session);
			if (opts.json) printJson(res);
			else process.stdout.write(`tab ${res.tabId ?? "?"}: ${res.title ? `${res.title} ` : ""}(${res.url ?? url})${res.loading ? " [loading]" : ""}\n`);
			return 0;
		}
		case "read": {
			const filter = opts.interactive ? "interactive" : "all";
			const maxNodes = parsePositiveInt(opts.maxNodes, "--max-nodes") ?? (opts.interactive ? 120 : 300);
			const maxTextChars = parsePositiveInt(opts.maxText, "--max-text") ?? (opts.interactive ? 0 : 3000);
			const snap = await callBridge<Snapshot>("snapshot", { filter, maxNodes, maxTextChars, ...tabParam }, session);
			if (opts.json) printJson(snap);
			else process.stdout.write(`${formatSnapshot(snap, "click/fill/type/press")}\n`);
			return 0;
		}
		case "text": {
			const query = positional[0];
			const res = await callBridge<{ text?: string; matches?: Array<{ text: string }>; truncated?: boolean }>("text", { ...(query ? { query } : {}), ...tabParam }, session);
			if (opts.json) printJson(res);
			else if (res.text !== undefined) process.stdout.write(`${res.text}\n`);
			else printJson(res);
			return 0;
		}
		case "find": {
			const query = positional[0];
			if (!query) throw new DriveUsageError(`Usage: ${COMMAND_NAME} find <query> [--session <name>] [--tab ID] [--json]`);
			const res = await callBridge<{ matches?: Array<{ ref?: string; role?: string; name?: string }>; total?: number }>("find", { query, ...tabParam }, session);
			if (opts.json) printJson(res);
			else if (Array.isArray(res.matches) && res.matches.length) {
				for (const m of res.matches) process.stdout.write(`${m.ref ?? "?"} ${m.role ?? ""} ${JSON.stringify(m.name ?? "")}\n`);
			} else {
				process.stdout.write("No matching elements.\n");
			}
			return 0;
		}
		case "click": {
			const target = positional[0];
			if (!target) throw new DriveUsageError(`Usage: ${COMMAND_NAME} click <ref|selector> [--double] [--right] [--session <name>] [--tab ID] [--json]`);
			const params: Record<string, unknown> = {
				...parseTarget(target),
				...(opts.double ? { clickCount: 2 } : {}),
				...(opts.right ? { button: "right" } : {}),
				...tabParam,
			};
			const res = await callBridge<Record<string, unknown>>("click", params, session);
			printActionResult(`Clicked ${target}.`, res, opts.json);
			return 0;
		}
		case "fill": {
			const [target, value] = positional;
			if (!target || value === undefined) throw new DriveUsageError(`Usage: ${COMMAND_NAME} fill <ref|selector> <value> [--session <name>] [--tab ID] [--json]`);
			const res = await callBridge<Record<string, unknown>>("fill", { ...parseTarget(target), value, ...tabParam }, session);
			printActionResult(`Filled ${target}.`, res, opts.json);
			return 0;
		}
		case "type": {
			const text = positional[0];
			if (text === undefined) throw new DriveUsageError(`Usage: ${COMMAND_NAME} type <text> [--submit] [--session <name>] [--tab ID] [--json]`);
			const res = await callBridge<Record<string, unknown>>("type", { text, ...(opts.submit ? { submit: true } : {}), ...tabParam }, session);
			printActionResult(`Typed ${text.length} chars.`, res, opts.json);
			return 0;
		}
		case "press": {
			const key = positional[0];
			if (!key) throw new DriveUsageError(`Usage: ${COMMAND_NAME} press <key> [--repeat N] [--session <name>] [--tab ID] [--json]`);
			const repeat = parsePositiveInt(opts.repeat, "--repeat");
			const res = await callBridge<Record<string, unknown>>("press", { key, ...(repeat ? { repeat } : {}), ...tabParam }, session);
			printActionResult(`Pressed ${key}.`, res, opts.json);
			return 0;
		}
		case "eval": {
			const expression = positional[0];
			if (!expression) throw new DriveUsageError(`Usage: ${COMMAND_NAME} eval <js> [--session <name>] [--tab ID] [--json]`);
			const res = await callBridge<{ value?: unknown; type?: string }>("evaluate", { expression, ...tabParam }, session);
			if (opts.json) printJson(res);
			else process.stdout.write(`${typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2)}\n`);
			return 0;
		}
		case "shot": {
			const res = await callBridge<{ data?: string; width?: number; height?: number }>("screenshot", { ...(opts.full ? { fullPage: true } : {}), ...tabParam }, session);
			if (!res.data) throw new Error("Screenshot returned no image data.");
			const dest = resolve(opts.out ?? positional[0] ?? join(tmpdir(), `local-studio-shot-${Date.now()}.png`));
			mkdirSync(dirname(dest), { recursive: true });
			const buf = Buffer.from(res.data, "base64");
			writeFileSync(dest, buf);
			if (opts.json) printJson({ path: dest, bytes: buf.length, width: res.width, height: res.height });
			else process.stdout.write(`${dest}\n`);
			return 0;
		}
		default:
			throw new DriveUsageError(`Unknown browser command "${command}".`);
	}
}

export async function runComputer(positional: string[], opts: { json: boolean; out?: string }): Promise<number> {
	const sub = positional[0] ?? "status";
	if (sub === "status") {
		const report = await computerReport();
		if (opts.json) {
			printJson(report);
		} else if (!report.helper) {
			console.log(`${sym.warn} No computer-use helper found. Install local-studio-computer to drive desktop apps.`);
		} else {
			console.log(`${report.answered ? sym.ok : sym.fail} ${report.helper} ${c.dim(report.answered ? "answered" : "no answer")}`);
			for (const g of report.grants ?? []) console.log(`  ${g.ok ? sym.ok : sym.warn} ${g.name}: ${g.text}`);
		}
		return report.answered ? 0 : 1;
	}

	const helper = localComputerHelper();
	if (!helper) {
		const msg = "local-studio-computer is not installed. Run `local-studio-browser doctor` for details.";
		if (opts.json) printJson({ ok: false, error: msg });
		else console.error(msg);
		return 1;
	}

	let verb: string;
	let argsObj: Record<string, unknown> = {};
	if (sub === "windows") {
		verb = "windows";
	} else if (sub === "call") {
		verb = positional[1] ?? "";
		if (!verb) throw new DriveUsageError(`Usage: ${COMMAND_NAME} computer call <tool> [json] [--out FILE] [--json]`);
		verb = verb.replace(/^computer_/, "");
		const rawArgs = positional[2];
		if (rawArgs !== undefined) {
			try {
				const parsed = JSON.parse(rawArgs) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
				argsObj = parsed as Record<string, unknown>;
			} catch {
				throw new DriveUsageError("Tool arguments must be a JSON object, e.g. '{\"window\":\"...\"}'.");
			}
		}
	} else {
		throw new DriveUsageError(`Unknown computer subcommand "${sub}". Use: status, windows, call.`);
	}

	const client = new ComputerClient(helper, "local");
	try {
		await client.hello(5000);
		const res = await client.call(`computer_${verb}`, argsObj);
		if (opts.json) {
			printJson(res);
		} else {
			for (const item of res.content ?? []) {
				if (item.type === "text") {
					process.stdout.write(`${item.text}\n`);
				} else if (item.type === "image") {
					const dest = resolve(opts.out ?? join(tmpdir(), `local-studio-computer-${Date.now()}.png`));
					mkdirSync(dirname(dest), { recursive: true });
					writeFileSync(dest, Buffer.from(item.data, "base64"));
					process.stdout.write(`${dest}\n`);
				}
			}
		}
		return res.isError ? 1 : 0;
	} finally {
		client.close();
	}
}
