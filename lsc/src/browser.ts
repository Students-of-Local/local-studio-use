import { searchPages } from "./search.ts";
// Each session owns one headless Chromium process and a fresh temporary profile.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import WebSocket from "ws";

export interface BrowserCandidate {
	name: string;
	path: string;
}

const MAC_ARDIA = "/Ardia.app/Contents/MacOS/Ardia";
const LINUX_ARDIA = "/usr/lib/ardia/ardia";

export function findChromiumBinaries(
	platform = process.platform,
	available = existsSync,
	envBin = process.env.LSU_BROWSER_BIN ?? process.env.LSC_BROWSER_BIN,
	localAppData = process.env.LOCALAPPDATA,
): BrowserCandidate[] {
	const found: BrowserCandidate[] = [];
	if (envBin && available(envBin)) {
		const envName = process.env.LSU_BROWSER_BIN && envBin === process.env.LSU_BROWSER_BIN ? "LSU_BROWSER_BIN" : "LSC_BROWSER_BIN";
		found.push({ name: envName, path: envBin });
	}

	const home = homedir();
	const candidates: BrowserCandidate[] =
		platform === "darwin"
			? [
					{ name: "Ardia", path: "/Applications" + MAC_ARDIA },
					{ name: "Ardia (User)", path: join(home, "Applications", MAC_ARDIA) },
					{ name: "Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
					{ name: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
					{ name: "Helium", path: "/Applications/Helium.app/Contents/MacOS/Helium" },
					{ name: "Brave", path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
					{ name: "Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
					{ name: "Chrome (User)", path: join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome") },
				]
			: platform === "win32"
				? [
						{ name: "Chrome", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
						{ name: "Chrome (x86)", path: "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe" },
						{ name: "Edge", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" },
						{ name: "Edge", path: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" },
						{ name: "Brave", path: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" },
					]
				: [
						// Use the engine directly. The ardia command may be a client for live tabs.
						{ name: "Ardia", path: LINUX_ARDIA },
						// Prefer the native package over a Chromium Snap launcher that may
						// remap the session's temporary directory or require a login session.
						{ name: "Chrome", path: "/usr/bin/google-chrome" },
						{ name: "Chrome Stable", path: "/usr/bin/google-chrome-stable" },
						{ name: "Chromium", path: "/usr/bin/chromium" },
						{ name: "Chromium (bin)", path: "/usr/bin/chromium-browser" },
						{ name: "Helium", path: "/usr/bin/helium-browser" },
						{ name: "Brave", path: "/usr/bin/brave" },
						{ name: "Brave Browser", path: "/usr/bin/brave-browser" },
						{ name: "Edge", path: "/usr/bin/microsoft-edge" },
					];

	if (platform === "win32" && localAppData && /^[a-z]:[\\/]/i.test(localAppData)) {
		candidates.push(
			{ name: "Chrome (User)", path: win32.join(localAppData, "Google", "Chrome", "Application", "chrome.exe") },
			{ name: "Edge (User)", path: win32.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") },
		);
	}
	for (const c of candidates) {
		if (available(c.path) && !found.some((x) => x.path === c.path)) found.push(c);
	}
	return found;
}

// Mac Ardia requires a nonzero port. Only connect if the child announces this port itself.
function loopbackPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const listener = createServer();
		listener.once("error", reject);
		listener.listen(0, "127.0.0.1", () => {
			const address = listener.address();
			listener.close(error => {
				if (error) reject(error);
				else if (address && typeof address !== "string") resolve(address.port);
				else reject(new Error("Could not allocate a loopback port"));
			});
		});
	});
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

}

class TransportLoss extends Error {}

type SessionGate = { readonly stopped: boolean; stop(): void };

class CdpConnection {
	private ws: WebSocket;
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
	private eventListeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
	private closed = false;

	private constructor(ws: WebSocket, private readonly gate?: SessionGate) {
		this.ws = ws;
		ws.on("message", (raw) => {
			let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message?: string } };
			try {
				msg = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (typeof msg.method === "string") {
				for (const fn of this.eventListeners) fn(msg.method, msg.params ?? {}, msg.sessionId);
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
			if (this.pending.size) this.gate?.stop();
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.reject(new TransportLoss("CDP connection closed"));
			}
			this.pending.clear();
		});
	}

	onDisconnect(fn: () => void): void {
		this.ws.once("close", fn);
	}

	onEvent(fn: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
		this.eventListeners.add(fn);
		return () => this.eventListeners.delete(fn);
	}

	static connect(wsUrl: string, gate?: SessionGate, timeoutMs = 8_000): Promise<CdpConnection> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(wsUrl);
			const timer = setTimeout(() => {
				ws.terminate();
				reject(new Error(`CDP connect timed out: ${wsUrl}`));
			}, timeoutMs);
			ws.once("open", () => {
				clearTimeout(timer);
				resolve(new CdpConnection(ws, gate));
			});
			ws.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000, sessionId?: string): Promise<T> {
		if (this.closed) {
			this.gate?.stop();
			return Promise.reject(new TransportLoss("CDP connection closed"));
		}
		// Another ordinary call may have lost its reply since this call was admitted.
		if (this.gate?.stopped && method !== "Browser.close") {
			return Promise.reject(new TransportLoss("Browser stopped. Restart this MCP session."));
		}
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				this.gate?.stop();
				reject(new TransportLoss(`CDP timeout on ${method}`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
			const payload: Record<string, unknown> = { id, method, params };
			if (sessionId) payload.sessionId = sessionId;
			try {
				this.ws.send(JSON.stringify(payload));
			} catch (err) {
				this.pending.delete(id);
				clearTimeout(timer);
				this.gate?.stop();
				reject(new TransportLoss("CDP send failed", {cause: err}));
			}
		});
	}

	session(sessionId: string): CdpClient {
		return {
			onEvent: fn => this.onEvent((method, params, sid) => { if (sid === sessionId) fn(method, params); }),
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

interface MainFrame { id: string; loaderId: string; unreachableUrl?: string }

interface CdpClient {
	onEvent(fn: (method: string, params: Record<string, unknown>) => void): () => void;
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

const DEEP_DOM_HELPERS = `
const editorSelector = '[contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]';
const fieldSelector = 'input, textarea, ' + editorSelector;
const interactiveSelector = fieldSelector + ', a[href], button, select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="combobox"]';
const queryAllDeep = (root, sel) => {
	const out = [];
	const visit = (node) => {
		if (!node || typeof node.querySelectorAll !== 'function') return;
		for (const el of node.querySelectorAll(sel)) out.push(el);
		for (const el of node.querySelectorAll('*')) {
			if (el.shadowRoot) visit(el.shadowRoot);
		}
	};
	visit(root);
	return out;
};
const refFor = (el, initial) => {
	const ids = globalThis.__lsuIds ??= new WeakMap();
	globalThis.__lsuNext ??= initial;
	const ref = ids.get(el) ?? '@e' + (++globalThis.__lsuNext);
	ids.set(el, ref);
	el.setAttribute('data-lsu-ref', ref);
	return ref;
};
const editorText = el => el.childElementCount ? el.innerText : el.textContent;
const labelText = (label, omit, referenced = false) => {
	if (!label || label.isContentEditable || label.closest(omit)) return '';
	if (!label.firstElementChild || (!label.querySelector(omit) && !label.querySelector('img[alt]'))) return label.innerText ?? label.textContent ?? '';
	const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
	let text = '';
	while (walker.nextNode()) {
		const node = walker.currentNode;
		const element = node.nodeType === 3 ? node.parentElement : node;
		if (!element.isContentEditable && !element.closest(omit) && (referenced || element.checkVisibility({checkVisibilityCSS:true}))) {
			if (node.nodeType === 3) text += node.data;
			else if (node.localName === 'img') text += ' ' + node.alt + ' ';
		}
	}
	return text;
};
const labelledBy = (el, omit = 'input, textarea, select, script, style') => {
	const ids = el.getAttribute('aria-labelledby')?.trim();
	if (!ids) return '';
	const root = el.getRootNode();
	const parts = [];
	for (const id of new Set(ids.split(/\\s+/))) parts.push(labelText(root.getElementById(id), omit, true));
	return parts.join(' ').replace(/\\s+/g, ' ').trim();
};
const findLabel = (el) => {
	const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
	const byFor = el.id && root && typeof root.querySelector === 'function'
		? root.querySelector('label[for="' + CSS.escape(el.id) + '"]')
		: null;
	return byFor || el.closest('label');
};
`;

interface FindResult {
	total: number;
	truncated: boolean;
	matches: { ref: string; role: string; name: string; context: string }[];
}

const CONTROL_HELPERS = `
${DEEP_DOM_HELPERS}
const controlRoles = 'button link textbox checkbox radio switch tab menuitem combobox option searchbox slider listbox menuitemcheckbox menuitemradio spinbutton treeitem'.split(' ');
const candidates = interactiveSelector + ',summary,' + controlRoles.map(r => '[role~="'+r+'" i]').join(',');
const parent = el => el.assignedSlot || el.parentElement || el.getRootNode().host;
const available = el => {
	if (el.matches(':disabled,[disabled]') || !el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return null;
	let {left,top,right,bottom} = el.getBoundingClientRect();
	for (let node = el; node; node = parent(node)) {
		if (node.matches('[hidden],[inert],[aria-hidden="true" i],[aria-disabled="true" i]')) return null;
		const style = getComputedStyle(node);
		const x = node !== el && /^(hidden|clip)$/.test(style.overflowX);
		const y = node !== el && /^(hidden|clip)$/.test(style.overflowY);
		if (!x && !y && style.clipPath === 'none' && style.clip === 'auto') continue;
		const box = node.getBoundingClientRect();
		if (x) {
			const l = box.left + node.clientLeft;
			left = Math.max(left,l); right = Math.min(right,l+node.clientWidth);
		}
		if (y) {
			const t = box.top + node.clientTop;
			top = Math.max(top,t); bottom = Math.min(bottom,t+node.clientHeight);
		}
		const inset = /^inset\\(([^)]+)\\)/.exec(style.clipPath);
		if (inset) {
			const [t,r=t,b=t,l=r] = inset[1].split(' round ')[0].split(' ');
			const offset = (v, size) => parseFloat(v) * (v.endsWith('%') ? size/100 : 1);
			top = Math.max(top,box.top+offset(t,box.height)); bottom = Math.min(bottom,box.bottom-offset(b,box.height));
			left = Math.max(left,box.left+offset(l,box.width)); right = Math.min(right,box.right-offset(r,box.width));
		}
		if (/^circle\\(0px/.test(style.clipPath) || /^rect\\(0px,? 0px,? 0px,? 0px\\)/.test(style.clip)) return null;
	}
	return right > left && bottom > top ? {left,top,right,bottom} : null;
};
const omit = 'input, textarea, select, script, style, output, [aria-hidden=true i], [contenteditable], [role~="textbox" i], [role~="searchbox" i], [role~="spinbutton" i], [role~="combobox" i]';
const clean = s => (s || '').replace(/(?:(?:\\b[a-z][a-z0-9+.-]{0,31}:)?\\/\\/|(?:mailto|tel|data|javascript|sms|blob|file|about):|www\\.)\\S+/gi,'').replace(/\\s+/g, ' ').trim();
const label = el => labelledBy(el, omit.replace('[aria-hidden=true i], ','')) || el.getAttribute('aria-label');
const roles = {a:'link',textarea:'textbox',select:'combobox',summary:'button'};
const inputs = {submit:'button',reset:'button',button:'button',image:'button',radio:'radio',checkbox:'checkbox',range:'slider',number:'spinbutton',search:'searchbox'};
const roleOf = el => (el.getAttribute('role')?.toLowerCase().trim().split(/\\s+/).find(r => controlRoles.includes(r)) || (el.localName === 'input' ? (el.list && /^(text|search|url|email|tel)$/.test(el.type) ? 'combobox' : inputs[el.type] || 'textbox') :
	el.localName === 'select' && (el.multiple || el.size > 1) ? 'listbox' :
	el.isContentEditable ? 'textbox' : roles[el.localName] || el.localName)).toLowerCase();
const nameOf = el => label(el) || Array.from(el.labels || [], item => labelText(item,omit)).join(' ').trim() ||
	(el.matches('input:is([type=submit],[type=button],[type=reset])') && el.value) ||
	labelText(el, omit) || el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
const contexts = new WeakMap();
const contextOf = el => {
	for (let group = parent(el); group; group = parent(group)) {
		if (!group.matches('section,fieldset,article,tr,[role=row],[role=group],[role=toolbar],[role=dialog]')) continue;
		let context = contexts.get(group);
		if (context === undefined) {
			context = label(group) || '';
			for (const selector of ['th,[role=rowheader]', 'legend,h1,h2,h3,h4,h5,h6,[role=heading],td']) {
				if (context) break;
				for (const item of group.querySelectorAll(':scope > :is('+selector+')')) {
					if (available(item) && (context = labelText(item,omit).trim())) break;
				}
			}
			contexts.set(group, context);
		}
		if (context) return context;
	}
	return '';
};
const identity = el => JSON.stringify([roleOf(el), nameOf(el), contextOf(el), el.getAttribute('href')]);
const identities = globalThis.__lsuControls ??= new WeakMap();
const controlRef = (el, initial) => {
	const key = identity(el);
	if (identities.has(el) && identities.get(el) !== key) globalThis.__lsuIds?.delete(el);
	identities.set(el, key);
	return refFor(el, initial);
};
`;

// Observe parsing only in a private world. A script can schedule work and remove
// itself before DOMContentLoaded, so a one-time script query alone is insufficient.
const NAV_WORLD = "lsu-navigation";
const TRACK_PARSER = `
if (window === top) {
	const observer = new MutationObserver(records => {
		if (records.some(record => record.removedNodes.length || record.attributeName === 'type' || /^on/i.test(record.attributeName))) {
			globalThis.parserChanged = true;
			observer.disconnect();
		}
	});
	observer.observe(document, { childList: true, attributes: true, subtree: true });
	addEventListener('DOMContentLoaded', function classify(event) {
		if (!event.isTrusted || document.readyState === 'loading') return;
		removeEventListener('DOMContentLoaded', classify, true);
		observer.disconnect();
		if (globalThis.parserChanged || document.querySelector('script:not([type="application/ld+json" i]), iframe, frame, object, embed, meta[http-equiv="refresh" i]')) return;
		// HTML and SVG both have inline events, including toggle and animation handlers.
		for (const el of document.getElementsByTagName('*')) {
			if (el.hasAttributes() && el.getAttributeNames().some(name => /^on/i.test(name))) return;
		}
		globalThis.staticDocument = true;
	}, true);
}
`;

function navigationRead(waitMs?: number): string {
	const settle = waitMs === undefined ? 400 : Math.max(0, Math.min(waitMs, 400)) || 0;
	return `new Promise((resolve, reject) => {
		const deadline = performance.now() + 15000;
		let timer;
		const finish = () => {
			clearTimeout(timer);
			removeEventListener('load', loaded);
			resolve({ url: location.href, title: document.title });
		};
		const loaded = () => {
			if (document.readyState === 'complete' && globalThis.staticDocument === true) finish();
		};
		const ready = () => {
			// Page code can forge or stop DOM events. Only the browser can advance readyState.
			if (document.readyState === 'loading') {
				if (performance.now() >= deadline) return reject(new Error('Navigation timed out'));
				return setTimeout(ready, 15);
			}
			if (!${settle}) return finish();
			timer = setTimeout(finish, ${settle});
			if (${waitMs === undefined}) {
				if (document.readyState === 'complete') loaded();
				else addEventListener('load', loaded);
			}
		};
		ready();
	})`;
}

// Runs in an isolated world. Share no JS state with the site or with other waits.
function waitExpression(target: string, gone: boolean, key: string, timeout: number): string {
	return `new Promise(resolve => {
		const q = ${JSON.stringify(target)}, lower = q.toLowerCase();
		const key = ${JSON.stringify(key)};
		const roots = new Set([document]);
		let tick, fallback, deadline, next = 0, selector = true;
		const shadow = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot').get;
		const methods = root => root === document ? Document.prototype : DocumentFragment.prototype;
		let added = false;
		const observer = new MutationObserver(records => {
			// A connected chain can generate one record per ancestor. Discover its
			// open roots once per scheduled check instead of rescanning each subtree.
			added ||= selector && records.some(record => record.addedNodes.length &&
				Array.prototype.some.call(record.addedNodes, node => node instanceof Element));
			if (!tick) tick = setTimeout(check, Math.max(0, next - performance.now()));
		});
		function reachable(root) {
			while (root instanceof ShadowRoot && root.mode === "open") root = root.host.getRootNode();
			return root === document;
		}
		function visit(el) {
			const root = shadow.call(el);
			if (root && !roots.has(root)) discover(root);
		}
		function finish(ok) {
			observer.disconnect();
			clearTimeout(tick);
			clearInterval(fallback);
			clearTimeout(deadline);
			delete globalThis[key];
			resolve(ok);
		}
		function discover(root) {
			roots.add(root);
			observer.observe(root, {subtree:true, childList:true, characterData:true, attributes:true});
			if (!selector) return;
			for (const el of methods(root).querySelectorAll.call(root, '*')) visit(el);
		}
		function present() {
			if (selector) {
				try {
					for (const root of roots) {
						if (!reachable(root)) roots.delete(root);
						else if (methods(root).querySelector.call(root, q)) return true;
					}
				} catch { selector = false; }
			}
			return (document.body?.innerText || '').toLowerCase().includes(lower);
		}
		function check(fresh = false) {
			clearTimeout(tick);
			tick = undefined;
			next = performance.now() + 32;
			if (added && !fresh) return refresh();
			if (present() === ${gone}) return;
			// A replacement may already hold a matching control in a new shadow root.
			if (${gone} && !fresh && selector) return refresh();
			finish(true);
		}
		// Neither attaching a shadow root to an existing host nor setting .checked
		// has to emit a mutation. Rebuild the root list periodically for these cases.
		function refresh() {
			added = false;
			observer.disconnect();
			roots.clear();
			discover(document);
			check(true);
		}
		if (!${gone} && present()) return resolve(true);
		globalThis[key] = () => finish(false);
		deadline = setTimeout(globalThis[key], ${timeout});
		fallback = setInterval(refresh, 200);
		refresh();
	})`;
}

/** Target-bound zero-extension browser tab with Ardia-style ergonomic helpers. */
export class ZeroExtPage {
	private lastSnapLines: string[] = [];
	private nextRef = 0;
	private navigation = 0;
	private unwatchWaitWorld?: () => void;
	private waitContext?: { id: number; uniqueId: string };
	private readonly actionWorld = "lsu-actions-" + randomBytes(12).toString("hex");
	private actionContext?: { id: number; uniqueId: string };

	constructor(
		public readonly targetId: string,
		private readonly cdp: CdpClient,

		private readonly closeFn: () => Promise<void>,
		private readonly batch?: { uniqueContextId: string; origin: string; check(): void },
	) {}

	async init(): Promise<void> {
		await Promise.all([
			this.cdp.send("Page.enable"), this.cdp.send("Runtime.enable"),
			this.cdp.send("Page.addScriptToEvaluateOnNewDocument", { worldName: NAV_WORLD, source: TRACK_PARSER }),
		]);
	}

	/** Give one batch a document-specific execution context. Never fall through to a new page. */
	async inDocument(address: URL, navigate: boolean, signal: AbortSignal, stop: () => void,
		run: (doc: ZeroExtPage) => Promise<void>): Promise<void> {
		let changed = false, locked = !navigate;
		const off = this.cdp.onEvent((event, params) => {
			if (event === "Page.windowOpen") {
				changed = true;
				stop();
			}
			if (event === "Runtime.executionContextCreated") {
				const ctx = params.context as { id: number; name: string; uniqueId: string };
				if (ctx.name === this.actionWorld) this.actionContext = ctx;
			}
			if (event === "Page.frameNavigated" && !(params.frame as {parentId?: string}).parentId && locked) changed = true;
			if (params.frameId !== this.targetId) return;
			if (event === "Page.frameStartedNavigating" && locked && params.navigationType !== "sameDocument" &&
				params.navigationType !== "historySameDocument") changed = true;
			if (event === "Network.requestWillBeSent" && params.type === "Document") {
				const url = (params.request as {url: string}).url;
				if (locked || !URL.canParse(url) || new URL(url).origin !== address.origin) changed = true;
			}
		});
		const check = () => {
			signal.throwIfAborted();
			if (changed) throw new Error("Document changed");
		};
		try {
			check();
			await this.cdp.send("Network.enable");
			check();
			if (navigate) await this.goto(address.href, undefined, check);
			locked = true;
			check();
			const { executionContextId } = await this.cdp.send<{ executionContextId: number }>(
				"Page.createIsolatedWorld", { frameId: this.targetId, worldName: this.actionWorld },
			);
			if (!this.actionContext?.uniqueId || executionContextId !== this.actionContext.id) throw new Error("Document changed");
			const uniqueContextId = this.actionContext.uniqueId;
			const bound = new ZeroExtPage(this.targetId, this.cdp, this.closeFn, {
				uniqueContextId, origin: address.origin, check,
			});
			await run(bound);
			check();
		} catch (error) {
			if (error instanceof TransportLoss) stop();
			throw error;
		} finally {
			try {
				await this.cdp.send("Network.disable");
			} catch (error) {
				if (error instanceof TransportLoss) { stop(); throw error; }
			} finally {
				off();
			}
			check();
		}
	}

	async eval<T = unknown>(expression: string, timeoutMs?: number): Promise<T> {
		const guard = this.batch;
		guard?.check();
		const res = await this.cdp.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
			uniqueContextId: guard?.uniqueContextId,
			expression: guard ? `(() => {
				if (location.origin !== ${JSON.stringify(guard.origin)}) throw Error("Document changed");
				return (${expression});
			})()` : expression,
			returnByValue: true,
			awaitPromise: true,
		}, timeoutMs);
		guard?.check();
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "page evaluation failed");
		}
		return res.result?.value as T;
	}

	private async mainFrame(timeoutMs?: number): Promise<MainFrame> {
		const { frameTree } = await this.cdp.send<{frameTree: {frame: MainFrame}}>("Page.getFrameTree", {}, timeoutMs);
		return frameTree.frame;
	}

	async goto(url: string, waitMs?: number, check?: () => void): Promise<{ url: string; title: string }> {
		const full = navigationUrl(url);
		const request = ++this.navigation;
		check?.();
		const previous = await this.mainFrame();
		if (request !== this.navigation) throw new Error("Navigation superseded");
		// A redirect can outpace the first frame-tree sample. Watch only this tab's main frame.
		const commits: string[] = [];
		let restored = false, childAttached = false;
		const stop = this.cdp.onEvent((method, params) => {
			// CDP also sees frames inside closed declarative shadow roots.
			if (method === "Page.frameAttached" && params.parentFrameId === previous.id) childAttached = true;
			if (method === "Page.frameStartedNavigating" && params.frameId === previous.id &&
				(params.navigationType === "historyDifferentDocument" || params.navigationType === "historySameDocument")) restored = true;
			if (method !== "Page.frameNavigated") return;
			const frame = params.frame as MainFrame;
			if (frame.id !== previous.id) return;
			if (params.type === "BackForwardCacheRestore" || frame.loaderId === previous.loaderId) restored = true;
			commits.push(frame.loaderId);
		});
		try {
			check?.();
			const nav = await this.cdp.send<{ errorText?: string; loaderId?: string; frameId: string; isDownload?: boolean }>("Page.navigate", { url: full });
			if (nav.errorText || nav.isDownload) throw new Error("Navigation failed: " + (nav.errorText || "download"));
			const deadline = Date.now() + 15_000;
			const remaining = () => {
				check?.();
				if (restored) throw new Error("Navigation returned to an earlier document");
				if (request !== this.navigation) throw new Error("Navigation superseded");
				const ms = deadline - Date.now();
				if (ms <= 0) throw new Error("Navigation timed out");
				return ms;
			};
			let observed = false;
			for (;;) {
				const frame = await this.mainFrame(remaining());
				if (nav.loaderId && observed && frame.loaderId === previous.loaderId) {
					throw new Error("Navigation returned to an earlier document");
				}
				const redirected = nav.loaderId && frame.loaderId === commits.at(-1) && (observed || commits.includes(nav.loaderId));
				if (frame.id !== nav.frameId || (nav.loaderId && frame.loaderId !== nav.loaderId && !redirected)) {
					await new Promise(resolve => setTimeout(resolve, Math.min(15, remaining())));
					continue;
				}
				// A client redirect can commit Chromium's error page after Page.navigate succeeded.
				if (frame.unreachableUrl) throw new Error("Navigation failed: unreachable destination");
				observed = true;
				const generation = commits.length;
				const fastPath = waitMs === undefined && !childAttached;
				try {
					const { executionContextId } = await this.cdp.send<{ executionContextId: number }>(
						"Page.createIsolatedWorld", { frameId: nav.frameId, worldName: NAV_WORLD }, remaining(),
					);
					// One document-bound evaluation waits for readiness and reads both fields.
					const read = await this.cdp.send<{ result?: { value?: { url: string; title: string } }; exceptionDetails?: unknown }>(
						"Runtime.evaluate",
						{ contextId: executionContextId, expression: navigationRead(fastPath ? undefined : waitMs ?? 400), returnByValue: true, awaitPromise: true },
						remaining(),
					);
					remaining();
					if (commits.length !== generation || (fastPath && childAttached)) continue;
					if (read.exceptionDetails || !read.result?.value) throw new Error("Navigation lost its document");
					return read.result.value;
				} catch (error) {
					// A client-side redirect replaced an already committed document. A newer
					// goto on this tab still supersedes us via remaining() on the next pass.
					if (!(error instanceof Error && /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/.test(error.message))) throw error;
				}
			}
		} finally {
			stop();
		}
	}

	async url(): Promise<string> {
		return this.eval<string>("location.href");
	}

	async title(): Promise<string> {
		return this.eval<string>("document.title");
	}

	search(query: string, opts: {limit?:number} = {}) {
		return searchPages([this.targetId], async () => this, query, opts.limit);
	}

	/** Readable page text folding nav/footer chrome cleanly. */
	async read(opts: { selector?: string; maxChars?: number } = {}): Promise<string> {
		const sel = opts.selector !== undefined ? JSON.stringify(opts.selector) : "null";
		const max = opts.maxChars ?? 30_000;
		const text = await this.eval<string>(`(() => {
			const clean = (el) => (el.innerText ?? '').replace(/\\n{3,}/g, '\\n\\n').trim();
			const visible = (el) => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
			if (${sel} !== null) {
				const root = document.querySelector(${sel});
				if (!root) throw new Error("No matching page content");
				if (!visible(root)) return "";
				return clean(root).slice(0, ${max});
			}
			for (const candidate of document.querySelectorAll('main, article, [role="main"]')) {
				if (!visible(candidate)) continue;
				const txt = clean(candidate);
				if (txt) return txt.slice(0, ${max});
			}
			const root = document.body;
			if (!root) throw new Error("No matching page content");
			if (!visible(root)) return "";
			return clean(root).slice(0, ${max});
		})()`);
		return text;
	}

	/** Interactive DOM snapshot assigning stable `@eN` refs and computing automatic diffs. */
	async snapshot(opts: { interactive?: boolean; max?: number } = {}): Promise<SnapshotResult> {
		const interactiveOnly = opts.interactive ?? true;
		const max = opts.max ?? 200;
		const res = await this.eval<{ url: string; title: string; refs: { ref: string; role: string; name: string; value?: string }[] }>(`(() => {
			${CONTROL_HELPERS}
			const sel = ${interactiveOnly}
				? interactiveSelector
				: fieldSelector + ', h1, h2, h3, a[href], button, select, label, [role]';
			const els = queryAllDeep(document, sel);
			const refs = [];
			for (const old of queryAllDeep(document, '[data-lsu-ref]')) old.removeAttribute('data-lsu-ref');
			for (const el of els) {
				if (refs.length >= ${max}) break;
				const r = el.getBoundingClientRect();
				if (r.width < 2 || r.height < 2) continue;
				const style = getComputedStyle(el);
				if (style.visibility === 'hidden' || style.display === 'none') continue;
				const ref = controlRef(el, ${this.nextRef});
				const role = el.getAttribute('role') || el.tagName.toLowerCase();
				const labelEl = findLabel(el);
				const name = (labelledBy(el) || el.getAttribute('aria-label') || labelEl?.innerText || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
				const val = (el.type !== 'password' && 'value' in el && typeof el.value === 'string' && el.value) ? el.value.slice(0, 120) : undefined;
				refs.push({ ref, role, name, value: val });
			}
			return { url: location.href, title: document.title, refs };
		})()`);

		for (const item of res.refs) this.nextRef = Math.max(this.nextRef, Number(item.ref.slice(2)));
		const lines = res.refs.map((r) => `[${r.ref}] ${r.role} "${r.name}"${r.value ? ` =${JSON.stringify(r.value)}` : ""}`);
		const prev = new Set(this.lastSnapLines);
		const curr = new Set(lines);
		const added = lines.filter((l) => !prev.has(l)).map((l) => `+ ${l}`);
		const removed = this.lastSnapLines.filter((l) => !curr.has(l)).map((l) => `- ${l}`);
		const diff = this.lastSnapLines.length ? [...added, ...removed].join("\n") || "(no changes)" : lines.join("\n");
		this.lastSnapLines = lines;
		return { url: res.url, title: res.title, text: lines.join("\n"), diff, refs: res.refs };
	}

	/** Rank in the page before limiting the reply. Do not disturb the snapshot diff baseline. */
	async find(query: string, opts: { role?: string; limit?: number } = {}): Promise<FindResult> {
		const { role, limit = 10 } = opts;
		if (typeof query !== "string" || !query.trim() || query.length > 200) throw new Error("Use 1 to 200 characters for query");
		if (role !== undefined && (typeof role !== "string" || !/^[a-z][a-z0-9-]{0,39}$/i.test(role))) throw new Error("Use one role such as button");
		if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Use a limit from 1 to 50");
		const result = await this.eval<FindResult>(`(() => {
			${CONTROL_HELPERS}
			const query = ${JSON.stringify(query.trim().toLowerCase())};
			const filter = ${JSON.stringify(role?.toLowerCase() ?? "")};
			const words = [...new Set(query.split(/\\s+/))];
			const ranked = [];
			for (const el of queryAllDeep(document, candidates)) {
				const role = roleOf(el);
				if (!/^[a-z][a-z0-9-]{0,39}$/.test(role) || (filter && role !== filter) || !available(el)) continue;
				const name = clean(nameOf(el)), context = clean(contextOf(el));
				const lower = name.toLowerCase(), near = context.toLowerCase();
				const tokens = lower.split(/[^\\p{L}\\p{N}]+/u);
				let score = lower === query ? 200 : lower.includes(query) ? 80 : 0;
				for (const word of words) {
					if (tokens.includes(word)) score += 30;
					else if (lower.includes(word)) score += 10;
					if (near === word) score += 24;
					else if (near.split(/[^\\p{L}\\p{N}]+/u).includes(word)) score += 16;
					else if (near.includes(word)) score += 6;
				}
				if (!score && query !== role) continue;
				if (words.includes(role)) score += 12;
				const r = el.getBoundingClientRect();
				if (r.width < 1 || r.height < 1) continue;
				const visible = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
				ranked.push({el, score, visible, role, name, context});
			}
			ranked.sort((a,b) => b.score - a.score || b.visible - a.visible);
			const matches = ranked.slice(0, ${limit}).map(({el, role, name, context}) => {
				const shorten = s => s.length <= 160 ? s : s.slice(0, 79) + '…' + s.slice(-80);
				return {ref: controlRef(el, ${this.nextRef}), role, name:shorten(name), context:shorten(context)};
			});
			return {total: ranked.length, truncated: ranked.length > matches.length, matches};
		})()`);
		for (const item of result.matches) this.nextRef = Math.max(this.nextRef, Number(item.ref.slice(2)));
		return result;
	}

	/** A browser pointer move, not a synthetic DOM event. Recheck the same ref after page handlers run. */
	async hover(ref: string, signal?: AbortSignal): Promise<void> {
		if (typeof ref !== "string" || !/^@e[1-9]\d{0,15}$/.test(ref)) throw new Error("Use a control ref from find or snapshot");
		const resolve = `
			${CONTROL_HELPERS}
			const ref = ${JSON.stringify(ref)};
			const hits = queryAllDeep(document, '[data-lsu-ref="'+ref+'"]').filter(el => globalThis.__lsuIds?.get(el) === ref);
			const target = hits.length === 1 && hits[0];
			const el = target && target.matches(candidates) && (!identities.has(target) ||
				identities.get(target) === identity(target)) && target;
			const over = (x,y) => {
				for (let node = el; node; node = node.getRootNode().host) {
					if (!node.contains(node.getRootNode().elementFromPoint(x,y))) return false;
				}
				return true;
			};
		`;
		signal?.throwIfAborted();
		const point = await this.eval<{x:number; y:number} | null>(`(() => {
			${resolve}
			if (!el || !available(el)) return null;
			el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
			const rect = available(el);
			if (!rect) return null;
			const x = (Math.max(0,rect.left) + Math.min(innerWidth,rect.right)) / 2;
			const y = (Math.max(0,rect.top) + Math.min(innerHeight,rect.bottom)) / 2;
			return over(x,y) ? {x,y} : null;
		})()`);
		if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error("Stale, unavailable or covered control. Find it again.");
		signal?.throwIfAborted();
		// Hidden tabs can defer a move until Chromium's five-second input timeout.
		// Request a single frame after dispatch, discard the pixel and await the actual
		// input acknowledgement. Focus emulation would send visibility events to the site.
		// Visible tabs usually acknowledge within a frame. A redundant frame request
		// after scrolling can itself stall for seconds, so only nudge a pending move.
		const move = this.cdp.send("Input.dispatchMouseEvent", {type: "mouseMoved", x: point.x, y: point.y});
		const nudge = setTimeout(() => {
			void this.cdp.send("Page.captureScreenshot", {clip: {x:0, y:0, width:1, height:1, scale:1}}).catch(() => {});
		}, 48);
		try { await move; } finally { clearTimeout(nudge); }
		signal?.throwIfAborted();
		// A bare :hover only matches links in quirks mode.
		if (!await this.eval(`(() => {
			${resolve}
			return !!el && available(el) && el.matches('[data-lsu-ref]:hover') && over(${point.x},${point.y});
		})()`)) {
			throw new Error("Hover unconfirmed. Inspect this tab before trying again.");
		}
	}

	/** Extracts every visible form field with its `@eN` ref, label, current value, and `<select>` options. */
	async form(): Promise<FormField[]> {
		const fields = await this.eval<FormField[]>(`(() => {
			${DEEP_DOM_HELPERS}
			const out = [];
			for (const el of queryAllDeep(document, fieldSelector + ', select')) {
				const r = el.getBoundingClientRect();
				if (r.width < 2 || r.height < 2) continue;
				if (getComputedStyle(el).visibility !== 'visible') continue;
				const editor = el.matches(editorSelector) && !el.matches('input, textarea, select');
				const ref = refFor(el, ${this.nextRef});
				const labelEl = findLabel(el);
				const label = (labelledBy(el) || el.getAttribute('aria-label') || labelEl?.innerText || el.getAttribute('placeholder') || el.name || '').replace(/\\s+/g, ' ').trim();
				const options = el.tagName === 'SELECT' ? [...el.options].map(o => o.textContent.trim()) : undefined;
				out.push({
					ref,
					tag: el.tagName.toLowerCase(),
					type: editor ? 'contenteditable' : el.getAttribute('type') || el.tagName.toLowerCase(),
					label,
					name: el.getAttribute('name') || '',
					value: el.type === 'password' ? '' : editor ? editorText(el) : el.value || '',
					required: Boolean(el.required),
					options,
				});
			}
			return out;
		})()`);
		for (const field of fields) this.nextRef = Math.max(this.nextRef, Number(field.ref.slice(2)));
		return fields;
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
			${DEEP_DOM_HELPERS}
			const t = ${JSON.stringify(target)};
			if (!t.trim()) return { ok:false, err:'A target is required' };
			const hits = t.startsWith('@e') ? queryAllDeep(document, '[data-lsu-ref]').filter(e=>e.getAttribute('data-lsu-ref') === t && globalThis.__lsuIds?.get(e) === t) : [];
			let el = hits.length === 1 ? hits[0] : null;
			if (t.startsWith('@e') && !el) return { ok:false, err:'Stale reference. Take a fresh snapshot.' };
			if (!el && !t.startsWith('@e')) {
				try {
					const matches = queryAllDeep(document, t);
					if (matches.length > 1) return {ok:false, err:'Ambiguous selector'};
					el = matches[0];
				} catch {}
			}
			const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
			const control = e => (e.tagName === 'LABEL' && e.control) || e;
			if (!el) {
				const needle = t.toLowerCase();
				const cands = queryAllDeep(document, interactiveSelector + ', a, label');
				const matching = cands.filter(e => {
					const aria = e.getAttribute('aria-label');
					const value = e.matches('input[type="submit"], input[type="button"], input[type="reset"], button') ? e.value : '';
					const text = e.matches('input, textarea, select') ? '' : e.innerText;
					return [labelledBy(e), aria, text || aria || value]
						.some(name => typeof name === 'string' && name.trim().toLowerCase() === needle);
				});
				const controls = new Set(matching.map(control));
				if (controls.size > 1) return {ok:false, err:'Ambiguous label'};
				el = matching.find(e => e === control(e) && visible(e)) || matching.find(visible) || matching[0];
			}
			if (!el) return { ok: false, err: 'Element not found: ' + t };
			const disabled = ':disabled, [aria-disabled=true]';
			if (!visible(el) || el.matches(disabled) || control(el).matches(disabled)) return {ok:false,err:'Control is unavailable'};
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
			${DEEP_DOM_HELPERS}
			const t = ${JSON.stringify(target)};
			const val = ${JSON.stringify(value)};
			if (!t.trim()) return { ok:false, err:'A target is required' };
			const hits = t.startsWith('@e') ? queryAllDeep(document, '[data-lsu-ref]').filter(e=>e.getAttribute('data-lsu-ref') === t && globalThis.__lsuIds?.get(e) === t) : [];
			let el = hits.length === 1 ? hits[0] : null;
			if (t.startsWith('@e') && !el) return { ok:false, err:'Stale reference. Take a fresh snapshot.' };
			if (!el && !t.startsWith('@e')) {
				try {
					const matches = queryAllDeep(document, t);
					const tagCollision = /^[a-z][a-z0-9-]*$/i.test(t.trim()) && matches.every(node => !node.matches(fieldSelector));
					if (matches.length && !tagCollision) {
						if (matches.length > 1) return {ok:false, err:'Ambiguous selector'};
						if (!matches[0].matches(fieldSelector)) return {ok:false, err:'Field is unavailable'};
						el = matches[0];
					}
				} catch {}
			}
			if (!el) {
				const normalize = value => value.replace(/\\s+/g, ' ').trim().toLowerCase();
				const needle = normalize(t);
				for (const inp of queryAllDeep(document, fieldSelector)) {
					const lbl = findLabel(inp)?.innerText;
					const hay = [labelledBy(inp), lbl, inp.getAttribute('aria-label'), inp.getAttribute('placeholder'), inp.name].filter(Boolean).map(normalize);
					if (hay.includes(needle)) { if(el) return {ok:false, err:'Ambiguous field'}; el = inp; }
				}
			}
			if (!el) return { ok: false, err: 'Field not found: ' + t };
			const editor = !el.matches('input, textarea');
			const unavailable = () => {
				if (!el.isConnected || el.ownerDocument !== document || !el.matches(fieldSelector) ||
					el.readOnly || el.matches(':disabled') || !el.getClientRects().length ||
					getComputedStyle(el).visibility !== 'visible') return true;
				for (let node = el; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
					if (node.matches('[inert], [aria-disabled="true" i], [aria-readonly="true" i]')) return true;
				}
				// Replacing a whole editor must not remove protected islands or nested controls.
				return editor && (!el.isContentEditable || queryAllDeep(el, '[contenteditable], [inert], [aria-readonly="true" i], [aria-disabled="true" i], input, textarea, select, button').length);
			};
			if (unavailable()) return {ok:false,err:'Field is unavailable'};
			el.focus();
			if (unavailable() || el.getRootNode().activeElement !== el) return {ok:false,err:'Field is unavailable after focus'};
			const edit = { bubbles:true, composed:true, inputType:'insertReplacementText', data:val };
			if (editor) {
				if (!el.dispatchEvent(new InputEvent('beforeinput', {...edit, cancelable:true}))) return {ok:false,err:'Edit canceled by the page'};
				if (unavailable() || el.getRootNode().activeElement !== el) return {ok:false,err:'Field is unavailable after beforeinput'};
				if (el.contentEditable === 'plaintext-only') el.textContent = val;
				else el.innerText = val;
			} else {
				const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
				const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
				if (setter) setter.call(el, val);
				else el.value = val;
			}
			el.dispatchEvent(editor ? new InputEvent('input', edit) : new Event('input', { bubbles:true, composed:true }));
			if (!el.isConnected || el.ownerDocument !== document) return {ok:false,err:'Field replaced after input. Check the current value.'};
			el.dispatchEvent(new Event('change', { bubbles: true }));
			if (!el.isConnected || el.ownerDocument !== document) return {ok:false,err:'Field replaced after change. Check the current value.'};
			return { ok: true, desc: el.name || el.getAttribute('aria-label') || t, value: el.type === 'password' ? '' : editor ? editorText(el) : el.value };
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
			${DEEP_DOM_HELPERS}
			const t = ${JSON.stringify(target)};
			const want = ${JSON.stringify(optionText)}.toLowerCase();
			if (!t.trim()) return { ok:false, err:'A target is required' };
			const hits = t.startsWith('@e') ? queryAllDeep(document, '[data-lsu-ref]').filter(e=>e.getAttribute('data-lsu-ref') === t && globalThis.__lsuIds?.get(e) === t) : [];
			let el = hits.length === 1 ? hits[0] : null;
			if (t.startsWith('@e') && !el) return { ok:false, err:'Stale reference. Take a fresh snapshot.' };
			if (!el) {
				try {
					const matches = queryAllDeep(document, t).filter(e => e.tagName === 'SELECT');
					if (matches.length > 1) return {ok:false, err:'Ambiguous selector'};
					el = matches[0];
				} catch {}
			}
			if (!el) {
				const needle = t.toLowerCase();
				for (const sel of queryAllDeep(document, 'select')) {
					const lbl = findLabel(sel)?.innerText;
					const hay = [labelledBy(sel), lbl, sel.getAttribute('aria-label'), sel.name].filter(Boolean).map(v=>v.trim().toLowerCase());
					if (hay.includes(needle)) { if(el) return {ok:false, err:'Ambiguous select'}; el = sel; }
				}
			}
			if (!el || el.tagName !== 'SELECT') return { ok: false, err: 'Select not found: ' + t };
			const options = [...el.options].filter(o => o.textContent.trim().toLowerCase() === want || o.value.toLowerCase() === want);
			const opt = options[0];
			if (options.length !== 1 || el.disabled || opt.disabled) return { ok: false, err: 'Expected one available option' };
			el.selectedIndex = opt.index;
			el.dispatchEvent(new Event('change', { bubbles: true }));
			if (el.options[el.selectedIndex] !== opt) return {ok:false, err:'Selection changed'};
			return { ok: true, selected: opt.textContent.trim() };
		})()`);
		if (!res.ok) throw new Error(res.err ?? `Could not select ${optionText}`);
		return { selected: res.selected ?? optionText };
	}

	async press(key: string): Promise<void> {
		await this.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key });
		await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key });
	}

	async waitFor(selectorOrText: string, opts: { timeoutMs?: number; gone?: boolean; signal?: AbortSignal } = {}): Promise<{ ok: boolean; elapsedMs: number }> {
		const started = performance.now();
		const { timeoutMs = 5000, signal } = opts;
		if (typeof selectorOrText !== "string") throw new Error("Expected a selector or text");
		const timeout = new Error(`waitFor("${selectorOrText}") timed out after ${timeoutMs} ms`);
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw timeout;
		signal?.throwIfAborted();
		const key = "lsuWait" + randomBytes(12).toString("hex");
		const worldName = this.actionWorld + "-wait";
		let uniqueContextId: string | undefined;
		let stop!: (error: Error) => void;
		const interrupted = new Promise<never>((_, reject) => { stop = reject; });
		const abort = () => stop(new Error("Wait cancelled"));
		const timer = setTimeout(() => stop(timeout), timeoutMs);
		signal?.addEventListener("abort", abort, {once:true});
		const changed = new Error("Document changed during wait");
		// Chromium can recreate this world during navigation before the next wait starts.
		this.unwatchWaitWorld ??= this.cdp.onEvent((method, params) => {
			if (method !== "Runtime.executionContextCreated") return;
			const ctx = params.context as {id:number; name:string; uniqueId:string; auxData?:{frameId?:string}};
			if (ctx.name === worldName && ctx.auxData?.frameId === this.targetId) this.waitContext = ctx;
		});
		const off = this.cdp.onEvent((method, params) => {
			if (method === "Page.frameNavigated" && !(params.frame as {parentId?:string}).parentId) stop(changed);
		});
		const world = this.cdp.send<{executionContextId:number}>("Page.createIsolatedWorld", {frameId:this.targetId, worldName});
		try {
			const {executionContextId} = await Promise.race([interrupted, world]);
			if (!this.waitContext?.uniqueId || executionContextId !== this.waitContext.id) throw changed;
			const left = Math.ceil(timeoutMs - (performance.now() - started));
			if (left <= 0) throw timeout;
			uniqueContextId = this.waitContext.uniqueId;
			const result = await Promise.race([interrupted, this.cdp.send<{result?:{value?:boolean}; exceptionDetails?:unknown}>("Runtime.evaluate", {
				uniqueContextId, expression: waitExpression(selectorOrText, Boolean(opts.gone), key, left),
				awaitPromise: true, returnByValue: true,
			}, Math.min(2147483647, left + 5000))]);
			const elapsed = performance.now() - started;
			signal?.throwIfAborted();
			if (result.exceptionDetails || typeof result.result?.value !== "boolean") throw new Error("Wait evaluation failed. Check the document.");
			if (!result.result.value || elapsed > timeoutMs) throw timeout;
			uniqueContextId = undefined;
			return {ok:true, elapsedMs:Math.round(elapsed)};
		} finally {
			off();
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (uniqueContextId) void this.cdp.send("Runtime.evaluate", {
				uniqueContextId, expression: `globalThis[${JSON.stringify(key)}]?.()`,
			}).catch(() => {});
		}
	}

	/** Captures PNG screenshot, optionally overlaying Local Studio cobalt Set-of-Marks badges cleanly. */
	async screenshot(opts: { annotate?: boolean; path?: string; fullPage?: boolean } = {}): Promise<{ base64: string; path?: string; marks?: number }> {
		let marks = 0;
		const fullPage = Boolean(opts.fullPage);
		if (opts.annotate) {
			await this.snapshot({ interactive: true });
			marks = await this.eval<number>(`(() => {
				${DEEP_DOM_HELPERS}
				document.getElementById('__lsu_som_layer')?.remove();
				const full = ${fullPage};
				const layer = document.createElement('div');
				layer.id = '__lsu_som_layer';
				layer.style.cssText = full
					? 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;'
					: 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
				let count = 0;
				for (const el of queryAllDeep(document, '[data-lsu-ref]')) {
					if (count >= 60) break;
					const r = el.getBoundingClientRect();
					if (r.width < 4 || r.height < 4) continue;
					if (!full && (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth)) continue;
					const ref = el.getAttribute('data-lsu-ref').replace('@e', '');
					const left = full ? r.left + window.scrollX : r.left;
					const top = full ? r.top + window.scrollY : r.top;
					const box = document.createElement('div');
					box.style.cssText = 'position:' + (full ? 'absolute' : 'fixed') + ';left:' + left + 'px;top:' + top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;border:1.5px solid rgba(52,107,241,0.85);box-sizing:border-box;border-radius:3px;';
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
				captureBeyondViewport: fullPage,
			});
			if (opts.path) {
				mkdirSync(join(opts.path, ".."), { recursive: true });
				writeFileSync(opts.path, Buffer.from(res.data, "base64"));
			}
			return { base64: res.data, path: opts.path, marks: opts.annotate ? marks : undefined };
		} finally {
			if (opts.annotate) {
				await this.eval("document.getElementById('__lsu_som_layer')?.remove()").catch(() => {});
			}
		}
	}

	async close(): Promise<void> {
		await this.closeFn();
		this.unwatchWaitWorld?.();
		this.cdp.close();
	}
}

function navigationUrl(input: string): string {
	if (input === "about:blank") return input;
	const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(input) ? input : "https://" + input);
	if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
		throw new Error("Use an HTTP(S) address without embedded credentials");
	}
	return url.href;
}

export class ZeroExtBrowser {
	constructor(private readonly gate?: SessionGate) {}

	private starting?: Promise<CdpConnection>;
	private connected?: CdpConnection;
	private cleaning?: Promise<void>;
	private spawned?: ChildProcess;
	private profileDir?: string;
	private openedPages = new Map<string, ZeroExtPage>();
	private sessionToTarget = new Map<string, string>();
	private order = 0;
	private sequence = new Map<string, number>();
	private pendingCleanup = new Set<() => Promise<void>>();
	private ordered() {
		return [...this.openedPages.values()].sort((a,b) => this.sequence.get(a.targetId)! - this.sequence.get(b.targetId)!);
	}
	private closed = false;

	private async launch(): Promise<CdpConnection> {
		const bin = findChromiumBinaries()[0];
		if (!bin) throw new Error("No Chromium browser found. Set LSU_BROWSER_BIN or use the native helper.");
		// An executable alias can point into Ardia.app, or Ardia.app can itself
		// point to a versioned bundle. Keep the recognized path on the child.
		const executable = [realpathSync(bin.path), bin.path].find(path =>
			path.endsWith(MAC_ARDIA) || path === LINUX_ARDIA
		) ?? bin.path;
		const macArdia = executable.endsWith(MAC_ARDIA);
		const port = macArdia ? await loopbackPort() : 0;
		if (this.closed) throw new Error("Browser session closed");
		const profile = mkdtempSync(join(tmpdir(), "lsu-browser-"));
		this.profileDir = profile;
		const sessionArgs = macArdia ? [
			"--background", "--safe-mode", "--no-ipc", "--no-onboarding", "--data-dir", profile,
			"--remote-debugging-port", String(port),
			// Hidden tabs still need compositor frames for Page.captureScreenshot.
			"--disable-background-timer-throttling", "--disable-renderer-backgrounding",
			"--disable-backgrounding-occluded-windows", "--run-all-compositor-stages-before-draw",
			"--disable-features=CalculateNativeWinOcclusion,MacWebContentsOcclusion",
		] : ["--remote-debugging-port=0", "--user-data-dir=" + profile, "--disable-background-timer-throttling"];
		const child = spawn(executable, [
			...sessionArgs, "--headless=new", "--window-size=1280,800",
			"--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions",
			"--disable-background-networking", "about:blank",
		], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
		this.spawned = child;
		const address = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Headless browser startup timed out: " + bin.name)), 20000);
			let stderr = "";
			const onChunk = (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-8192);
				const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+)\s/i.exec(stderr);
				if (!m) return;
				clearTimeout(timer);
				child.stderr.off("data", onChunk);
				child.stderr.resume();
				if (port && !m[1].startsWith(`ws://127.0.0.1:${port}/`)) reject(new Error("Unexpected browser endpoint"));
				else resolve(m[1]);
			};
			child.stderr.on("data", onChunk);
			child.once("error", err => {clearTimeout(timer); reject(err);});
			child.once("exit", code => {clearTimeout(timer); reject(new Error("Headless browser exited: " + code));});
		});
		if (this.closed) throw new Error("Browser session closed");
		this.connected = await CdpConnection.connect(address, this.gate);
		if (this.closed || child.exitCode !== null || child.signalCode !== null) {
			this.connected.close();
			throw new Error("Browser exited during startup");
		}
		const connection = this.connected;
		connection.onEvent((method, params, sessionId) => {
			if (method !== "Target.detachedFromTarget" && method !== "Target.targetCrashed") return;
			const sid = typeof params.sessionId === "string" ? params.sessionId : sessionId;
			const tid = typeof params.targetId === "string" ? params.targetId : sid ? this.sessionToTarget.get(sid) : undefined;
			if (sid) this.sessionToTarget.delete(sid);
			if (tid) {
				this.openedPages.delete(tid);
				this.sequence.delete(tid);
			}
		});
		connection.onDisconnect(() => {
			if (connection === this.connected) void this.reset().catch(() => {});
		});
		return this.connected;
	}

	async listTabs(): Promise<CdpTarget[]> {
		return Promise.all(this.ordered().map(async page => ({
			id: page.targetId, type: "page", title: await page.title(), url: await page.url(),
		})));
	}

	async openTab(url = "about:blank", temporary = false, signal?: AbortSignal): Promise<ZeroExtPage> {
		const order = ++this.order;
		signal?.throwIfAborted();
		const targetUrl = navigationUrl(url);
		await this.cleaning;
		if (this.closed) throw new Error("Browser session closed");
		const cdp = await (this.starting ??= this.launch().catch(async error => {
			await this.reset();
			throw error;
		}));
		signal?.throwIfAborted();
		const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true });
		let closing: Promise<void> | undefined;
		const close = (): Promise<void> => closing ??= cdp.send<{success:boolean}>("Target.closeTarget", {targetId}).then(result => {
			if (!result.success) throw new Error("Chromium refused to close tab");
			this.openedPages.delete(targetId);
			this.sequence.delete(targetId);
			this.pendingCleanup.delete(close);
		}).catch(error => {
			closing = undefined;
			if (!this.openedPages.has(targetId)) this.pendingCleanup.add(close);
			throw error;
		});
		const cancel = () => { void close().catch(() => {}); };
		signal?.addEventListener("abort", cancel, {once:true});
		try {
			signal?.throwIfAborted();
			const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
			this.sessionToTarget.set(sessionId, targetId);
			const session = cdp.session(sessionId);
			const page = new ZeroExtPage(targetId, session, async () => {
				this.sessionToTarget.delete(sessionId);
				await close();
			});
			await page.init();
			// Give every private headless tab a deterministic desktop viewport without window activation.
			await session.send("Emulation.setDeviceMetricsOverride", {
				width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
			});
			if (targetUrl !== "about:blank") await page.goto(targetUrl, undefined, () => signal?.throwIfAborted());
			if (this.closed) throw new Error("Browser session closed");
			signal?.throwIfAborted();
			if (!temporary) {
				this.sequence.set(targetId, order);
				this.openedPages.set(targetId, page);
			}
			return page;
		} catch (error) {
			await close();
			throw error;
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}

	async connectTab(targetId?: string): Promise<ZeroExtPage> {
		const page = targetId === undefined ? this.ordered().at(-1) : this.openedPages.get(targetId);
		if (!page) throw new Error("No matching tab in this session. Open one first.");
		return page;
	}

	async closeTab(targetId?: string): Promise<boolean> {
		const page = await this.connectTab(targetId).catch(() => undefined);
		if (!page) return false;
		await page.close();
		return true;
	}

	async openTabs(urls: string[], temporary = false): Promise<ZeroExtPage[]> {
		if (urls.length > 16) throw new Error("Open at most 16 tabs per batch");
		const results = await Promise.allSettled(urls.map(url => this.openTab(url, temporary)));
		const pages = results.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
		const failed = results.find(r => r.status === "rejected");
		if (failed) {
			await Promise.all(pages.map(p => p.close()));
			throw failed.reason;
		}
		return pages;
	}

	async withTab<T>(url: string, fn: (page: ZeroExtPage) => Promise<T>): Promise<T> {
		const page = await this.openTab(url, true);
		try {
			return await fn(page);
		} finally {
			await page.close();
		}
	}

	async withTabs<T>(urls: string[], fn: (pages: ZeroExtPage[]) => Promise<T>): Promise<T> {
		const pages = await this.openTabs(urls, true);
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
		await Promise.all([...this.pendingCleanup].map(close => close()).concat(this.ordered().map(page => page.close())));
	}

	async shutdown(): Promise<void> {
		this.closed = true;
		await this.reset();
	}

	private reset(): Promise<void> {
		return this.cleaning ??= this.release().finally(() => {
			this.starting = undefined;
			this.connected = undefined;
			this.spawned = undefined;
			this.profileDir = undefined;
			this.cleaning = undefined;
		});
	}

	private async release(): Promise<void> {
		const child = this.spawned;
		if (child?.pid && child.exitCode === null && child.signalCode === null) {
			await new Promise<void>(resolve => {
				// Let Chromium flush the profile and stop its writers before removing it.
				const force = setTimeout(() => child.kill("SIGKILL"), 2000);
				// Ardia can acknowledge Browser.close but keep its app process alive.
				const ardia = child.spawnfile.endsWith(MAC_ARDIA) || child.spawnfile === LINUX_ARDIA;
				let stop: ReturnType<typeof setTimeout> | undefined;
				child.once("exit", () => { clearTimeout(stop); clearTimeout(force); resolve(); });
				if (this.connected) {
					void this.connected.send("Browser.close", {}, 1000).then(() => {
						if (ardia && child.exitCode === null && child.signalCode === null) {
							stop = setTimeout(() => child.kill("SIGTERM"), 120);
						}
					}).catch(() => {
						if (child.exitCode === null && child.signalCode === null) child.kill();
					});
				} else child.kill();
			});
		}
		this.connected?.close();
		this.openedPages.clear();
		this.sessionToTarget.clear();
		this.sequence.clear();
		this.pendingCleanup.clear();
		if (this.profileDir) {
			// A late utility process can recreate a subdirectory just after exit.
			for (const ms of [0, 100, 250, 500]) {
				if (ms) await new Promise(resolve => setTimeout(resolve, ms));
				if (!existsSync(this.profileDir)) return;
				try {
					rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 5 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" || ms === 500) throw error;
				}
			}
		}
	}
}
