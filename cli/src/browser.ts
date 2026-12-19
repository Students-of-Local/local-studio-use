/**
 * Zero-extension hybrid browser engine for Local Studio Computer (`lsc`).
 *
 * Drives ANY Chromium browser (Chrome, Helium, Ardia, Brave, Edge, Arc, Chromium) with ZERO
 * browser extension:
 *   1. Attaches to a running browser exposing a local CDP debug port (LSC_CDP_URL or 9222/9223), OR
 *   2. Quietly launches a background headless Chromium (`--headless=new`, zero visible window,
 *      zero focus steal) using the user's installed browser binary.
 *
 * For non-CDP browsers (Safari, Firefox, Zen) or apps without a debug port, agents drive the
 * browser window seamlessly in the background through the native OS `ComputerClient`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

export interface BrowserCandidate {
	name: string;
	path: string;
}

export function findChromiumBinaries(): BrowserCandidate[] {
	const envBin = process.env.LSC_BROWSER_BIN;
	const found: BrowserCandidate[] = [];
	if (envBin && existsSync(envBin)) found.push({ name: "LSC_BROWSER_BIN", path: envBin });

	const home = homedir();
	const candidates: BrowserCandidate[] =
		process.platform === "darwin"
			? [
					{ name: "Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
					{ name: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
					{ name: "Helium", path: "/Applications/Helium.app/Contents/MacOS/Helium" },
					{ name: "Brave", path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
					{ name: "Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
					{ name: "Chrome (User)", path: join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome") },
				]
			: process.platform === "win32"
				? [
						{ name: "Chrome", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
						{ name: "Chrome (x86)", path: "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe" },
						{ name: "Edge", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" },
						{ name: "Brave", path: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" },
					]
				: [
						{ name: "Chromium", path: "/usr/bin/chromium" },
						{ name: "Chromium (bin)", path: "/usr/bin/chromium-browser" },
						{ name: "Chrome", path: "/usr/bin/google-chrome" },
						{ name: "Chrome Stable", path: "/usr/bin/google-chrome-stable" },
						{ name: "Helium", path: "/usr/bin/helium-browser" },
						{ name: "Brave", path: "/usr/bin/brave" },
						{ name: "Brave Browser", path: "/usr/bin/brave-browser" },
						{ name: "Edge", path: "/usr/bin/microsoft-edge" },
					];

	for (const c of candidates) {
		if (existsSync(c.path) && !found.some((x) => x.path === c.path)) found.push(c);
	}
	return found;
}

export function wrapUntrusted(text: string, tag = "page-data"): string {
	const nonce = randomBytes(6).toString("hex");
	return `<${tag} nonce="${nonce}">\n${text}\n</${tag}>`;
}

interface CdpTarget {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

class CdpConnection {
	private ws: WebSocket;
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
	private closed = false;

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.on("message", (raw) => {
			let msg: { id?: number; result?: unknown; error?: { message?: string } };
			try {
				msg = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (typeof msg.id !== "number") return;
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
			else p.resolve(msg.result);
		});
		ws.on("close", () => {
			this.closed = true;
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.reject(new Error("CDP connection closed"));
			}
			this.pending.clear();
		});
	}

	static connect(wsUrl: string, timeoutMs = 8_000): Promise<CdpConnection> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(wsUrl);
			const timer = setTimeout(() => {
				ws.terminate();
				reject(new Error(`CDP connect timed out: ${wsUrl}`));
			}, timeoutMs);
			ws.once("open", () => {
				clearTimeout(timer);
				resolve(new CdpConnection(ws));
			});
			ws.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000, sessionId?: string): Promise<T> {
		if (this.closed) return Promise.reject(new Error("CDP connection closed"));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP timeout on ${method}`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
			const payload: Record<string, unknown> = { id, method, params };
			if (sessionId) payload.sessionId = sessionId;
			this.ws.send(JSON.stringify(payload));
		});
	}

	session(sessionId: string): CdpClient {
		return {
			send: <T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000) =>
				this.send<T>(method, params, timeoutMs, sessionId),
			close: () => {
				void this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
			},
		};
	}

	close(): void {
		if (!this.closed) {
			this.closed = true;
			this.ws.close();
		}
	}
}

interface CdpClient {
	send<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
	close(): void;
}

export interface SnapshotResult {
	url: string;
	title: string;
	text: string;
	diff: string;
	refs: { ref: string; role: string; name: string; value?: string }[];
}

export interface FormField {
	ref: string;
	tag: string;
	type: string;
	label: string;
	name: string;
	value: string;
	required: boolean;
	options?: string[];
}

/** Target-bound zero-extension browser tab with Ardia-style ergonomic helpers. */
export class ZeroExtPage {
	private lastSnapLines: string[] = [];

