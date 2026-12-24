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

function parseResult(res: CallResult): unknown {
	const texts = res.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text);
	if (res.isError) {
		const msg = texts.filter(Boolean).join("\n") || "computer tool failed";
		throw new Error(msg);
	}
	const images = res.content.filter((c) => c.type === "image");
	if (images.length && !texts.length) return { images };
	if (texts.length === 1 && !images.length) {
		try {
			return JSON.parse(texts[0]);
		} catch {
			return texts[0];
		}
	}
	return { text: texts.join("\n"), ...(images.length ? { images } : {}) };
}

function toWinId(windowId: number | string): number {
	const n = typeof windowId === "number" ? windowId : Number(windowId);
	if (!Number.isInteger(n)) throw new Error(`window id must be an integer, got: ${windowId}`);
	return n;
}

function createWindowHandle(call: (verb: string, args: Record<string, unknown>) => Promise<unknown>, windowId: number | string) {
	const wid = toWinId(windowId);
	return {
		id: wid,
		snap: (opts: Record<string, unknown> = {}) => call("snapshot", { window: wid, ...opts }),
		snapshot: (opts: Record<string, unknown> = {}) => call("snapshot", { window: wid, ...opts }),
		find: (query: string, opts: Record<string, unknown> = {}) => call("find", { window: wid, text: query, ...opts }),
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
		steps: (list: Record<string, unknown>[], opts: Record<string, unknown> = {}) => call("run_steps", { steps: list, ...opts }),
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

	const callComputer = async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
		const client = await ensureComputer();
		const res = await client.call(verb, args, abort.signal);
		return parseResult(res);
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
	if (deadline) timers.add(setInterval(() => {
		try { evaluate(""); } catch (error) { abort.abort(error); }
	}, 10));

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
		if (timer) clearTimeout(timer);
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigInt);
		for (const id of timers) clearTimeout(id);
		await browser.shutdown().catch(() => {});
		computerClient?.close();
	}
}
