import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { ZeroExtBrowser, wrapUntrusted } from "./browser.ts";
import { COMMAND_NAME, type CallResult, ComputerClient, findHelper, handsHowTo } from "./computer.ts";

export interface ReplOptions {
	code?: string;
	file?: string;
	timeoutMs?: number;
	json?: boolean;
}

type Args = Record<string, unknown>;
type NativeCall = (verb: string, args?: Args, singleText?: boolean) => Promise<unknown>;

function record(value: unknown): value is Args {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decode(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

// A JSON field called "rows" cannot substitute for a separate closing read.
const receivedRows = new WeakSet<object>();

function parseResult(res: CallResult, batch: boolean): unknown {
	if (batch && (!Array.isArray(res?.content) || res.content.some(part =>
		!record(part) || (part.type === "text" ? typeof part.text !== "string" :
			part.type !== "image" || typeof part.data !== "string" || typeof part.mimeType !== "string")))) {
		throw Object.assign(new Error("Malformed batch response. Inspect the window before retrying."), { result: res });
	}
	const texts = res.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text);
	const images = res.content.filter((c) => c.type === "image");
	const text = texts.join("\n");
	// Only the first part can be a helper envelope. Rows belong to the app, even if they look like JSON.
	const first = res.content[0];
	const envelope = first?.type === "text" && typeof first.text === "string" ? decode(first.text) : undefined;
	let result: unknown = { text, ...(images.length ? { images } : {}) };
	if (images.length && !texts.length) result = { images };
	else if (texts.length === 1 && !images.length) result = envelope;
	else if (batch && record(envelope)) {
		const parts = { ...envelope, text, images: images.length ? images : undefined, rows: texts.length > 1 ? texts.slice(1).join("\n") : undefined };
		if (texts.length > 1) receivedRows.add(parts);
		result = parts;
	}
	if (res.isError) {
		const failure = new Error(text || "computer tool failed");
		throw batch ? Object.assign(failure, { result: result ?? res }) : failure;
	}
	return result;
}

function stepName(name: string) {
	return name.replace(/^computer_/, "").replaceAll("-", "_");
}

function completed(result: unknown, tools: string[], window: number): boolean {
	if (!record(result) || result.ok !== true || result.error != null || !record(result.data)) return false;
	const data = result.data;
	if (data.complete !== true || data.stopped != null || data.read_error != null ||
		data.done !== tools.length || data.of !== tools.length || !Array.isArray(data.steps) || data.steps.length !== tools.length) return false;
	if ("read" in data) {
		if (!record(data.read) || data.read.error != null || ("ok" in data.read && data.read.ok !== true) ||
			("window" in data.read && data.read.window !== window)) return false;
		if ("text_below" in data.read && (typeof data.read.text_below !== "boolean" ||
			data.read.text_below !== receivedRows.has(result))) return false;
	}
	return data.steps.every((line: unknown, i: number) => record(line) && line.step === i + 1 &&
		typeof line.tool === "string" && stepName(line.tool) === tools[i] && line.ok === true &&
		(!("window" in line) || line.window === window) &&
		line.error == null && line.opened == null && line.may_land == null &&
		// The Mac helper also reports how it confirmed a row selection.
		(!("landed" in line) || line.landed === true || (tools[i] === "click" &&
			(line.landed === "press" || line.landed === "selection_write" || line.landed === "already_selected"))) &&
		(line.verified === true || (tools[i] === "wait_for" && line.verified === undefined)));
}

const protectedText = /password|passcode|secret|secure|protected|hidden|offscreen/i;

function textTarget(window: number, label: unknown, role: unknown) {
	if (!Number.isSafeInteger(window) || typeof label !== "string" || !label.trim() ||
		(role !== undefined && (typeof role !== "string" || !role.trim()))) {
		throw new Error("Use a window ID, a nonempty accessible name and an optional role.");
	}
	if (/password|passcode/i.test(label) || (role && protectedText.test(role))) {
		throw new Error("Choose a non-sensitive text control.");
	}
	return { window, name: label, ...(role === undefined ? {} : { role }), limit: 2 };
}

// A find value can be just a preview. Read the live title and text using the full
// reference from this find, never a bare row from a concurrent window's snapshot.
async function readText(call: NativeCall, target: ReturnType<typeof textTarget>): Promise<string> {
	const {window, name, role} = target;
	let snapshot: unknown;
	function checked(data: unknown): data is Args {
		return record(data) && data.error == null && (!("ok" in data) || data.ok === true) && data.visible !== false &&
			(!("states" in data) || (Array.isArray(data.states) && data.states.every(s => typeof s === "string"))) &&
			!data.hidden && !data.offscreen && !data.secure && !data.protected && !data.password && !data.secret &&
			!protectedText.test([data.role, data.subrole, data.states].join(" ")) &&
			(snapshot === undefined || !("snapshot_id" in data) || data.snapshot_id === snapshot) && (!("truncated" in data) || data.truncated === false) &&
			(!("complete" in data) || data.complete === true) &&
			!("window" in data && data.window !== window) &&
			!("target" in data && (!record(data.target) || data.target.window !== window));
	}
	function payload(reply: unknown) {
		if (record(reply) && record(reply.error) && typeof reply.error.message === "string") {
			throw Object.assign(new Error(reply.error.message), {result:reply});
		}
		if (!checked(reply) || reply.ok !== true || !checked(reply.data)) {
			throw new Error("Incomplete desktop read. Inspect the window.");
		}
		return reply.data;
	}
	const found = await call("find", target, true);
	const data = payload(found);
	snapshot = data.snapshot_id;
	if (!checked(found)) throw new Error("Inconsistent desktop snapshot.");
	const row = Array.isArray(data.matches) && data.matches.length === 1 ? data.matches[0] : null;
	if (data.window !== window || data.count !== 1 || !checked(row) || (row.name ?? row.title) !== name ||
		typeof row.role !== "string" || !row.role.trim() || (role !== undefined && row.role !== role)) {
		throw new Error("Expected one exact desktop match. Check the name, role and window.");
	}
	const matchedRole = row.role;
	const ref = row.ref ?? row.ref_id;
	if (typeof ref !== "string" || !/^@s[a-z0-9]+:e[1-9]\d*$/.test(ref) ||
		ref.slice(1, ref.indexOf(":")) !== data.snapshot_id || ("ref_id" in row && row.ref_id !== ref)) {
		throw new Error("Expected a reference from the current desktop read.");
	}
	async function get(property: string) {
		const response = await call("get", {ref, property}, true);
		const item = payload(response);
		for (const part of [response, item]) {
			if (!record(part) || ("name" in part && part.name !== name) || ("title" in part && part.title !== name) ||
				("role" in part && part.role !== matchedRole)) throw new Error("Desktop control changed. Check the window.");
		}
		if ((item.ref ?? item.ref_id) !== ref || ("ref_id" in item && item.ref_id !== ref) ||
			item.property !== property || typeof item.value !== "string") throw new Error("Unconfirmed desktop text.");
		return item.value;
	}
	if (await get("title") !== name) throw new Error("Desktop control changed. Check the window.");
	return get("text");
}

// Local MCP uses the same exact-match and live title checks as win(id).readText.
export async function readLocalText(request: (verb: string, args?: Args) => Promise<CallResult>, args: Args) {
	if (Object.keys(args).some(k => !["window","label","role"].includes(k)) ||
		typeof args.label !== "string" || protectedText.test(args.label)) throw new Error("Invalid desktop field");
	return readText(async (verb, input) => {
		const reply = await request(verb, input);
		if (reply.isError || !Array.isArray(reply.content) || reply.content.length !== 1 ||
			reply.content[0]?.type !== "text" || typeof reply.content[0].text !== "string") {
			throw new Error("Incomplete desktop response");
		}
		return parseResult(reply, false);
	}, textTarget(args.window as number, args.label, args.role));
}

function expectedText(window: number, opts: Args) {
	if (!("expectText" in opts)) return;
	const expected = opts.expectText;
	if (!record(expected) || Object.keys(expected).some(k => !["label", "role", "text"].includes(k))) {
		throw new Error("Use expectText: {label, role?, text}.");
	}
	const { label, role, text } = expected;
	if (typeof text !== "string" || !text.trim()) throw new Error("Expect nonempty desktop text.");
	return { target: textTarget(window, label, role), text };
}

async function windowSteps(call: NativeCall, window: number, list: Args[], opts: Args = {}) {
	if (!Number.isSafeInteger(window) || !Array.isArray(list) || !record(opts)) {
		throw new Error("Use a safe integer window ID, a step list and an options object.");
	}
	const { requireComplete, wait } = opts;
	const expected = expectedText(window, opts);
	if (expected && requireComplete !== true) throw new Error("expectText requires requireComplete: true.");
	if (Object.keys(opts).some(key => key !== "requireComplete" && key !== "wait" && key !== "expectText") ||
		(requireComplete !== undefined && typeof requireComplete !== "boolean") ||
		(wait !== undefined && !(typeof wait === "number" && Number.isInteger(wait) && wait >= 0 && wait <= 120))) {
		throw new Error("Use requireComplete (boolean), wait (0 to 120 seconds) and optional expectText.");
	}
	// Construct the wire list ourselves. A custom toJSON or a hidden target must
	// never turn an explicit window or ref into an implicit one.
	const steps = Array.from({length: list.length}, (_, i) => {
		const step = list[i];
		const tool = step?.tool, input = step?.args;
		if (!record(step) || typeof tool !== "string" || !record(input) ||
			Object.keys(step).some(key => key !== "tool" && key !== "args")) {
			throw new Error(`Step ${i + 1} needs {tool, args}.`);
		}
		const fields = Object.getOwnPropertyDescriptors(input);
		for (const key of ["window", "ref"]) {
			if (key in input && !Object.hasOwn(fields, key)) {
				throw new Error(`Step ${i + 1} has an inherited ${key}. Nothing ran.`);
			}
		}
		const args: Args = Object.create(null);
		for (const [key, field] of Object.entries(fields)) {
			if (!field.enumerable || !("value" in field) || field.value === undefined ||
				(typeof field.value === "number" && !Number.isFinite(field.value)) || key === "toJSON") {
				throw new Error(`Step ${i + 1} needs plain JSON arguments. Nothing ran.`);
			}
			args[key] = field.value;
		}
		if (("window" in args && !Number.isSafeInteger(args.window)) ||
			("ref" in args && typeof args.ref !== "string")) throw new Error("Invalid step target. Nothing ran.");
		if (requireComplete && ("ref" in args || ("window" in args && args.window !== window))) {
			throw new Error(`Step ${i + 1} must target window ${window} without a ref. Nothing ran.`);
		}
		if (!("ref" in args) && !("window" in args)) args.window = window;
		return { tool, args: structuredClone(args) };
	});
	const result = await call("run_steps", { steps, ...(wait !== undefined ? { wait } : {}) });
	if (requireComplete && !completed(result, steps.map(s => stepName(s.tool)), window)) {
		throw Object.assign(new Error("Batch not confirmed. Inspect the window before retrying. Earlier actions may have landed."), { result });
	}
	if (expected) {
		try {
			if (await readText(call, expected.target) !== expected.text) throw new Error("Desktop text did not match.");
		} catch (cause) {
			const why = cause instanceof Error ? cause.message : String(cause);
			throw Object.assign(new Error(`Batch ran. Inspect the window before retrying. ${why}`, {cause}), {result});
		}
	}
	return result;
}

function toWinId(windowId: number | string): number {
	const n = typeof windowId === "number" ? windowId : typeof windowId === "string" && windowId.trim() ? Number(windowId) : NaN;
	if (!Number.isInteger(n)) throw new Error(`window id must be an integer, got: ${windowId}`);
	return n;
}

function createWindowHandle(call: NativeCall, windowId: number | string) {
	const wid = toWinId(windowId);
	return {
		id: wid,
		snap: (opts: Record<string, unknown> = {}) => call("snapshot", { window: wid, ...opts }),
		snapshot: (opts: Record<string, unknown> = {}) => call("snapshot", { window: wid, ...opts }),
		find: (query: string, opts: Record<string, unknown> = {}) => call("find", { window: wid, text: query, ...opts }),
		readText: async (label: string, opts: Args = {}) => {
			if (!record(opts) || Object.keys(opts).some(key => key !== "role")) throw new Error("Use readText(label, {role}).");
			return readText(call, textTarget(wid, label, opts.role));
		},
		get: (ref: string, opts: Record<string, unknown> = {}) => call("get", { ref, ...opts }),
		click: (target: string | Record<string, unknown>, opts: Record<string, unknown> = {}) =>
			typeof target === "string"
				? /^(@s[a-z0-9]+:e\d+|\d+)$/.test(target)
					? call("click", { ref: target, ...opts })
					: call("click", { window: wid, text: target, ...opts })
				: call("click", { window: wid, ...target, ...opts }),
		type: (target: string | Record<string, unknown>, text: string, opts: Record<string, unknown> = {}) =>
			typeof target === "string"
				? /^(@s[a-z0-9]+:e\d+|\d+)$/.test(target)
					? call("type", { ref: target, text, ...opts })
					: call("type", { window: wid, label: target, text, ...opts })
				: call("type", { window: wid, ...target, text, ...opts }),
		setValue: (target: string | Record<string, unknown>, value: string) =>
			typeof target === "string"
				? /^(@s[a-z0-9]+:e\d+|\d+)$/.test(target)
					? call("set_value", { ref: target, value })
					: call("set_value", { window: wid, label: target, value })
				: call("set_value", { window: wid, ...target, value }),
		toggle: (target: string | Record<string, unknown>) =>
			typeof target === "string"
				? /^(@s[a-z0-9]+:e\d+|\d+)$/.test(target)
					? call("toggle", { ref: target })
					: call("toggle", { window: wid, label: target })
				: call("toggle", { window: wid, ...target }),
		select: (target: string | Record<string, unknown>, option: string) =>
			typeof target === "string"
				? /^(@s[a-z0-9]+:e\d+|\d+)$/.test(target)
					? call("select", { ref: target, option })
					: call("select", { window: wid, label: target, option })
				: call("select", { window: wid, ...target, option }),
		scroll: (target: string | Record<string, unknown>, direction: string, amount?: number) =>
			typeof target === "string"
				? /^(@s[a-z0-9]+:e\d+|\d+)$/.test(target)
					? call("scroll", { ref: target, direction, ...(amount !== undefined ? { amount } : {}) })
					: call("scroll", { window: wid, label: target, direction, ...(amount !== undefined ? { amount } : {}) })
				: call("scroll", { window: wid, ...target, direction, ...(amount !== undefined ? { amount } : {}) }),
		press: (ref: string, key: string) => call("press", { ref, key }),
		clickAt: (x: number, y: number, opts: Record<string, unknown> = {}) => call("click_at", { window: wid, x, y, ...opts }),
		drag: (x: number, y: number, x2: number, y2: number, opts: Record<string, unknown> = {}) => call("drag", { window: wid, x, y, x2, y2, ...opts }),
		menu: (path: string) => call("menu", { window: wid, path }),
		waitFor: (opts: string | Record<string, unknown>) =>
			typeof opts === "string" ? call("wait_for", { window: wid, text: opts }) : call("wait_for", { window: wid, ...opts }),
		shot: (opts: Record<string, unknown> = {}) => call("shot", { window: wid, ...opts }),
		steps: (list: Args[], opts?: Args) => windowSteps(call, wid, list, opts),
		close: () => call("close", { window: wid }),
	};
}

/**
 * Ardia-style single-session JS REPL combining background OS computer use
 * and zero-extension hybrid CDP browsing.
 */
export async function runRepl(opts: ReplOptions): Promise<number> {
	let source = opts.code;
	if (opts.file) {
		source = readFileSync(opts.file, "utf8");
	}
	if (!source) {
		source = readFileSync(0, "utf8");
	}
	if (!source.trim()) {
		process.stderr.write(`${COMMAND_NAME} repl: pass -e <code>, -f <file>, or pipe code on stdin.\n`);
		return 2;
	}

	let computerClient: ComputerClient | undefined;
	let loading: Promise<void> | undefined;
	const abort = new AbortController();
	const ensureComputer = async (): Promise<ComputerClient> => {
		abort.signal.throwIfAborted();
		if (!computerClient || computerClient.isStopped) {
			computerClient?.close();
			const helper = findHelper();
			if (!helper) throw new Error("local-studio-computer helper not found. " + handsHowTo());
			const next = new ComputerClient(helper.path, "local");
			computerClient = next;
			loading = next.loadLocal(15_000).catch((err) => {
				next.close();
				if (computerClient === next) {
					computerClient = undefined;
					loading = undefined;
				}
				throw err;
			});
		}
		await loading;
		abort.signal.throwIfAborted();
		return computerClient;
	};

	const callComputer: NativeCall = async (verb, args = {}, singleText = false) => {
		try {
			const client = await ensureComputer();
			const res = await client.call(verb, args, abort.signal);
			if (singleText && !res.isError && (!Array.isArray(res.content) || res.content.length !== 1 ||
				res.content[0]?.type !== "text" || typeof res.content[0].text !== "string")) {
				throw new Error("Expected a single desktop text response.");
			}
			return parseResult(res, verb === "run_steps" || verb === "computer_run_steps");
		} finally {
			// After the host promise settles, resume the VM without waiting a full timer tick.
			if (deadline && !closed && !wake) wake = setImmediate(resume);
		}
	};

	const browser = new ZeroExtBrowser();

	let timer: NodeJS.Timeout | undefined;
	const cancelled = new Promise<never>((_, reject) => {
		abort.signal.addEventListener("abort", () => {
			void computerClient?.stop().catch(() => {});
			reject(abort.signal.reason);
		}, {once:true});
	});
	const onSigInt = () => abort.abort(new Error("Interrupted"));
	process.once("SIGINT", onSigInt);
	process.once("SIGTERM", onSigInt);
	if (opts.timeoutMs) timer = setTimeout(() => abort.abort(new Error("REPL timed out")), opts.timeoutMs);
	const timers = new Set<NodeJS.Timeout>();
	const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : undefined;
	const evaluate = (code: string) => {
		const remaining = deadline === undefined ? undefined : deadline - Date.now();
		if (remaining !== undefined && remaining < 1) throw new Error("REPL timed out");
		return runInContext(code, ctx, { timeout: remaining });
	};
	const invoke = (fn: (...args: unknown[]) => void, args: unknown[]) => {
		if (!deadline) return fn(...args);
		try {
			ctx.__timerCallback = () => fn(...args);
			evaluate("__timerCallback()");
		} catch (error) {
			abort.abort(error);
		} finally {
			delete ctx.__timerCallback;
		}
	};
	const later = (fn: (...args:unknown[]) => void, ms:number, ...args:unknown[]) => {
		const id = setTimeout(() => {timers.delete(id); invoke(fn, args);}, ms);
		timers.add(id);
		return id;
	};
	const logs: unknown[] = [];
	const print = (...args: unknown[]) => {
		if (opts.json) {
			logs.push(args.length === 1 ? args[0] : args);
		} else {
			console.log(...args);
		}
	};

	const scope: Record<string, unknown> = {
		// Utility
		print,
		sleep: (ms: number) => new Promise<void>((r) => later(() => r(), ms)),
		wrapUntrusted,

		// Native helper calls share one session.
		windows: () => callComputer("windows", {}),
		openApp: (app: string, opts: Record<string, unknown> = {}) => callComputer("open", { app, ...opts }),
		win: (windowId: number | string) => createWindowHandle(callComputer, windowId),
		snap: (window: number | string, opts: Record<string, unknown> = {}) => callComputer("snapshot", { window: toWinId(window), ...opts }),
		snapshot: (window: number | string, opts: Record<string, unknown> = {}) => callComputer("snapshot", { window: toWinId(window), ...opts }),
		find: (window: number | string, text: string, opts: Record<string, unknown> = {}) => callComputer("find", { window: toWinId(window), text, ...opts }),
		get: (ref: string, opts: Record<string, unknown> = {}) => callComputer("get", { ref, ...opts }),
		click: (args: Record<string, unknown>) => callComputer("click", args),
		type: (args: Record<string, unknown>) => callComputer("type", args),
		setValue: (args: Record<string, unknown>) => callComputer("set_value", args),
		press: (args: Record<string, unknown>) => callComputer("press", args),
		clickAt: (args: Record<string, unknown>) => callComputer("click_at", args),
		drag: (args: Record<string, unknown>) => callComputer("drag", args),
		scroll: (args: Record<string, unknown>) => callComputer("scroll", args),
		select: (args: Record<string, unknown>) => callComputer("select", args),
		toggle: (args: Record<string, unknown>) => callComputer("toggle", args),
		menu: (args: Record<string, unknown>) => callComputer("menu", args),
		waitFor: (args: Record<string, unknown>) => callComputer("wait_for", args),
		shot: (args: Record<string, unknown>) => callComputer("shot", args),
		steps: (args: Record<string, unknown>) => callComputer("run_steps", args),
		close: (window: number | string) => callComputer("close", { window: toWinId(window) }),
		stop: async () => (computerClient ? computerClient.stop() : { stopped: false }),
		computer: { call: callComputer, stop: async () => (computerClient ? computerClient.stop() : { stopped: false }) },

		// Each script owns its browser tabs.
		browser,
		openTab: (url?: string) => browser.openTab(url),
		openTabs: (urls: string[]) => browser.openTabs(urls),
		connectTab: (targetId?: string) => browser.connectTab(targetId),
		withTab: <T>(url: string, fn: (page: Awaited<ReturnType<ZeroExtBrowser["openTab"]>>) => Promise<T>) => browser.withTab(url, fn),
		withTabs: <T>(urls: string[], fn: (pages: Awaited<ReturnType<ZeroExtBrowser["openTabs"]>>) => Promise<T>) => browser.withTabs(urls, fn),
		readUrls: (urls: string[], readOpts?: { selector?: string }) => browser.readUrls(urls, readOpts),
		listTabs: () => browser.listTabs(),
		closeTab: (targetId?: string) => browser.closeTab(targetId),
		closeTabs: () => browser.closeTabs(),
	};

	const ctx = createContext({
		...scope,
		console,
		setTimeout: later,
		clearTimeout,
		setInterval: (fn: () => void, ms:number) => {const id=setInterval(() => invoke(fn, []), ms); timers.add(id); return id;},
		clearInterval,
		URL,
		URLSearchParams,
		Buffer,
		fetch,
		AbortController,
		AbortSignal,
		process,
	}, deadline ? { microtaskMode: "afterEvaluate" } : {});
	// Promise continuations in the private VM queue must also run under the remaining
	// deadline. Host IO settles between evaluations, including native and browser calls.
	let closed = false;
	let wake: NodeJS.Immediate | undefined;
	function resume() {
		if (wake) clearImmediate(wake);
		wake = undefined;
		if (closed || abort.signal.aborted) return;
		try { evaluate(""); } catch (error) { abort.abort(error); }
	}
	if (deadline) timers.add(setInterval(resume, 10));

	try {
		const result = await Promise.race([cancelled, evaluate(`(async () => {\n${source}\n})()`) as Promise<unknown>]);
		if (opts.json) {
			process.stdout.write(`${JSON.stringify({ ok: true, result: result ?? null, logs }, null, 2)}\n`);
		} else if (result !== undefined) {
			if (typeof result === "string") {
				process.stdout.write(`${result}\n`);
			} else {
				process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			}
		}
		return 0;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (opts.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: msg, logs }, null, 2)}\n`);
		} else {
			process.stderr.write(`${COMMAND_NAME} repl error: ${msg}\n`);
		}
		return 1;
	} finally {
		closed = true;
		if (wake) clearImmediate(wake);
		if (timer) clearTimeout(timer);
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigInt);
		for (const id of timers) clearTimeout(id);
		await browser.shutdown().catch(() => {});
		computerClient?.close();
	}
}