	constructor(
		public readonly targetId: string,
		private readonly cdp: CdpClient,
		private readonly owned: boolean,
		private readonly closeFn: () => Promise<void>,
	) {}

	async init(): Promise<void> {
		await Promise.all([this.cdp.send("Page.enable"), this.cdp.send("Runtime.enable")]);
	}

	async eval<T = unknown>(expression: string): Promise<T> {
		const res = await this.cdp.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "page evaluation failed");
		}
		return res.result?.value as T;
	}

	async goto(url: string, waitMs = 800): Promise<{ url: string; title: string }> {
		const full = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;
		await this.cdp.send("Page.navigate", { url: full });
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			const state = await this.eval<string>("document.readyState").catch(() => "loading");
			if (state === "complete" || state === "interactive") break;
			await new Promise((r) => setTimeout(r, 80));
		}
		if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 400)));
		return { url: await this.url(), title: await this.title() };
	}

	async url(): Promise<string> {
		return this.eval<string>("location.href");
	}

	async title(): Promise<string> {
		return this.eval<string>("document.title");
	}

	/** Readable page text folding nav/footer chrome cleanly. */
	async read(opts: { selector?: string; maxChars?: number } = {}): Promise<string> {
		const sel = opts.selector ? JSON.stringify(opts.selector) : "null";
		const max = opts.maxChars ?? 30_000;
		const text = await this.eval<string>(`(() => {
			const root = (${sel} ? document.querySelector(${sel}) : null) || document.querySelector('main, article, [role="main"]') || document.body;
			if (!root) return '';
			const clone = root.cloneNode(true);
			for (const el of clone.querySelectorAll('script, style, noscript, svg, template')) el.remove();
			return (clone.innerText || clone.textContent || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${max});
		})()`);
		return text;
	}

	/** Interactive DOM snapshot assigning stable `@eN` refs and computing automatic diffs. */
	async snapshot(opts: { interactive?: boolean; max?: number } = {}): Promise<SnapshotResult> {
		const interactiveOnly = opts.interactive ?? true;
		const max = opts.max ?? 200;
		const res = await this.eval<{ url: string; title: string; refs: { ref: string; role: string; name: string; value?: string }[] }>(`(() => {
			const sel = ${interactiveOnly}
				? 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="combobox"], [contenteditable="true"]'
				: 'h1, h2, h3, a[href], button, input, textarea, select, label, [role]';
			const els = [...document.querySelectorAll(sel)];
			const refs = [];
			let n = 1;
			for (const el of els) {
				if (refs.length >= ${max}) break;
				const r = el.getBoundingClientRect();
				if (r.width < 2 || r.height < 2) continue;
				const style = getComputedStyle(el);
				if (style.visibility === 'hidden' || style.display === 'none') continue;
				const ref = '@e' + (n++);
				el.setAttribute('data-lsc-ref', ref);
				const role = el.getAttribute('role') || el.tagName.toLowerCase();
				const labelEl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : el.closest('label');
				const name = (el.getAttribute('aria-label') || labelEl?.innerText || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
				const val = ('value' in el && typeof el.value === 'string' && el.value) ? el.value.slice(0, 120) : undefined;
				refs.push({ ref, role, name, value: val });
			}
			return { url: location.href, title: document.title, refs };
		})()`);

		const lines = res.refs.map((r) => `[${r.ref}] ${r.role} "${r.name}"${r.value ? ` =${JSON.stringify(r.value)}` : ""}`);
		const prev = new Set(this.lastSnapLines);
		const curr = new Set(lines);
		const added = lines.filter((l) => !prev.has(l)).map((l) => `+ ${l}`);
		const removed = this.lastSnapLines.filter((l) => !curr.has(l)).map((l) => `- ${l}`);
		const diff = this.lastSnapLines.length ? [...added, ...removed].join("\n") || "(no changes)" : lines.join("\n");
		this.lastSnapLines = lines;
		return { url: res.url, title: res.title, text: lines.join("\n"), diff, refs: res.refs };
	}

	/** Extracts every visible form field with its `@eN` ref, label, current value, and `<select>` options. */
	async form(): Promise<FormField[]> {
		await this.snapshot({ interactive: true });
		return this.eval<FormField[]>(`(() => {
			const out = [];
			for (const el of document.querySelectorAll('input, textarea, select')) {
				const r = el.getBoundingClientRect();
				if (r.width < 2 || r.height < 2) continue;
				const ref = el.getAttribute('data-lsc-ref') || '';
				const labelEl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : el.closest('label');
				const label = (el.getAttribute('aria-label') || labelEl?.innerText || el.getAttribute('placeholder') || el.name || '').replace(/\\s+/g, ' ').trim();
				const options = el.tagName === 'SELECT' ? [...el.options].map(o => o.textContent.trim()) : undefined;
				out.push({
					ref,
					tag: el.tagName.toLowerCase(),
					type: el.getAttribute('type') || el.tagName.toLowerCase(),
					label,
					name: el.getAttribute('name') || '',
					value: el.value || '',
					required: Boolean(el.required),
					options,
				});
			}
			return out;
		})()`);
	}

	/** Queries structured rows (like `ardia repl`'s `p.query(sel, { fields })`). */
	async query(selector: string, opts: { fields?: Record<string, string>; limit?: number } = {}): Promise<unknown[]> {
		const limit = opts.limit ?? 50;
		const fields = opts.fields ? JSON.stringify(opts.fields) : "null";
		return this.eval<unknown[]>(`(() => {
			const els = [...document.querySelectorAll(${JSON.stringify(selector)})].slice(0, ${limit});
			const fields = ${fields};
			if (!fields) return els.map(e => (e.innerText || e.textContent || '').trim());
			return els.map(e => {
				const row = {};
				for (const [k, spec] of Object.entries(fields)) {
					const [sub, attr] = spec.split('@');
					const node = sub ? e.querySelector(sub) : e;
					row[k] = !node ? null : attr ? node.getAttribute(attr) : (node.innerText || node.textContent || '').trim();
				}
				return row;
			});
		})()`);
	}

	/** Clicks by `@eN` ref, CSS selector, or visible text label. */
	async click(target: string): Promise<{ clicked: string }> {
		const res = await this.eval<{ ok: boolean; desc?: string; err?: string }>(`(() => {
			const t = ${JSON.stringify(target)};
			let el = t.startsWith('@e') ? document.querySelector('[data-lsc-ref="' + t + '"]') : null;
			if (!el && !t.startsWith('@e')) {
				try { el = document.querySelector(t); } catch {}
			}
			if (!el) {
				const needle = t.toLowerCase();
				const cands = [...document.querySelectorAll('button, a, [role="button"], [role="link"], [role="tab"], input[type="submit"], input[type="button"], label')];
				el = cands.find(e => (e.innerText || e.getAttribute('aria-label') || e.value || '').trim().toLowerCase() === needle)
					|| cands.find(e => (e.innerText || e.getAttribute('aria-label') || e.value || '').trim().toLowerCase().includes(needle));
			}
			if (!el) return { ok: false, err: 'Element not found: ' + t };
			el.scrollIntoView({ block: 'center', inline: 'center' });
			el.click();
			return { ok: true, desc: (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 80) };
		})()`);
		if (!res.ok) throw new Error(res.err ?? `Could not click ${target}`);
		return { clicked: res.desc ?? target };
	}

	/** Fills an input/textarea by `@eN` ref, CSS selector, or label/placeholder (React/Vue/native compatible). */
	async fill(target: string, value: string): Promise<{ filled: string; value: string }> {
		const res = await this.eval<{ ok: boolean; desc?: string; value?: string; err?: string }>(`(() => {
			const t = ${JSON.stringify(target)};
			const val = ${JSON.stringify(value)};
			let el = t.startsWith('@e') ? document.querySelector('[data-lsc-ref="' + t + '"]') : null;
			if (!el && !t.startsWith('@e')) {
				try { el = document.querySelector(t); } catch {}
			}
			if (!el) {
				const needle = t.toLowerCase();
				for (const inp of document.querySelectorAll('input, textarea, [contenteditable="true"]')) {
					const lbl = inp.id ? document.querySelector('label[for="' + CSS.escape(inp.id) + '"]')?.innerText : inp.closest('label')?.innerText;
					const hay = [lbl, inp.getAttribute('aria-label'), inp.getAttribute('placeholder'), inp.name].filter(Boolean).join(' ').toLowerCase();
					if (hay.includes(needle)) { el = inp; break; }
				}
			}
			if (!el) return { ok: false, err: 'Field not found: ' + t };
			el.focus();
			if (el.isContentEditable) {
				el.textContent = val;
			} else {
				const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
				const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
				if (setter) setter.call(el, val);
				else el.value = val;
			}
			el.dispatchEvent(new Event('input', { bubbles: true }));
			el.dispatchEvent(new Event('change', { bubbles: true }));
			return { ok: true, desc: el.name || el.getAttribute('aria-label') || t, value: el.isContentEditable ? el.textContent : el.value };
		})()`);
		if (!res.ok) throw new Error(res.err ?? `Could not fill ${target}`);
		return { filled: res.desc ?? target, value: res.value ?? value };
	}

	async fillForm(fields: Record<string, string>): Promise<Record<string, string>> {
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(fields)) {
			const r = await this.fill(k, v);
			out[k] = r.value;
		}
		return out;
	}

	async select(target: string, optionText: string): Promise<{ selected: string }> {
		const res = await this.eval<{ ok: boolean; selected?: string; err?: string }>(`(() => {
			const t = ${JSON.stringify(target)};
			const want = ${JSON.stringify(optionText)}.toLowerCase();
			let el = t.startsWith('@e') ? document.querySelector('[data-lsc-ref="' + t + '"]') : null;
			if (!el) { try { el = document.querySelector(t); } catch {} }
			if (!el || el.tagName !== 'SELECT') return { ok: false, err: 'Select not found: ' + t };
			const opt = [...el.options].find(o => o.textContent.trim().toLowerCase() === want || o.value.toLowerCase() === want)
				|| [...el.options].find(o => o.textContent.trim().toLowerCase().includes(want));
			if (!opt) return { ok: false, err: 'Option not found: ' + ${JSON.stringify(optionText)} };
			el.value = opt.value;
			el.dispatchEvent(new Event('change', { bubbles: true }));
			return { ok: true, selected: opt.textContent.trim() };
		})()`);
		if (!res.ok) throw new Error(res.err ?? `Could not select ${optionText}`);
		return { selected: res.selected ?? optionText };
	}

	async press(key: string): Promise<void> {
		await this.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key });
		await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key });
	}

	async waitFor(selectorOrText: string, opts: { timeoutMs?: number; gone?: boolean } = {}): Promise<{ ok: boolean; elapsedMs: number }> {
		const started = Date.now();
		const deadline = started + (opts.timeoutMs ?? 5_000);
		const gone = opts.gone ?? false;
		let step = 30;
		while (Date.now() < deadline) {
			const present = await this.eval<boolean>(`(() => {
				const q = ${JSON.stringify(selectorOrText)};
				try { if (document.querySelector(q)) return true; } catch {}
				return (document.body?.innerText || '').toLowerCase().includes(q.toLowerCase());
			})()`).catch(() => false);
			if (gone ? !present : present) return { ok: true, elapsedMs: Date.now() - started };
			await new Promise((r) => setTimeout(r, step));
			step = Math.min(step * 2, 120);
		}
		throw new Error(`waitFor("${selectorOrText}") timed out after ${opts.timeoutMs ?? 5_000} ms`);
	}

	/** Captures PNG screenshot, optionally overlaying Local Studio cobalt Set-of-Marks badges cleanly. */
	async screenshot(opts: { annotate?: boolean; path?: string; fullPage?: boolean } = {}): Promise<{ base64: string; path?: string; marks?: number }> {
		let marks = 0;
		if (opts.annotate) {
			await this.snapshot({ interactive: true });
			marks = await this.eval<number>(`(() => {
				document.getElementById('__lsc_som_layer')?.remove();
				const layer = document.createElement('div');
				layer.id = '__lsc_som_layer';
				layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
				let count = 0;
				for (const el of document.querySelectorAll('[data-lsc-ref]')) {
					if (count >= 60) break;
					const r = el.getBoundingClientRect();
					if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
					const ref = el.getAttribute('data-lsc-ref').replace('@e', '');
					const box = document.createElement('div');
					box.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;border:1.5px solid rgba(52,107,241,0.85);box-sizing:border-box;border-radius:3px;';
					const badge = document.createElement('span');
					badge.textContent = ref;
					badge.style.cssText = 'position:absolute;left:-1px;top:-1px;background:#346BF1;color:#fff;font:700 11px/1 ui-monospace,monospace;padding:2px 4px;border-radius:3px;border:1px solid #fff;';
					box.appendChild(badge);
					layer.appendChild(box);
					count++;
				}
				document.documentElement.appendChild(layer);
				return count;
			})()`);
		}
		try {
			const res = await this.cdp.send<{ data: string }>("Page.captureScreenshot", {
				format: "png",
				captureBeyondViewport: Boolean(opts.fullPage),
			});
			if (opts.path) {
				mkdirSync(join(opts.path, ".."), { recursive: true });
				writeFileSync(opts.path, Buffer.from(res.data, "base64"));
			}
			return { base64: res.data, path: opts.path, marks: opts.annotate ? marks : undefined };
		} finally {
			if (opts.annotate) {
				await this.eval("document.getElementById('__lsc_som_layer')?.remove()").catch(() => {});
			}
		}
	}

	async close(): Promise<void> {
		this.cdp.close();
		if (this.owned) await this.closeFn();
	}
}

async function probeCdpEndpoint(baseUrl: string): Promise<string | undefined> {
	try {
		const res = await fetch(`${baseUrl}/json/version`, { signal: AbortSignal.timeout(600) });
		if (!res.ok) return undefined;
		const info = (await res.json()) as { webSocketDebuggerUrl?: string };
		return info.webSocketDebuggerUrl ? baseUrl : undefined;
	} catch {
		return undefined;
	}
}

export class ZeroExtBrowser {
	private endpoint?: string;
	private browserCdp?: CdpConnection;
	private spawned?: ChildProcess;
	private profileDir?: string;
	private openedPages: ZeroExtPage[] = [];

	private async ensureBrowserCdp(): Promise<CdpConnection> {
		if (this.browserCdp) return this.browserCdp;
		const ep = await this.ensureReady();
		const res = await fetch(`${ep}/json/version`);
		const ver = (await res.json()) as { webSocketDebuggerUrl?: string };
		if (!ver.webSocketDebuggerUrl) throw new Error("CDP /json/version missing webSocketDebuggerUrl");
		this.browserCdp = await CdpConnection.connect(ver.webSocketDebuggerUrl);
		return this.browserCdp;
	}

	/** Connects to an existing local CDP browser or quietly launches a headless background Chromium. */
	async ensureReady(): Promise<string> {
		if (this.endpoint) return this.endpoint;
		const envUrl = process.env.LSC_CDP_URL;
		if (envUrl) {
			const hit = await probeCdpEndpoint(envUrl.replace(/\/$/, ""));
			if (hit) {
				this.endpoint = hit;
				return hit;
			}
		}
		for (const port of [9222, 9223]) {
			const hit = await probeCdpEndpoint(`http://127.0.0.1:${port}`);
			if (hit) {
				this.endpoint = hit;
				return hit;
			}
		}
		const bins = findChromiumBinaries();
		if (!bins.length) {
			throw new Error("No Chromium browser binary found for zero-extension CDP browsing. Set LSC_BROWSER_BIN or use OS computer use (windows/openApp) to drive Safari/Firefox.");
		}
		const profile = mkdtempSync(join(tmpdir(), "lsc-browser-"));
		this.profileDir = profile;
		const child = spawn(
			bins[0].path,
			[
				"--headless=new",
				"--remote-debugging-port=0",
				"--remote-allow-origins=*",
				`--user-data-dir=${profile}`,
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-gpu",
				"--disable-extensions",
				"--disable-background-networking",
				"about:blank",
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		this.spawned = child;
		const wsUrl = await new Promise<string>((resolve, reject) => {
			let stderr = "";
			const timer = setTimeout(() => reject(new Error(`Headless browser (${bins[0].name}) did not report DevTools port in time: ${stderr.slice(-300)}`)), 10_000);
			const onChunk = (chunk: Buffer) => {
				stderr += chunk.toString();
				const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/.exec(stderr);
				if (m) {
					clearTimeout(timer);
					resolve(`http://127.0.0.1:${m[2]}`);
				}
			};
			child.stderr.on("data", onChunk);
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`Headless browser exited (${code}): ${stderr.slice(-300)}`));
			});
		});
		this.endpoint = wsUrl;
		return wsUrl;
	}

	async listTabs(): Promise<CdpTarget[]> {
		const ep = await this.ensureReady();
		const res = await fetch(`${ep}/json/list`);
		const targets = (await res.json()) as CdpTarget[];
		return targets.filter((t) => t.type === "page");
	}

	async openTab(url = "about:blank"): Promise<ZeroExtPage> {
		const targetUrl = url === "about:blank" ? "about:blank" : /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;
		const bcdp = await this.ensureBrowserCdp();
		const { targetId } = await bcdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await bcdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
		const page = new ZeroExtPage(targetId, bcdp.session(sessionId), true, async () => {
			await bcdp.send("Target.closeTarget", { targetId }).catch(() => {});
			this.openedPages = this.openedPages.filter((p) => p !== page);
		});
		await page.init();
		if (targetUrl !== "about:blank") await page.goto(targetUrl);
		this.openedPages.push(page);
		return page;
	}

	async connectTab(targetId?: string): Promise<ZeroExtPage> {
		if (targetId) {
			const cached = this.openedPages.find((p) => p.targetId === targetId);
			if (cached) return cached;
		} else if (this.openedPages.length) {
			return this.openedPages[this.openedPages.length - 1];
		}
		const bcdp = await this.ensureBrowserCdp();
		const tabs = await this.listTabs();
		const target = targetId ? tabs.find((t) => t.id === targetId) : tabs[0];
		if (!target) {
			if (!targetId) return this.openTab("about:blank");
			throw new Error(`No browser tab found with id '${targetId}'`);
		}
		const { sessionId } = await bcdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.id, flatten: true });
		const page = new ZeroExtPage(target.id, bcdp.session(sessionId), false, async () => {
			await bcdp.send("Target.closeTarget", { targetId: target.id }).catch(() => {});
			this.openedPages = this.openedPages.filter((p) => p !== page);
		});
		await page.init();
		this.openedPages.push(page);
		return page;
	}

	async closeTab(targetId?: string): Promise<boolean> {
		const ep = await this.ensureReady();
		if (!targetId) {
			const last = this.openedPages.pop();
			if (!last) return false;
			await last.close();
			return true;
		}
		const existing = this.openedPages.find((p) => p.targetId === targetId);
		if (existing) {
			await existing.close();
			return true;
		}
		const res = await fetch(`${ep}/json/close/${targetId}`).catch(() => undefined);
		return Boolean(res?.ok);
	}

	async openTabs(urls: string[]): Promise<ZeroExtPage[]> {
		return Promise.all(urls.map((u) => this.openTab(u)));
	}

	async withTab<T>(url: string, fn: (page: ZeroExtPage) => Promise<T>): Promise<T> {
		const page = await this.openTab(url);
		try {
			return await fn(page);
		} finally {
			await page.close();
		}
	}

	async withTabs<T>(urls: string[], fn: (pages: ZeroExtPage[]) => Promise<T>): Promise<T> {
		const pages = await this.openTabs(urls);
		try {
			return await fn(pages);
		} finally {
			await Promise.all(pages.map((p) => p.close()));
		}
	}

	async readUrls(urls: string[], opts: { selector?: string } = {}): Promise<{ url: string; title: string; text: string }[]> {
		return this.withTabs(urls, (pages) =>
			Promise.all(
				pages.map(async (p) => ({
					url: await p.url(),
					title: await p.title(),
					text: await p.read(opts),
				})),
			),
		);
	}

	async closeTabs(): Promise<void> {
		const pages = this.openedPages.splice(0);
		await Promise.all(pages.map((p) => p.close().catch(() => {})));
	}

	async shutdown(): Promise<void> {
		await this.closeTabs();
		if (this.browserCdp) {
			this.browserCdp.close();
			this.browserCdp = undefined;
		}
		if (this.spawned) {
			this.spawned.kill();
			this.spawned = undefined;
		}
		if (this.profileDir) {
			rmSync(this.profileDir, { recursive: true, force: true });
			this.profileDir = undefined;
		}
		this.endpoint = undefined;
	}
}
