/**
 * chrome.debugger helpers: one attachment per tab, kept for as long as the tab is
 * owned, with focus emulation so hidden tabs keep running requestAnimationFrame and
 * IntersectionObserver. Screenshots come from the compositor surface, which works
 * on tabs that are not visible; nothing here activates a tab.
 */

import { ConsoleBuffer, type ConsoleEntry, MAX_ENTRIES } from "./console-buffer.js";
import { ClipboardChordError, editingCommands, isClipboardChord, isMacBrowser } from "./key-commands.js";
import { bodyShape, maskJsonResponse, maskUrl } from "./mask-body.js";

const PROTOCOL_VERSION = "1.3";

/** Tabs where the user cancelled the debugger (closed the infobar). Cleared on navigation. */
const bannedTabs = new Set<number>();
const attachedTabs = new Set<number>();
let listenersInstalled = false;

export function isWebStoreUrl(url: string): boolean {
	return url.startsWith("https://chrome.google.com/webstore") || url.startsWith("https://chromewebstore.google.com");
}

export function isRestrictedUrl(url: string): boolean {
	return (
		url.startsWith("chrome://") ||
		url.startsWith("chrome-extension://") ||
		url.startsWith("brave://") ||
		url.startsWith("edge://") ||
		url.startsWith("arc://") ||
		url.startsWith("vivaldi://") ||
		url.startsWith("opera://") ||
		url.startsWith("about:") ||
		url.startsWith("devtools://") ||
		isWebStoreUrl(url)
	);
}

/** Why Chrome refuses extensions on a restricted URL, in plain words for the error message. */
export function restrictedReason(url: string): string {
	return isWebStoreUrl(url)
		? "Chrome blocks extensions on the Chrome Web Store"
		: "browser-internal pages are protected";
}

// ---- JavaScript dialogs ---------------------------------------------------------
//
// alert(), confirm(), prompt() and beforeunload boxes freeze the page: every script and
// input call into it waits until someone answers. The bridge tracks open dialogs so a
// call that runs into one fails at once with the dialog's text, and `dialog` answers it.

export interface PageDialog {
	type: string;
	message: string;
	defaultPrompt?: string;
	url?: string;
	/** The box's identity: a new number for every box that opens, so an answer meant for one never reaches the next. */
	seq: number;
	/** Answered as it opened, by the answer the call that opened it set in advance (`armDialog`). */
	preset?: DialogPreset;
	/** The call whose armed answer this box took: the only call that may report that answer. */
	presetCall?: string;
	/** The cross-origin frame's session it opened in (frames.ts), which alone can answer it; none for the tab's own. */
	sessionId?: string;
}

/** An answer set before an action, for the first box it opens on its tab (an action's `on_dialog`). */
export interface DialogPreset {
	accept: boolean;
	promptText?: string;
}

/** Unique across worker restarts: a restarted worker starts above any number an earlier one gave out. */
let dialogSeq = Date.now() * 1000;

const openDialogs = new Map<number, PageDialog>();
const dialogWatchers = new Set<(tabId: number, dialog: PageDialog) => void>();
const presetFailWatchers = new Set<(tabId: number, dialog: PageDialog, cancelled: boolean) => void>();
/** Per tab, the one answer set in advance, and the call it belongs to. */
const armed = new Map<number, { call: string; preset: DialogPreset }>();
/** Per open box, how it ended: OK (true) or Cancel (false), as the page got it; undefined when that is unknown. */
const outcomes = new Map<
	number,
	{ done: Promise<boolean | undefined>; settle: (accept: boolean | undefined) => void }
>();

/**
 * Answer the next box that opens on the tab with this, at once, while a model turn would be too slow for a box that
 * freezes the person's tabs (dialog-guard.ts). Armed just before the call's own last input goes out, for that call
 * only: false when another call's answer is armed on the tab. Used once; `disarmDialog` takes it back.
 */
export function armDialog(tabId: number, call: string, preset: DialogPreset): boolean {
	const held = armed.get(tabId);
	if (held && held.call !== call) return false;
	armed.set(tabId, { call, preset: { ...preset } });
	return true;
}

/** Take back a call's armed answer, if it is still armed (no box took it). */
export function disarmDialog(call: string): void {
	for (const [tabId, held] of armed) if (held.call === call) armed.delete(tabId);
}

/**
 * How the box ended, from the page's side: the CDP reply of the answer that landed, or Chrome's own close event.
 * Undefined when the box went without an answer anyone saw (its tab closed or detached).
 */
export function dialogOutcome(seq: number): Promise<boolean | undefined> {
	return outcomes.get(seq)?.done ?? Promise.resolve(undefined);
}

/** The first answer seen wins: the box closed once. Kept after, so a call that asks later still learns it. */
function settleOutcome(seq: number | undefined, accept: boolean | undefined): void {
	if (seq !== undefined) outcomes.get(seq)?.settle(accept);
}

/** Outcomes kept for the boxes opened most recently: enough for any call still asking. */
const OUTCOMES_KEPT = 100;

function trackOutcome(seq: number): void {
	let settle: (accept: boolean | undefined) => void = () => undefined;
	const done = new Promise<boolean | undefined>((r) => {
		settle = r;
	});
	outcomes.set(seq, { done, settle });
	for (const old of outcomes.keys()) {
		if (outcomes.size <= OUTCOMES_KEPT) break;
		outcomes.delete(old);
	}
}

/** Drop a box Chrome no longer shows (its Cancel said so), if it is still this one. */
export function forgetDialog(tabId: number, seq: number): void {
	if (openDialogs.get(tabId)?.seq !== seq) return;
	openDialogs.delete(tabId);
	settleOutcome(seq, undefined);
	remember(tabId);
}

/** The dialog open on a tab, if any. */
export function openDialog(tabId: number): PageDialog | undefined {
	return openDialogs.get(tabId);
}

/** Every open dialog by tab, including ones an earlier worker kept (after `cdpMemoryReady`). */
export function allDialogs(): Array<[number, PageDialog]> {
	return [...openDialogs];
}

/** The boxes whose answer is on its way (`answerDialog`). */
const answering = new Set<number>();

/** Called whenever a dialog opens on any attached tab. Returns an unsubscribe function. */
export function watchDialogs(fn: (tabId: number, dialog: PageDialog) => void): () => void {
	dialogWatchers.add(fn);
	return () => dialogWatchers.delete(fn);
}

/**
 * Called when a box's armed answer did not reach the page (first-F3 of the review of PR 200), after Local Studio tried
 * Cancel in its place: `cancelled` says whether that Cancel landed. Returns an unsubscribe function.
 */
export function watchPresetFailures(fn: (tabId: number, dialog: PageDialog, cancelled: boolean) => void): () => void {
	presetFailWatchers.add(fn);
	return () => presetFailWatchers.delete(fn);
}

/** The armed answer failed: Cancel instead, which is always safe, then tell the call that armed it. */
async function presetFailed(tabId: number, dialog: PageDialog, err: unknown): Promise<void> {
	console.warn("[cdp] the preset dialog answer failed:", err instanceof Error ? err.message : err);
	const cancelled =
		openDialogs.get(tabId)?.seq === dialog.seq
			? await answerDialog(tabId, false, undefined, dialog.seq).then(
					() => true,
					() => false,
				)
			: false;
	for (const fn of presetFailWatchers) fn(tabId, dialog, cancelled);
}

/**
 * Answer the open dialog: OK (accept) or Cancel, with text for a prompt(). `seq` names the box: an answer meant for one
 * never reaches the next. A box a cross-origin frame opened is answered in that frame's session (frames.ts), which
 * alone can answer it.
 */
export async function answerDialog(
	tabId: number,
	accept: boolean,
	promptText?: string,
	seq?: number,
): Promise<PageDialog> {
	const dialog = openDialogs.get(tabId);
	if (!dialog) throw new Error("No dialog is open on this tab");
	// Checked and sent with no await between: the answer goes to this box or to none.
	if (seq !== undefined && dialog.seq !== seq) throw new Error("That dialog is gone; another one is open on this tab");
	// One answer per box, whoever sends it (sol-F1 of round 2 of the review of PR 230): a second one sent before the
	// first's reply could reach the box the page opens next.
	if (answering.has(dialog.seq))
		throw new Error("No dialog is open for this answer: that box was already answered. read_page shows the page.");
	answering.add(dialog.seq);
	const answer = { accept, ...(promptText !== undefined ? { promptText } : {}) };
	try {
		if (dialog.sessionId)
			await chrome.debugger.sendCommand(
				{ tabId, sessionId: dialog.sessionId },
				"Page.handleJavaScriptDialog",
				answer,
			);
		else await send(tabId, "Page.handleJavaScriptDialog", answer);
	} finally {
		answering.delete(dialog.seq);
	}
	settleOutcome(dialog.seq, accept);
	// Only the box answered: the page may have opened the next one before the answer's reply came back.
	if (openDialogs.get(tabId)?.seq === dialog.seq) openDialogs.delete(tabId);
	remember(tabId);
	return dialog;
}

function installListeners(): void {
	if (listenersInstalled) return;
	listenersInstalled = true;
	chrome.tabs.onActivated.addListener(({ tabId }) => void releaseAgentViewport(tabId));
	chrome.debugger.onEvent.addListener((source, method, params) => {
		const tabId = source.tabId;
		if (tabId === undefined) return;
		if (method === "Page.javascriptDialogOpening") {
			const p = (params ?? {}) as { type?: string; message?: string; defaultPrompt?: string; url?: string };
			const dialog: PageDialog = {
				type: p.type ?? "alert",
				message: p.message ?? "",
				defaultPrompt: p.defaultPrompt,
				url: p.url,
				seq: ++dialogSeq,
				...((source as { sessionId?: string }).sessionId
					? { sessionId: (source as { sessionId?: string }).sessionId }
					: {}),
			};
			// An armed answer is for the confirm or prompt the agent expects: a leave-page box or an alert is left to the
			// guard, and the answer stays armed (second-S1 of round 2 of the review of PR 230).
			const held = dialog.type === "confirm" || dialog.type === "prompt" ? armed.get(tabId) : undefined;
			const preset = held?.preset;
			if (held) {
				armed.delete(tabId);
				dialog.preset = held.preset;
				dialog.presetCall = held.call;
			}
			trackOutcome(dialog.seq);
			openDialogs.set(tabId, dialog);
			remember(tabId);
			for (const fn of dialogWatchers) fn(tabId, dialog);
			if (preset)
				void answerDialog(tabId, preset.accept, preset.promptText, dialog.seq).catch((err) =>
					presetFailed(tabId, dialog, err),
				);
		} else if (method === "Page.javascriptDialogClosed") {
			const closed = (params ?? {}) as { result?: boolean };
			settleOutcome(openDialogs.get(tabId)?.seq, typeof closed.result === "boolean" ? closed.result : undefined);
			openDialogs.delete(tabId);
			remember(tabId);
		}
	});
	chrome.debugger.onDetach.addListener((source, reason) => {
		if (source.tabId === undefined) return;
		noteCaptureStopped(source.tabId, describeDetach(reason));
		settleOutcome(openDialogs.get(source.tabId)?.seq, undefined);
		openDialogs.delete(source.tabId);
		remember(source.tabId);
		attachedTabs.delete(source.tabId);
		viewportTabs.delete(source.tabId);
		if (reason === "canceled_by_user") bannedTabs.add(source.tabId);
	});
	chrome.webNavigation.onCommitted.addListener((details) => {
		if (details.frameId === 0) bannedTabs.delete(details.tabId);
	});
	chrome.tabs.onRemoved.addListener((tabId) => {
		settleOutcome(openDialogs.get(tabId)?.seq, undefined);
		armed.delete(tabId);
		openDialogs.delete(tabId);
		screenshotScale.delete(tabId);
		remember(tabId);
		attachedTabs.delete(tabId);
		viewportTabs.delete(tabId);
		bannedTabs.delete(tabId);
	});
}

/**
 * The debugger was not attached when the command went out, so the command did not run. Chromium
 * says this after a detach nobody was told about (no onDetach), and every later call on the tab
 * keeps failing the same way until the worker restarts.
 */
export function isNotAttachedError(err: unknown): boolean {
	return /not attached to the tab|Debugger is not attached/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * The debugger detached, or the page's target was replaced, while a command was in flight: the
 * command may or may not have run.
 */
export function isDetachedInFlightError(err: unknown): boolean {
	return /Detached while handling command|Inspected target navigated or closed|Target closed|Session with given id not found/i.test(
		err instanceof Error ? err.message : String(err),
	);
}

/** The page navigated (or its target was replaced) under a command: the debugger itself may still be attached. */
export function isNavigatedError(err: unknown): boolean {
	return /Inspected target navigated or closed/i.test(err instanceof Error ? err.message : String(err));
}

/** Either kind of detach. */
export function isDetachError(err: unknown): boolean {
	return isNotAttachedError(err) || isDetachedInFlightError(err);
}

/** Forget what we believed about the tab's attachment, so the next ensureAttached sets it up again. */
function forgetAttachment(tabId: number): void {
	attachedTabs.delete(tabId);
	viewportTabs.delete(tabId);
	forgetDrawing(tabId);
	// Attaching again starts a new debugging session: its console and network domains are off.
	noteCaptureStopped(tabId, "the debugger had detached without notice and was attached again");
}

/** Whether this extension's debugger is on the tab. getTargets can't tell: its `attached` is true for any client. */
async function debuggerAttachedNow(tabId: number): Promise<boolean> {
	try {
		// Answered by the browser, so a page stopped in a dialog doesn't hold it.
		await sendRaw(tabId, "Target.getTargetInfo");
		return true;
	} catch (err) {
		return !isNotAttachedError(err);
	}
}

async function sendRaw<T = unknown>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
	return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
}

/**
 * Send a command. A command refused because the debugger is no longer attached never ran, so it
 * is safe to attach again and send it once more; a detach while the command was in flight is
 * thrown for the caller to judge (it may have run).
 */
async function send<T = unknown>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
	try {
		return await sendRaw<T>(tabId, method, params);
	} catch (err) {
		if (!isNotAttachedError(err)) throw err;
		forgetAttachment(tabId);
		await ensureAttached(tabId);
		return sendRaw<T>(tabId, method, params);
	}
}

/** Drop the attachment state and attach again (for a caller that saw a detach error). */
export async function reattach(tabId: number): Promise<void> {
	// The error may be a navigation under a command, with the debugger still attached and capture
	// running: only a debugger that is really gone ends capture.
	if (await debuggerAttachedNow(tabId)) {
		attachedTabs.delete(tabId);
		viewportTabs.delete(tabId);
	} else forgetAttachment(tabId);
	await ensureAttached(tabId);
}

/** Attach if needed. Idempotent; tolerates attachments made before a service worker restart. */
export async function ensureAttached(tabId: number): Promise<void> {
	installListeners();
	if (bannedTabs.has(tabId)) {
		throw new Error("The debugger was closed by the user on this tab. Navigate the tab to a new page to continue.");
	}
	if (!attachedTabs.has(tabId)) {
		try {
			await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// "already attached" is our own attachment from before a worker restart, unless commands don't reach it.
			if (!message.includes("already attached") || !(await debuggerAttachedNow(tabId)))
				throw new Error(`Cannot attach to tab ${tabId}: ${message}`);
		}
		attachedTabs.add(tabId);
		// Page events report alert/confirm/prompt dialogs, focus emulation unfreezes rAF/observers in
		// hidden tabs, and ensureAgentViewport locks background tabs to 1280x800 CSS pixels.
		await Promise.all([
			sendRaw(tabId, "Page.enable").catch(() => undefined),
			sendRaw(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined),
			ensureAgentViewport(tabId),
		]);
		return;
	}
	await ensureAgentViewport(tabId);
}

// ---- Agent viewport ------------------------------------------------------------
//
// Background agent tabs render at a fixed 1280x800 CSS viewport, whatever the size of
// the window they live in. Screenshots are then 1:1 with page coordinates, so what a
// model reads off a screenshot, from getBoundingClientRect(), or from a click result
// are the same numbers, and layouts do not change between machines and windows. The
// override is dropped as soon as the user looks at the tab (it would letterbox the page)
// and comes back the next time an agent acts on it while it is hidden.

export const AGENT_VIEWPORT = { width: 1280, height: 800 };
const viewportTabs = new Set<number>();

async function ensureAgentViewport(tabId: number): Promise<void> {
	if (viewportTabs.has(tabId)) return;
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (!tab || tab.active) return;
	try {
		await sendRaw(tabId, "Emulation.setDeviceMetricsOverride", {
			width: AGENT_VIEWPORT.width,
			height: AGENT_VIEWPORT.height,
			deviceScaleFactor: 0,
			mobile: false,
		});
		viewportTabs.add(tabId);
	} catch {
		/* not attachable right now; the next call retries */
	}
}

/** Give the tab its real size back (the user is about to see it, or the agent let go). */
export async function releaseAgentViewport(tabId: number): Promise<void> {
	if (!viewportTabs.delete(tabId)) return;
	await sendRaw(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => undefined);
}

/** Detach the debugger. A tab that is being screencast keeps it unless `force`:
 *  another client of the same session hanging up must not end a live view. */
export async function detachTab(tabId: number, force = false): Promise<void> {
	if (!force && screencasts.has(tabId)) return;
	if (force) await stopScreencast(tabId).catch(() => undefined);
	attachedTabs.delete(tabId);
	viewportTabs.delete(tabId);
	forgetDrawing(tabId);
	noteCaptureStopped(tabId, "Local Studio released the debugger (the client disconnected or the session ended)");
	try {
		await chrome.debugger.detach({ tabId });
	} catch {
		/* not attached or tab gone */
	}
}

/**
 * A command in one of the tab's child sessions: an out-of-process frame that frames.ts attached.
 * No session means the tab's own.
 */
export async function cdpSendSession<T = unknown>(
	tabId: number,
	sessionId: string | undefined,
	method: string,
	params?: Record<string, unknown>,
): Promise<T> {
	if (!sessionId) return cdpSend<T>(tabId, method, params);
	await ensureAttached(tabId);
	return (await chrome.debugger.sendCommand({ tabId, sessionId }, method, params)) as T;
}

export async function cdpSend<T = unknown>(
	tabId: number,
	method: string,
	params?: Record<string, unknown>,
): Promise<T> {
	await ensureAttached(tabId);
	return send<T>(tabId, method, params);
}

export interface ScreenshotOptions {
	/**
	 * Resize so the width is at most this many pixels. Without it the image is at CSS-pixel
	 * scale (capped at 1280 wide), so image coordinates are click coordinates.
	 */
	maxWidth?: number;
	fullPage?: boolean;
	/** Clip to this rectangle (CSS pixels, page coordinates). */
	clip?: { x: number; y: number; width: number; height: number };
	format?: "png" | "jpeg";
	quality?: number;
	/** Give up after this long; a hidden tab under load can take minutes to paint. */
	timeoutMs?: number;
}

const SCREENSHOT_TIMEOUT_MS = 20000;

/**
 * Something drawn over a tab's page that no capture may show: the in-use veil (veil.ts). A
 * screenshot conceals it for the capture; a screencast (live view or recording) for as long as
 * it runs. `conceal(..., true)` resolves once the page no longer paints it.
 */
export interface CaptureCover {
	conceal(tabId: number, reason: "shot" | "cast", on: boolean): Promise<void>;
}
let cover: CaptureCover | undefined;

// ---- What survives a service worker restart ------------------------------------
//
// With no native host connected nothing keeps the worker alive, and Chrome stops it after about
// 30 idle seconds. The side panel's page tools run here, so the screenshot scale that act x/y
// maps by and the dialogs open on its tabs are kept in storage.session too, and read back when
// the worker starts again. Only the worker keeps them (persistCdpMemory): the panel's own
// screenshots have their own scales, which must not replace these.

const MEMORY_KEY = "cdp_memory";

interface CdpMemory {
	scales?: Record<string, number>;
	dialogs?: Record<string, PageDialog>;
}

let persisting = false;
let memoryReady: Promise<void> = Promise.resolve();
/** Tabs changed in this context before the stored memory was read; what this context saw wins. */
const touched = new Set<number>();
let memoryWrites: Promise<void> = Promise.resolve();

/** Keep this context's scales and dialogs in storage.session and read back what an earlier worker kept. */
export function persistCdpMemory(): Promise<void> {
	if (persisting) return memoryReady;
	persisting = true;
	memoryReady = chrome.storage.session.get(MEMORY_KEY).then(
		(data) => {
			const memory = (data[MEMORY_KEY] as CdpMemory | undefined) ?? {};
			for (const [key, scale] of Object.entries(memory.scales ?? {}))
				if (!touched.has(Number(key))) screenshotScale.set(Number(key), scale);
			for (const [key, dialog] of Object.entries(memory.dialogs ?? {}))
				if (!touched.has(Number(key))) openDialogs.set(Number(key), { ...dialog, seq: dialog.seq ?? ++dialogSeq });
		},
		() => undefined,
	);
	return memoryReady;
}

/** Resolves once what an earlier worker kept is back in memory (at once where nothing is kept). */
export function cdpMemoryReady(): Promise<void> {
	return memoryReady;
}

function remember(tabId: number): void {
	touched.add(tabId);
	if (!persisting) return;
	memoryWrites = memoryWrites
		.then(() => memoryReady)
		.then(() => {
			const memory: CdpMemory = {
				scales: Object.fromEntries(screenshotScale),
				dialogs: Object.fromEntries(openDialogs),
			};
			return chrome.storage.session.set({ [MEMORY_KEY]: memory });
		})
		.catch(() => undefined);
}

export function setCaptureCover(next: CaptureCover | undefined): void {
	cover = next;
}

/**
 * CSS pixels per screenshot pixel of each tab's last viewport screenshot. Agents read
 * coordinates off screenshots, so point-taking tools convert through this instead of
 * asking the model to do the arithmetic.
 */
const screenshotScale = new Map<number, number>();

/** Whether a viewport screenshot of this tab set the scale that screenshotToCss maps by. */
export function hasScreenshotScale(tabId: number): boolean {
	return screenshotScale.has(tabId);
}

/** @internal Record a screenshot's scale (captureScreenshot does; tests stand in for a capture). */
export function noteScreenshotScale(tabId: number, cssPerPixel: number): void {
	screenshotScale.set(tabId, cssPerPixel);
	remember(tabId);
}

export function screenshotToCss(tabId: number, p: { x: number; y: number }): { x: number; y: number } {
	const f = screenshotScale.get(tabId) ?? 1;
	return { x: p.x * f, y: p.y * f };
}
/** Chrome caps a single capture surface; taller full-page shots are cut here. */
const MAX_CAPTURE_HEIGHT = 16384;

interface LayoutMetrics {
	cssContentSize: { width: number; height: number };
	cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
}

/**
 * Screenshot of a tab, active or not. Returns base64 without the data URL prefix.
 *
 * The capture is scaled inside the renderer (clip.scale) instead of grabbing the full
 * device-pixel surface and shrinking it here: a 2x retina PNG of a large viewport is
 * several MB and dominated the time on a loaded machine. JPEG is the default for the
 * same reason. The call is bounded so a tab that never paints fails fast with a message
 * the model can act on instead of wedging the tool for a minute.
 */
export async function captureScreenshot(
	tabId: number,
	options: ScreenshotOptions = {},
): Promise<{
	data: string;
	mimeType: string;
	width: number;
	height: number;
	/** Size of the captured area in CSS pixels (the units click/drag/hover take). */
	cssWidth: number;
	cssHeight: number;
}> {
	await ensureAttached(tabId);
	const format = options.format ?? "jpeg";
	let css = { width: 0, height: 0 };
	const timeoutMs = options.timeoutMs ?? SCREENSHOT_TIMEOUT_MS;
	const capture = async () => {
		const metrics = await send<LayoutMetrics>(tabId, "Page.getLayoutMetrics");
		const vv = metrics.cssVisualViewport;
		let rect: { x: number; y: number; width: number; height: number };
		if (options.clip) rect = options.clip;
		else if (options.fullPage)
			rect = {
				x: 0,
				y: 0,
				width: metrics.cssContentSize.width,
				height: Math.min(metrics.cssContentSize.height, MAX_CAPTURE_HEIGHT),
			};
		else rect = { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
		css = { width: rect.width, height: rect.height };
		// clip.scale is relative to CSS pixels: the image is rect.width * scale wide on any DPR.
		const maxWidth = options.maxWidth ?? Math.min(rect.width, 1280);
		const scale = rect.width > maxWidth ? maxWidth / rect.width : 1;
		const params: Record<string, unknown> = {
			format,
			fromSurface: true,
			optimizeForSpeed: true,
			captureBeyondViewport: options.fullPage === true || options.clip !== undefined,
			clip: { ...rect, scale },
		};
		if (format === "jpeg") params.quality = options.quality ?? 75;
		return (await send<{ data: string }>(tabId, "Page.captureScreenshot", params)).data;
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					new Error(
						`Screenshot timed out after ${Math.round(timeoutMs / 1000)} s: the browser did not paint this background tab. ` +
							"Read the page with read_page / get_page_text instead, or retry.",
					),
				),
			timeoutMs,
		);
	});
	let concealed = false;
	try {
		if (cover) {
			await cover.conceal(tabId, "shot", true);
			concealed = true;
		}
		const data = await Promise.race([capture(), timeout]);
		const mimeType = format === "png" ? "image/png" : "image/jpeg";
		const img = await resizeImage(data, mimeType, options.maxWidth ?? Math.min(css.width, 1280));
		if (!options.clip && !options.fullPage && img.width > 0) noteScreenshotScale(tabId, css.width / img.width);
		return { ...img, cssWidth: Math.round(css.width), cssHeight: Math.round(css.height) };
	} finally {
		clearTimeout(timer);
		if (concealed) void cover?.conceal(tabId, "shot", false).catch(() => undefined);
	}
}

/** Read width and height directly from PNG IHDR or JPEG SOF headers without decoding pixels. */
export function imageDimensions(bytes: Uint8Array, mimeType: string): { width: number; height: number } | undefined {
	if (mimeType === "image/png" && bytes.length >= 24) {
		if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
			const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
		}
	}
	if (mimeType === "image/jpeg" && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let i = 2;
		while (i + 3 < bytes.length) {
			if (bytes[i] !== 0xff) {
				i++;
				continue;
			}
			while (i < bytes.length && bytes[i] === 0xff) i++;
			if (i >= bytes.length) break;
			const marker = bytes[i++];
			if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
			if (i + 1 >= bytes.length) break;
			const len = (bytes[i] << 8) | bytes[i + 1];
			if (len < 2 || i + len > bytes.length) break;
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf);
			if (isSof && len >= 7) {
				const height = (bytes[i + 3] << 8) | bytes[i + 4];
				const width = (bytes[i + 5] << 8) | bytes[i + 6];
				return { width, height };
			}
			i += len;
		}
	}
	return undefined;
}

async function resizeImage(
	base64: string,
	mimeType: string,
	maxWidth?: number,
): Promise<{ data: string; mimeType: string; width: number; height: number }> {
	const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
	// Fast path: CDP clip.scale already scaled the image in the renderer, so header dimensions suffice.
	const dims = imageDimensions(bytes, mimeType);
	if (dims && (!maxWidth || dims.width <= maxWidth)) {
		return { data: base64, mimeType, width: dims.width, height: dims.height };
	}
	const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
	try {
		const scale = maxWidth && bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
		if (scale === 1) return { data: base64, mimeType, width: bitmap.width, height: bitmap.height };
		const width = Math.round(bitmap.width * scale);
		const height = Math.round(bitmap.height * scale);
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Failed to get canvas context");
		ctx.drawImage(bitmap, 0, 0, width, height);
		const blob = await canvas.convertToBlob({ type: mimeType, quality: 0.85 });
		const buffer = new Uint8Array(await blob.arrayBuffer());
		let binary = "";
		for (let i = 0; i < buffer.length; i += 0x8000) {
			binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
		}
		return { data: btoa(binary), mimeType, width, height };
	} finally {
		bitmap.close?.();
	}
}

/**
 * An exception the page's own script threw (run_js code, not Local Studio's). The bridge reports it as
 * script_error whatever its text says: a page cannot pick the error code by what it throws.
 */
export class PageException extends Error {}

/** Evaluate in the page's MAIN world and return the value (JSON-serialisable). */
export async function evaluateMain<T = unknown>(tabId: number, expression: string): Promise<T> {
	const result = await cdpSend<{
		result: { value?: T; description?: string };
		exceptionDetails?: { exception?: { description?: string }; text?: string };
	}>(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
	if (result.exceptionDetails) {
		throw new PageException(
			result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Evaluation failed",
		);
	}
	return result.result.value as T;
}

export type MouseButton = "left" | "right" | "middle";

// ---- Where input lands, for the veil's pointer (veil.ts) --------------------------------
//
// Told just before input goes out, never awaited: showing it adds no time to the call. Points are
// main-frame viewport CSS pixels, the same as the input itself. Keys carry no point: the pointer
// goes to the focused element.

export type PointerAction = "click" | "hover" | "scroll" | "drag" | "type" | "fill" | "press" | "scroll-page";

/** What one action reports: "scroll-page" is a scroll with no point (a ref, top or bottom), a nudge where it is. */
export interface PointerCue {
	action: PointerAction;
	x?: number;
	y?: number;
	to?: { x: number; y: number };
}

let pointerCue: ((tabId: number, cue: PointerCue) => void) | undefined;

export function setPointerCue(fn: (tabId: number, cue: PointerCue) => void): void {
	pointerCue = fn;
}

export function cuePointer(tabId: number, action: PointerAction, x?: number, y?: number, to?: PointerCue["to"]): void {
	try {
		pointerCue?.(tabId, { action, x, y, to });
	} catch {
		/* the pointer never fails a call */
	}
}

export async function click(
	tabId: number,
	x: number,
	y: number,
	options: {
		button?: MouseButton;
		clickCount?: number;
		modifiers?: number;
		/**
		 * Called before every press and every release; it throws once the call has ended. Nothing more is pressed then,
		 * and a button already down is let go off the page (F1 of the review of PR 227).
		 */
		stop?: () => void;
		/** Called just before the click's first mousePressed is sent. */
		beforeFirstPress?: () => void;
		/**
		 * The pointer is already at the point, and what is there got the move (a cross-origin frame's aimInFrame): no
		 * move is sent. A second move to the same point can wait forever for its reply in a background tab.
		 */
		pointerThere?: boolean;
		/**
		 * Called just before the click's last mouse event is sent. If it throws (the call ended), the button is let go
		 * off the page: the element at the spot gets no mouseup or click and no button stays held (second-S3 of the review
		 * of PR 216). A best effort only: a document-level or click-outside handler may still see that release (D48).
		 */
		beforeLastEvent?: () => void;
	} = {},
): Promise<void> {
	const button = options.button ?? "left";
	const clickCount = options.clickCount ?? 1;
	const modifiers = options.modifiers ?? 0;
	cuePointer(tabId, "click", x, y);
	// Not awaited before the press: Chromium holds a move (continuous input) for the next frame, and a hidden agent tab
	// may draw one a second, so its reply came up to a second late. A press is discrete input, which makes the page
	// take every queued move first, so the move still lands before the press (docs/verification/speed-trace.md).
	// A click that arms an answer for its box (on_dialog) still waits: nothing is armed until its input is going out,
	// so a box the page opens on its own meanwhile never takes the answer (sol-F2 in test/dialog-preset.test.mjs).
	// Attached first, and sent without cdpSend's wait on that: its command goes out in this turn, ahead of the press.
	await ensureAttached(tabId);
	const moved = options.pointerThere
		? Promise.resolve()
		: send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
	moved.catch(() => undefined);
	if (options.beforeFirstPress) await moved;
	for (let i = 1; i <= clickCount; i++) {
		options.stop?.();
		if (i === 1) options.beforeFirstPress?.();
		await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i, modifiers });
		try {
			options.stop?.();
			if (i === clickCount) options.beforeLastEvent?.();
		} catch (err) {
			await send(tabId, "Input.dispatchMouseEvent", {
				type: "mouseReleased",
				x: -1,
				y: -1,
				button,
				clickCount: i,
				modifiers,
			}).catch(() => undefined);
			throw err;
		}
		await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i, modifiers });
	}
	await moved;
}

export async function hover(tabId: number, x: number, y: number): Promise<void> {
	cuePointer(tabId, "hover", x, y);
	await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
}

export async function drag(tabId: number, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
	cuePointer(tabId, "drag", from.x, from.y, to);
	await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
	await send(tabId, "Input.dispatchMouseEvent", {
		type: "mousePressed",
		x: from.x,
		y: from.y,
		button: "left",
		buttons: 1,
		clickCount: 1,
	});
	// Pointer-driven apps (canvas editors) read `buttons` on move to know the button is held.
	const steps = 12;
	for (let i = 1; i <= steps; i++) {
		const x = from.x + ((to.x - from.x) * i) / steps;
		const y = from.y + ((to.y - from.y) * i) / steps;
		await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
	}
	await send(tabId, "Input.dispatchMouseEvent", {
		type: "mouseReleased",
		x: to.x,
		y: to.y,
		button: "left",
		clickCount: 1,
	});
}

export async function scroll(tabId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
	cuePointer(tabId, "scroll", x, y);
	await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
}

/** Thrown when a call that hit a dialog would otherwise keep sending input after it closes. */
export class InputAbortedError extends Error {}

/**
 * Type text as key events (works in inputs, contenteditable, and for shortcuts).
 * `aborted` is checked before every key, so a call that failed on a dialog stops typing.
 */
export async function typeText(
	tabId: number,
	text: string,
	aborted: () => boolean = () => false,
	/** Called once, just before the first key event is sent: from then on the page may have the text. */
	beforeFirstKey: () => void = () => undefined,
	/** Awaited before the first key, and again after each Enter or Tab: those move the focus. Throws to stop. */
	check: () => Promise<void> = async () => undefined,
): Promise<void> {
	await ensureAttached(tabId);
	cuePointer(tabId, "type");
	let started = false;
	let look = true;
	for (const char of text) {
		if (look) await check();
		look = /[\n\r\t]/.test(char);
		if (aborted()) throw new InputAbortedError("Stopped typing: a dialog interrupted this call");
		if (!started) {
			started = true;
			beforeFirstKey();
		}
		if (char === "\n") {
			await pressKey(tabId, "Enter");
			continue;
		}
		await send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", text: char, key: char });
		await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", text: char, key: char });
	}
}

/** Inserts text at the focus in one step, as an input method commits it: no key events, and not the system clipboard. */
export async function insertText(tabId: number, text: string): Promise<void> {
	await ensureAttached(tabId);
	cuePointer(tabId, "type");
	await send(tabId, "Input.insertText", { text });
}

interface KeyInfo {
	key: string;
	code: string;
	keyCode: number;
	text?: string;
}

const KEY_MAP: Record<string, KeyInfo> = {
	Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
	Tab: { key: "Tab", code: "Tab", keyCode: 9 },
	Escape: { key: "Escape", code: "Escape", keyCode: 27 },
	Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
	Delete: { key: "Delete", code: "Delete", keyCode: 46 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
	Home: { key: "Home", code: "Home", keyCode: 36 },
	End: { key: "End", code: "End", keyCode: 35 },
	PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
	PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
	Space: { key: " ", code: "Space", keyCode: 32, text: " " },
	Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
	Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
	Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
	Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
	F1: { key: "F1", code: "F1", keyCode: 112 },
	F2: { key: "F2", code: "F2", keyCode: 113 },
	F3: { key: "F3", code: "F3", keyCode: 114 },
	F4: { key: "F4", code: "F4", keyCode: 115 },
	F5: { key: "F5", code: "F5", keyCode: 116 },
	F6: { key: "F6", code: "F6", keyCode: 117 },
	F7: { key: "F7", code: "F7", keyCode: 118 },
	F8: { key: "F8", code: "F8", keyCode: 119 },
	F9: { key: "F9", code: "F9", keyCode: 120 },
	F10: { key: "F10", code: "F10", keyCode: 121 },
	F11: { key: "F11", code: "F11", keyCode: 122 },
	F12: { key: "F12", code: "F12", keyCode: 123 },
};

const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

export function keyInfo(name: string): KeyInfo {
	if (KEY_MAP[name]) return KEY_MAP[name];
	if (name.length === 1) {
		const upper = name.toUpperCase();
		const isLetter = /[A-Z]/.test(upper);
		const isDigit = /[0-9]/.test(name);
		return {
			key: name,
			code: isLetter ? `Key${upper}` : isDigit ? `Digit${name}` : "",
			keyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
			text: name,
		};
	}
	return { key: name, code: name, keyCode: 0 };
}

/**
 * Press a key or chord such as "Enter", "Control+a", "Meta+Shift+p". Modifier names:
 * Control, Alt, Shift, Meta (also Cmd, Ctrl, Option as aliases).
 */
export async function pressKey(tabId: number, chord: string): Promise<void> {
	await ensureAttached(tabId);
	const parts = chord.split("+").map((p) => p.trim());
	// Modifier names in any case: "ctrl+V" must be the clipboard chord it is (refused below).
	const alias: Record<string, string> = {
		cmd: "Meta",
		command: "Meta",
		meta: "Meta",
		win: "Meta",
		ctrl: "Control",
		control: "Control",
		option: "Alt",
		alt: "Alt",
		shift: "Shift",
	};
	const mods = parts.slice(0, -1).map((m) => alias[m.toLowerCase()] ?? m);
	const main = parts[parts.length - 1];
	let modifiers = 0;
	// Before any key event, any platform: Blink runs Control+v and the like from a plain key event.
	if (isClipboardChord(mods, parts[parts.length - 1])) throw new ClipboardChordError(chord);
	for (const m of mods) modifiers |= MODIFIER_BITS[m] ?? 0;
	for (const m of mods) {
		const info = keyInfo(m);
		await send(tabId, "Input.dispatchKeyEvent", {
			type: "rawKeyDown",
			...info,
			windowsVirtualKeyCode: info.keyCode,
			nativeVirtualKeyCode: info.keyCode,
			modifiers,
		});
	}
	const info = keyInfo(main);
	// Select-all, undo, redo and the word and line moves run only when the event names them.
	const commands = editingCommands(mods, main, isMacBrowser());
	const base = {
		key: info.key,
		code: info.code,
		windowsVirtualKeyCode: info.keyCode,
		nativeVirtualKeyCode: info.keyCode,
		modifiers,
	};
	await send(tabId, "Input.dispatchKeyEvent", {
		type: info.text && modifiers === 0 ? "keyDown" : "rawKeyDown",
		...base,
		...(info.text && modifiers === 0 ? { text: info.text } : {}),
		...(commands.length ? { commands } : {}),
	});
	await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
	for (const m of mods.reverse()) {
		const minfo = keyInfo(m);
		await send(tabId, "Input.dispatchKeyEvent", {
			type: "keyUp",
			...minfo,
			windowsVirtualKeyCode: minfo.keyCode,
			nativeVirtualKeyCode: minfo.keyCode,
		});
	}
	// After the keys: Tab or Enter may have moved focus, and the character goes where it is now.
	cuePointer(tabId, "press");
}

// ---------------------------------------------------------------------------
// Console and network capture (per tab ring buffers, on demand)
// ---------------------------------------------------------------------------

export type { ConsoleEntry };

export interface NetworkEntry {
	requestId: string;
	method: string;
	url: string;
	status?: number;
	mimeType?: string;
	/** Document, XHR, Fetch, Script, Image, ... (CDP's resource type). */
	type?: string;
	/** The request's Content-Type, for masking its body by structure. */
	requestType?: string;
	/** The document that made the request: whose own scripts could read the response. */
	documentURL?: string;
	/** The response finished loading (a streaming or long-poll response may never). */
	finished?: boolean;
	timestamp: number;
	failed?: string;
}

export const IFRAME_AUTO_ATTACH = {
	autoAttach: true,
	waitForDebuggerOnStart: false,
	flatten: true,
	filter: [{ type: "iframe", exclude: false }, { exclude: true }],
} as const;

const IFRAME_AUTO_ATTACH_OFF = {
	autoAttach: false,
	waitForDebuggerOnStart: false,
	flatten: true,
} as const;

export type ConsoleFrameAllow = (url: string) => boolean | Promise<boolean>;

export interface IframeChild {
	sessionId: string;
	url: string;
	/** The session that announced it: the tab's (undefined) or a parent frame's. */
	parent?: string;
}

interface IframeSession {
	targetId: string;
	url: string;
	parentSessionId?: string;
	autoAttachActive: boolean;
	runtimeActive: boolean;
	op: Promise<void>;
}

const consoleBuffers = new Map<number, ConsoleBuffer>();
const activeConsoleTabs = new Set<number>();
const consoleFrameAllow = new Map<number, ConsoleFrameAllow>();
const networkBuffers = new Map<number, Map<string, NetworkEntry>>();
/** Single owner of out-of-process iframe sessions per tab (sessionId -> IframeSession). */
const iframeSessions = new Map<number, Map<string, IframeSession>>();
const primedIframeTabs = new Set<number>();
const primingIframeTabs = new Map<number, Promise<void>>();
const isWebFrameUrl = (url: string) => /^(https?|file):/i.test(url);
let captureListenerOn: unknown;

/** Live out-of-process iframe sessions for `tabId`, keyed by targetId for `frames.ts`. */
export function getIframeChildren(tabId: number): Array<[string, IframeChild]> {
	const map = iframeSessions.get(tabId);
	if (!map) return [];
	const out: Array<[string, IframeChild]> = [];
	for (const [sessionId, entry] of map) {
		out.push([entry.targetId, { sessionId, url: entry.url, parent: entry.parentSessionId }]);
	}
	return out;
}

/**
 * Turn on flattened iframe-only `Target.setAutoAttach` once per debugger session so `frames.ts` and
 * console capture share one child-session registry without detaching each other's sessions.
 * When `allowNested` is passed (by `frames.ts`), also re-enables nested auto-attach on tracked
 * sessions whose web ancestors are currently allowed without touching `Runtime`.
 */
export async function primeIframeAutoAttach(tabId: number, allowNested?: ConsoleFrameAllow): Promise<void> {
	installCaptureListener();
	if (!primedIframeTabs.has(tabId)) {
		const existing = primingIframeTabs.get(tabId);
		if (existing) {
			await existing;
		} else {
			let run!: Promise<void>;
			run = (async () => {
				// A worker that restarted lost the sessions while the browser kept auto-attach on: off and on
				// again so every live iframe is announced to this worker once. Omit `filter` when disabling so
				// Chromium always turns auto-attach off and re-announces existing OOPIFs on the next call.
				await cdpSend(tabId, "Target.setAutoAttach", IFRAME_AUTO_ATTACH_OFF).catch(() => undefined);
				iframeSessions.delete(tabId);
				await cdpSend(tabId, "Target.setAutoAttach", IFRAME_AUTO_ATTACH);
				if (primingIframeTabs.get(tabId) === run) primedIframeTabs.add(tabId);
			})().finally(() => {
				if (primingIframeTabs.get(tabId) === run) primingIframeTabs.delete(tabId);
			});
			primingIframeTabs.set(tabId, run);
			await run;
		}
	}
	if (allowNested) {
		const map = iframeSessions.get(tabId);
		if (!map) return;
		const ordered = [...map.keys()].sort((a, b) => iframeDepth(map, a) - iframeDepth(map, b));
		for (const sid of ordered) {
			const entry = map.get(sid);
			if (!entry || entry.autoAttachActive) continue;
			const chain = getIframeUrlChain(tabId, sid);
			if (!chain) continue;
			let barred = false;
			for (const url of chain) {
				if (!isWebFrameUrl(url)) continue;
				try {
					if (!(await allowNested(url))) {
						barred = true;
						break;
					}
				} catch {
					barred = true;
					break;
				}
			}
			if (barred || iframeSessions.get(tabId)?.get(sid) !== entry || entry.autoAttachActive) continue;
			const ok = await cdpSendSession(tabId, sid, "Target.setAutoAttach", IFRAME_AUTO_ATTACH).then(
				() => true,
				() => false,
			);
			if (ok) entry.autoAttachActive = true;
		}
	}
}

/**
 * Returns `[leafUrl, ...ancestorUrls]` walking up to the top document, or `undefined` (fail closed)
 * if the session is missing, cyclic, or has an orphaned parentSessionId not present in `iframeSessions`.
 */
function getIframeUrlChain(tabId: number, sessionId: string): string[] | undefined {
	const map = iframeSessions.get(tabId);
	if (!map) return undefined;
	const urls: string[] = [];
	const seen = new Set<string>();
	let cur: string | undefined = sessionId;
	while (cur) {
		if (seen.has(cur)) return undefined;
		seen.add(cur);
		const entry = map.get(cur);
		if (!entry) return undefined;
		urls.push(entry.url);
		cur = entry.parentSessionId;
	}
	return urls.length > 0 ? urls : undefined;
}

function iframeDepth(map: Map<string, IframeSession>, sessionId: string): number {
	let depth = 0;
	const seen = new Set<string>();
	let cur: string | undefined = sessionId;
	while (cur && !seen.has(cur)) {
		seen.add(cur);
		const entry = map.get(cur);
		if (!entry?.parentSessionId) break;
		depth++;
		cur = entry.parentSessionId;
	}
	return depth;
}

function removeIframeSubtree(tabId: number, sessionId: string): void {
	const map = iframeSessions.get(tabId);
	if (!map) return;
	const queue = [sessionId];
	while (queue.length > 0) {
		const sid = queue.pop() as string;
		if (!map.delete(sid)) continue;
		for (const [childSid, entry] of map) {
			if (entry.parentSessionId === sid) queue.push(childSid);
		}
	}
}

async function resolveIframeUrl(tabId: number, sessionId: string, entry: IframeSession): Promise<void> {
	if (entry.url && entry.url !== "about:blank") return;
	const tree = await cdpSendSession<{ frameTree?: { frame?: { url?: string } } }>(
		tabId,
		sessionId,
		"Page.getFrameTree",
	).catch(() => undefined);
	const seeded = tree?.frameTree?.frame?.url;
	// Only populate from Page.getFrameTree if a live Page.frameNavigated hasn't already delivered a web URL.
	if ((!entry.url || entry.url === "about:blank") && typeof seeded === "string" && isWebFrameUrl(seeded)) {
		entry.url = seeded;
	}
}

/**
 * Serialized, fail-closed reconciliation for one OOPIF session: resolves blank URLs, verifies every URL
 * in the ancestor chain is an allowed web URL (failing closed if `consoleFrameAllow` is absent or any
 * ancestor is unresolved/orphaned/barred), and enables or disables Runtime accordingly.
 */
function reconcileIframeSession(tabId: number, sessionId: string, forceReplay: boolean): Promise<void> {
	const entry = iframeSessions.get(tabId)?.get(sessionId);
	if (!entry) return Promise.resolve();
	const run = entry.op
		.then(async () => {
			if (!activeConsoleTabs.has(tabId)) return;
			const cur = iframeSessions.get(tabId)?.get(sessionId);
			if (!cur) return;
			// Ensure parent session finished its own URL resolution / guard check before evaluating child.
			if (cur.parentSessionId) {
				const parent = iframeSessions.get(tabId)?.get(cur.parentSessionId);
				if (parent) await parent.op;
			}
			await resolveIframeUrl(tabId, sessionId, cur);
			const chain = getIframeUrlChain(tabId, sessionId);
			const allow = consoleFrameAllow.get(tabId);
			let allowed = Boolean(chain && allow);
			let policyDenied = false;
			if (chain && allow) {
				for (const url of chain) {
					if (!isWebFrameUrl(url)) {
						allowed = false;
						continue;
					}
					try {
						if (!(await allow(url))) {
							allowed = false;
							policyDenied = true;
							break;
						}
					} catch {
						allowed = false;
						policyDenied = true;
						break;
					}
				}
			}
			if (!activeConsoleTabs.has(tabId) || iframeSessions.get(tabId)?.get(sessionId) !== cur) return;
			if (!allowed) {
				if (cur.runtimeActive) {
					const ok = await cdpSendSession(tabId, sessionId, "Runtime.disable").then(
						() => true,
						() => false,
					);
					if (ok) cur.runtimeActive = false;
				}
				// Stop auto-attaching grandchildren only when a web URL in the chain is actively barred by policy
				// (not on unresolved/sandboxed non-web intermediates like about:blank or about:srcdoc).
				if (cur.autoAttachActive && policyDenied) {
					const ok = await cdpSendSession(tabId, sessionId, "Target.setAutoAttach", IFRAME_AUTO_ATTACH_OFF).then(
						() => true,
						() => false,
					);
					if (ok) cur.autoAttachActive = false;
				}
				return;
			}
			// Re-verify policy and ancestor chain did not change while awaiting async `allow(url)`.
			if (consoleFrameAllow.get(tabId) !== allow) return;
			const latestChain = getIframeUrlChain(tabId, sessionId);
			if (
				!chain ||
				!latestChain ||
				latestChain.length !== chain.length ||
				latestChain.some((u, i) => u !== chain[i])
			)
				return;
			if (!cur.autoAttachActive) {
				const ok = await cdpSendSession(tabId, sessionId, "Target.setAutoAttach", IFRAME_AUTO_ATTACH).then(
					() => true,
					() => false,
				);
				if (ok) cur.autoAttachActive = true;
			}
			if (forceReplay) {
				const disabled = await cdpSendSession(tabId, sessionId, "Runtime.disable").then(
					() => true,
					() => false,
				);
				if (disabled) cur.runtimeActive = false;
				consoleBuffers.get(tabId)?.startReplay(Date.now(), true, cur.targetId);
				const enabled = await cdpSendSession(tabId, sessionId, "Runtime.enable").then(
					() => true,
					() => false,
				);
				if (enabled) cur.runtimeActive = true;
			} else if (!cur.runtimeActive) {
				consoleBuffers.get(tabId)?.startReplay(Date.now(), false, cur.targetId);
				const enabled = await cdpSendSession(tabId, sessionId, "Runtime.enable").then(
					() => true,
					() => false,
				);
				if (enabled) cur.runtimeActive = true;
			}
		})
		.catch(() => undefined);
	entry.op = run;
	return run;
}

/** Reconcile all tracked OOPIF sessions top-down (parents before children), including newly attached grandchildren. */
async function reconcileAllIframes(tabId: number, forceReplay: boolean): Promise<void> {
	if (!activeConsoleTabs.has(tabId) || !consoleBuffers.has(tabId) || !consoleFrameAllow.has(tabId)) return;
	const visited = new Set<string>();
	for (let pass = 0; pass < 6; pass++) {
		const map = iframeSessions.get(tabId);
		if (!map) break;
		const pending = [...map.keys()]
			.filter((sid) => !visited.has(sid))
			.sort((a, b) => iframeDepth(map, a) - iframeDepth(map, b));
		if (pending.length === 0) break;
		for (const sid of pending) {
			visited.add(sid);
			await reconcileIframeSession(tabId, sid, forceReplay);
		}
	}
}

/** Reconcile one session and all of its descendants top-down (after a navigation changes its URL). */
async function reconcileSubtree(tabId: number, rootSessionId: string, forceReplay: boolean): Promise<void> {
	const map = iframeSessions.get(tabId);
	if (!map) return;
	const subtree = new Set<string>([rootSessionId]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const [sid, entry] of map) {
			if (!subtree.has(sid) && entry.parentSessionId && subtree.has(entry.parentSessionId)) {
				subtree.add(sid);
				grew = true;
			}
		}
	}
	const ordered = [...subtree].sort((a, b) => iframeDepth(map, a) - iframeDepth(map, b));
	for (const sid of ordered) {
		await reconcileIframeSession(tabId, sid, forceReplay);
	}
}

function recordConsoleEvent(
	tabId: number,
	sessionId: string | undefined,
	base: { level: string; text: string; timestamp: number; contextId?: number },
): void {
	const buf = consoleBuffers.get(tabId);
	if (!buf) return;
	if (!sessionId) {
		buf.add(base);
		return;
	}
	const entry = iframeSessions.get(tabId)?.get(sessionId);
	const chain = getIframeUrlChain(tabId, sessionId);
	if (!entry || !chain || !chain.every((u) => isWebFrameUrl(u))) return;
	buf.add({
		...base,
		targetId: entry.targetId,
		frameUrl: chain[0],
		...(chain.length > 1 ? { ancestorUrls: chain.slice(1) } : {}),
	});
}

function installCaptureListener(): void {
	if (captureListenerOn === chrome.debugger) return;
	captureListenerOn = chrome.debugger;
	chrome.debugger.onEvent.addListener((source, method, params) => {
		const tabId = source.tabId;
		if (tabId === undefined) return;
		const p = (params ?? {}) as Record<string, unknown>;
		const sessionId = (source as { sessionId?: string }).sessionId;
		if (method === "Target.attachedToTarget") {
			const info = p.targetInfo as { targetId?: string; type?: string; url?: string } | undefined;
			const childSession = typeof p.sessionId === "string" ? p.sessionId : undefined;
			if (info?.type !== "iframe" || !childSession || !info.targetId) return;
			const map = iframeSessions.get(tabId) ?? new Map<string, IframeSession>();
			iframeSessions.set(tabId, map);
			// Ignore duplicate delivery of the exact same sessionId.
			if (map.has(childSession)) return;
			// If Chromium attached a replacement sessionId for the same targetId before detaching the old one,
			// supersede the old entry so its subsequent Target.detachedFromTarget cannot wipe the live session.
			for (const [oldSid, existing] of map) {
				if (existing.targetId === info.targetId) {
					map.delete(oldSid);
					for (const child of map.values()) {
						if (child.parentSessionId === oldSid) child.parentSessionId = childSession;
					}
					break;
				}
			}
			const url = info.url ?? "";
			const entry: IframeSession = {
				targetId: info.targetId,
				url,
				parentSessionId: sessionId,
				autoAttachActive: false,
				runtimeActive: false,
				op: Promise.resolve(),
			};
			map.set(childSession, entry);
			// Page.enable keeps live frameNavigated URLs and frame-owned dialogs (PageDialog.sessionId) working.
			void cdpSendSession(tabId, childSession, "Page.enable").catch(() => undefined);
			if (activeConsoleTabs.has(tabId) && consoleBuffers.has(tabId) && consoleFrameAllow.has(tabId)) {
				void reconcileIframeSession(tabId, childSession, false);
			} else {
				// frames.ts discovery without active console capture: allow nested frame announcements.
				void cdpSendSession(tabId, childSession, "Target.setAutoAttach", IFRAME_AUTO_ATTACH).then(
					() => {
						if (iframeSessions.get(tabId)?.get(childSession) === entry) entry.autoAttachActive = true;
					},
					() => undefined,
				);
			}
			return;
		}
		if (method === "Target.detachedFromTarget") {
			const childSession = typeof p.sessionId === "string" ? p.sessionId : undefined;
			if (childSession) removeIframeSubtree(tabId, childSession);
			return;
		}
		if (method === "Page.frameNavigated" && sessionId) {
			const frame = p.frame as { id?: string; url?: string } | undefined;
			const entry = iframeSessions.get(tabId)?.get(sessionId);
			// In Chromium CDP, an OOPIF's local root frame has frame.id === targetId (and carries parentId).
			if (entry && frame?.id === entry.targetId && typeof frame.url === "string") {
				entry.url = frame.url;
				if (activeConsoleTabs.has(tabId) && consoleBuffers.has(tabId) && consoleFrameAllow.has(tabId)) {
					void reconcileSubtree(tabId, sessionId, false);
				}
			}
			return;
		}
		if (method === "Runtime.consoleAPICalled") {
			const args = (p.args as Array<{ value?: unknown; description?: string }>) ?? [];
			const text = args.map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? ""))).join(" ");
			recordConsoleEvent(tabId, sessionId, {
				level: String(p.type ?? "log"),
				text,
				timestamp: typeof p.timestamp === "number" ? p.timestamp : Date.now(),
				contextId: typeof p.executionContextId === "number" ? p.executionContextId : undefined,
			});
			return;
		}
		if (method === "Runtime.exceptionThrown") {
			const details = p.exceptionDetails as
				| { text?: string; exception?: { description?: string }; executionContextId?: number }
				| undefined;
			recordConsoleEvent(tabId, sessionId, {
				level: "error",
				text: details?.exception?.description ?? details?.text ?? "Uncaught exception",
				timestamp: typeof p.timestamp === "number" ? p.timestamp : Date.now(),
				contextId: details?.executionContextId,
			});
			return;
		}
		// A frame's own session (frames.ts) detaching or crashing is that frame's, not the tab's.
		if (sessionId) return;
		if (method === "Inspector.detached") {
			noteCaptureStopped(tabId, `the page's inspector detached (${String(p.reason ?? "unknown reason")})`);
		} else if (method === "Inspector.targetCrashed") {
			noteCaptureStopped(tabId, "the page crashed");
		} else if (method === "Network.requestWillBeSent") {
			const buf = networkBuffers.get(tabId);
			if (!buf) return;
			const request = p.request as { method: string; url: string };
			buf.set(String(p.requestId), {
				requestId: String(p.requestId),
				method: request.method,
				url: request.url,
				type: typeof p.type === "string" ? p.type : undefined,
				requestType: headerValue((p.request as { headers?: Record<string, string> }).headers, "content-type"),
				documentURL: typeof p.documentURL === "string" ? p.documentURL : undefined,
				timestamp: Date.now(),
			});
			if (buf.size > MAX_ENTRIES) buf.delete(buf.keys().next().value as string);
		} else if (method === "Network.responseReceived") {
			const entry = networkBuffers.get(tabId)?.get(String(p.requestId));
			if (!entry) return;
			const response = p.response as { status: number; mimeType: string; headers?: Record<string, string> };
			entry.status = response.status;
			entry.mimeType = response.mimeType;
		} else if (method === "Network.loadingFinished") {
			const entry = networkBuffers.get(tabId)?.get(String(p.requestId));
			if (entry) entry.finished = true;
		} else if (method === "Network.loadingFailed") {
			const entry = networkBuffers.get(tabId)?.get(String(p.requestId));
			if (entry) entry.failed = String(p.errorText ?? "failed");
		}
	});
	chrome.tabs.onRemoved.addListener((tabId) => {
		consoleBuffers.delete(tabId);
		activeConsoleTabs.delete(tabId);
		consoleFrameAllow.delete(tabId);
		networkBuffers.delete(tabId);
		iframeSessions.delete(tabId);
		primedIframeTabs.delete(tabId);
		primingIframeTabs.delete(tabId);
		pendingGaps.delete(tabId);
		void forgetCaptureMarker(tabId);
	});
}

/** Install the debugger listeners at worker start: an event that wakes a stopped worker is dropped without them. */
export function installCdpListeners(): void {
	installListeners();
	installCaptureListener();
}

// ---- When capture stops --------------------------------------------------------------
//
// Console and network capture lives in the debugging session of the tab: it ends when the
// debugger detaches (the user closed the infobar, DevTools took over, the page's target was
// replaced or crashed, Local Studio released it), and it is lost when the worker restarts. None of
// that is an error for the next call, and the buffers still hold what came before, so a read
// would look live. Each ending is recorded here; the next read says so, attaches again and
// starts capturing again.

type CaptureKind = "console" | "network";

interface CaptureGap {
	/** When it stopped, in ms; 0 when only "after capture began" is known (a worker restart). */
	at: number;
	reason: string;
}

/** Endings not yet reported, by tab. They apply to both kinds; each kind reports them once. */
const pendingGaps = new Map<number, { console: CaptureGap[]; network: CaptureGap[] }>();

/** What a read says when capture had stopped: the gaps, when capture resumed and what that means. */
export interface CaptureReport {
	stopped: Array<{ at: string | null; reason: string }>;
	resumedAt: string;
	note: string;
}

function describeDetach(reason: string): string {
	switch (reason) {
		case "canceled_by_user":
			return "the debugger was cancelled (its infobar was closed or Cancel was pressed)";
		case "target_closed":
			return "the page's target was closed or replaced (the tab crashed, was discarded or moved to a new process)";
		case "replaced_with_devtools":
			return "DevTools was opened on the tab and took the debugger over";
		default:
			return `the browser detached the debugger (${reason})`;
	}
}

/** Called when a tab's debugging session ended (its domains are off in the next one). */
const sessionEndWatchers = new Set<(tabId: number) => void>();
export function onDebuggerSessionEnd(fn: (tabId: number) => void): void {
	sessionEndWatchers.add(fn);
}

/** Record that capture on this tab ended just now, for each kind that was on. */
function noteCaptureStopped(tabId: number, reason: string): void {
	activeConsoleTabs.delete(tabId);
	consoleFrameAllow.delete(tabId);
	iframeSessions.delete(tabId);
	primedIframeTabs.delete(tabId);
	primingIframeTabs.delete(tabId);
	for (const fn of sessionEndWatchers) fn(tabId);
	const gap: CaptureGap = { at: Date.now(), reason };
	const kinds: CaptureKind[] = [];
	if (consoleBuffers.has(tabId)) kinds.push("console");
	if (networkBuffers.has(tabId)) kinds.push("network");
	if (kinds.length === 0) return;
	const pending = pendingGaps.get(tabId) ?? { console: [], network: [] };
	for (const kind of kinds) {
		// One ending can announce itself twice (our own detach, then the browser's event): one gap.
		const list = pending[kind];
		if (list.length === 0 || gap.at - list[list.length - 1].at > 2000) list.push(gap);
	}
	pendingGaps.set(tabId, pending);
}

/** One session-storage key per tab and kind: concurrent starts on different tabs cannot overwrite each other. */
const markerKey = (tabId: number, kind: CaptureKind) => `capture_tab:${tabId}:${kind}`;

async function readCaptureMarker(tabId: number, kind: CaptureKind): Promise<number | undefined> {
	try {
		const key = markerKey(tabId, kind);
		const since = (await chrome.storage.session.get(key))[key];
		return typeof since === "number" ? since : undefined;
	} catch {
		return undefined;
	}
}

/** Survives a worker restart (the in-memory buffers do not), so a restart is not mistaken for a first call. */
async function writeCaptureMarker(tabId: number, kind: CaptureKind, since: number): Promise<void> {
	try {
		await chrome.storage.session.set({ [markerKey(tabId, kind)]: since });
	} catch {
		/* session storage unavailable: a restart goes unnoticed */
	}
}

async function forgetCaptureMarker(tabId: number): Promise<void> {
	try {
		await chrome.storage.session.remove([markerKey(tabId, "console"), markerKey(tabId, "network")]);
	} catch {
		/* nothing to forget */
	}
}

/**
 * Make sure console or network capture is running on the tab, and say what was lost if it had
 * stopped. The first call starts capture and returns nothing. Later, it returns a report when
 * capture ended since the last read of this kind (a detach, a crash, a worker restart); it has
 * attached again and turned capture back on by then, so what follows is live.
 */
export async function ensureCapture(
	tabId: number,
	kind: CaptureKind,
	allowFrame?: ConsoleFrameAllow,
): Promise<CaptureReport | undefined> {
	installCdpListeners();
	const buffers = kind === "console" ? consoleBuffers : networkBuffers;
	const gaps: CaptureGap[] = [];
	const known = buffers.has(tabId);
	if (!known) {
		const since = await readCaptureMarker(tabId, kind);
		if (since !== undefined)
			gaps.push({
				at: 0,
				reason: `the extension's background worker restarted after capture began at ${new Date(since).toISOString()}; what the page logged since is missing`,
			});
		if (kind === "console") consoleBuffers.set(tabId, new ConsoleBuffer());
		else networkBuffers.set(tabId, new Map());
	} else {
		// A detach nobody announced: the debugger is gone but no event said so. It ended both kinds of
		// capture on the tab, so record it for both (the other kind's next read reports it too, even
		// though this read attaches again), and drop what we believed about the attachment so
		// ensureAttached below really attaches.
		if (
			(pendingGaps.get(tabId)?.[kind].length ?? 0) === 0 &&
			!(attachedTabs.has(tabId) && (await debuggerAttachedNow(tabId)))
		) {
			noteCaptureStopped(tabId, "the debugger was no longer attached and nothing said when it detached");
			attachedTabs.delete(tabId);
			viewportTabs.delete(tabId);
		}
		gaps.push(...(pendingGaps.get(tabId)?.[kind] ?? []));
	}
	const pendingForTab = pendingGaps.get(tabId);
	if (pendingForTab) pendingForTab[kind] = [];
	if (known && gaps.length === 0) {
		if (kind === "console" && allowFrame && activeConsoleTabs.has(tabId)) {
			consoleFrameAllow.set(tabId, allowFrame);
			await primeIframeAutoAttach(tabId).catch(() => undefined);
			await reconcileAllIframes(tabId, false);
		}
		return undefined;
	}
	// Attach again if needed (this throws, saying why, when the user cancelled the debugger),
	// then turn the domain on in the fresh debugging session.
	try {
		await ensureAttached(tabId);
		await sendRaw(tabId, "Inspector.enable").catch(() => undefined);
		if (kind === "network") await send(tabId, "Network.enable");
		else {
			// Runtime.enable replays the page's console history. What is stamped before now is history;
			// after a gap (a detach, a worker restart) the entries it adds are marked replayed.
			consoleBuffers.get(tabId)?.startReplay(Date.now(), known || gaps.length > 0);
			// A debugging session can outlive what we knew (a worker restart, a navigation under a call):
			// Runtime still on there would not replay. Off and on makes the browser send its history.
			if (gaps.length > 0) await sendRaw(tabId, "Runtime.disable").catch(() => undefined);
			await send(tabId, "Runtime.enable");
			activeConsoleTabs.add(tabId);
			if (allowFrame) consoleFrameAllow.set(tabId, allowFrame);
			// Auto-attach out-of-process iframes (shared with frames.ts) and reconcile top-down only when a
			// frame policy is registered so pre-existing cross-origin iframe logs replay before returning.
			if (consoleFrameAllow.has(tabId)) {
				await primeIframeAutoAttach(tabId).catch(() => undefined);
				await reconcileAllIframes(tabId, gaps.length > 0);
			}
		}
	} catch (err) {
		// Not capturing: keep what was reported, so the next read tries again and says it.
		if (kind === "console") activeConsoleTabs.delete(tabId);
		if (!known) {
			buffers.delete(tabId);
			if (kind === "console") consoleFrameAllow.delete(tabId);
		} else if (gaps.length) {
			const pending = pendingGaps.get(tabId) ?? { console: [], network: [] };
			pending[kind].unshift(...gaps);
			pendingGaps.set(tabId, pending);
		}
		throw err;
	}
	const resumed = Date.now();
	await writeCaptureMarker(tabId, kind, resumed);
	if (gaps.length === 0) return undefined;
	return {
		stopped: gaps.map((g) => ({ at: g.at ? new Date(g.at).toISOString() : null, reason: g.reason })),
		resumedAt: new Date(resumed).toISOString(),
		note: `${kind === "console" ? "Console" : "Network"} capture had stopped; it is on again from resumedAt. ${kind === "console" ? "The browser replays the page's console history when capture resumes, so messages logged meanwhile on the same page are there (marked replayed; the timestamp is when the page logged it); those from a page you have since left, or from before a crash, are missing." : "Requests made while it was off are missing."} Entries older than the gap are from before it stopped.`,
	};
}

/** Start buffering console output for a tab (no-op if already on), reconciling OOPIFs against `allowFrame`. */
export async function enableConsoleCapture(
	tabId: number,
	allowFrame?: ConsoleFrameAllow,
): Promise<CaptureReport | undefined> {
	return ensureCapture(tabId, "console", allowFrame);
}

/** Read top-document console entries without a frame policy (fails closed on framed entries). */
export function readConsole(tabId: number, clear = false): ConsoleEntry[] {
	return consoleBuffers.get(tabId)?.read(clear, Date.now(), false) ?? [];
}

/** Read console entries, filtering framed entries across their URL and ancestor chain via `allowFrame`. */
export async function readConsoleFiltered(
	tabId: number,
	clear: boolean,
	allowFrame: ConsoleFrameAllow,
): Promise<ConsoleEntry[]> {
	const buf = consoleBuffers.get(tabId);
	if (!buf) return [];
	return buf.readFiltered(clear, Date.now(), allowFrame);
}

export async function enableNetworkCapture(tabId: number): Promise<CaptureReport | undefined> {
	return ensureCapture(tabId, "network");
}

/**
 * Capture for a tab Local Studio just opened, started before its first page loads. Returns why it
 * could not start (both kinds are tried), or undefined.
 */
export async function startCapture(tabId: number): Promise<string | undefined> {
	const failures: string[] = [];
	for (const kind of ["console", "network"] as const) {
		try {
			await ensureCapture(tabId, kind);
		} catch (err) {
			failures.push(`${kind}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return failures.length ? failures.join("; ") : undefined;
}

/** One captured request in full: its entry, the request body's shape and a JSON response, capped. */
export interface NetworkDetail extends NetworkEntry {
	/** Keys and value types of what was sent, never the values (mask-body.ts). */
	requestShape?: string;
	/** The complete response, masked, when it fits; otherwise responseShape. */
	responseBody?: string;
	/** Keys and value types of a JSON response too long to show whole. */
	responseShape?: string;
	/** Why there is no body: still loading, evicted, binary, ... */
	bodyNote?: string;
}

const MAX_RESPONSE_BODY = 20000;
const MAX_REQUEST_SHAPE = 4000;
/** Largest response read and masked; a bigger one isn't shown (a cut body isn't complete JSON). */
const BODY_CEILING = 2_000_000;
const JSON_TYPE = /^application\/(?:json|[\w.+-]*\+json)\b/i;

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return String(v);
	return undefined;
}

function originOf(url: string | undefined): string | undefined {
	try {
		return url ? new URL(url).origin : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The page could read this response itself: the request went to the same origin as the tab's
 * page, from a document of that origin. A cross-origin response is out: even with
 * Access-Control-Allow-Origin a credentialed no-cors fetch stays opaque to the page, and the
 * capture can't tell the modes apart. Cross-origin API data is still one run_js fetch away,
 * where the browser enforces CORS itself.
 */
export function pageCouldRead(entry: Pick<NetworkEntry, "url" | "documentURL">, pageUrl: string | undefined): boolean {
	const page = originOf(pageUrl);
	if (!page) return false;
	return originOf(entry.url) === page && (entry.documentURL === undefined || originOf(entry.documentURL) === page);
}

function decodeBody(body: string, base64: boolean): string {
	if (!base64) return body;
	const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
	return new TextDecoder().decode(bytes);
}

/**
 * One request in detail: what was sent, as its shape only, and the response when it is complete
 * JSON the page itself could read, credentials masked in place (src/browser/mask-body.ts).
 */
export async function readNetworkDetail(tabId: number, requestId: string): Promise<NetworkDetail> {
	const entry = networkBuffers.get(tabId)?.get(requestId);
	if (!entry)
		throw new Error(
			`No captured request ${requestId}. Call read_network for the current list (capture starts on the first call).`,
		);
	const detail: NetworkDetail = { ...entry, ...maskedUrls(entry) };
	const pageUrl = (await chrome.tabs.get(tabId)).url;
	if (!pageCouldRead(entry, pageUrl)) {
		detail.bodyNote =
			"Another origin's response: its body isn't shown. Fetch it with run_js (CORS applies, as for the page) or navigate to its URL.";
		return detail;
	}
	try {
		const post = await cdpSend<{ postData: string }>(tabId, "Network.getRequestPostData", { requestId });
		detail.requestShape = cap(bodyShape(post.postData.slice(0, BODY_CEILING), entry.requestType), MAX_REQUEST_SHAPE);
	} catch {
		/* no request body */
	}
	if (entry.failed) detail.bodyNote = `The request failed: ${entry.failed}`;
	else if (entry.status === undefined) detail.bodyNote = "No response yet; wait and call again.";
	else if (!entry.finished) detail.bodyNote = "Still loading (a streaming or large response); wait and call again.";
	else if (!entry.mimeType || !JSON_TYPE.test(entry.mimeType))
		detail.bodyNote = `Only JSON responses are shown; this one is ${entry.mimeType || "untyped"}. Read the page with get_page_text or get_page_html, or fetch it with run_js.`;
	else {
		try {
			const body = await cdpSend<{ body: string; base64Encoded: boolean }>(tabId, "Network.getResponseBody", {
				requestId,
			});
			const text = decodeBody(body.body, body.base64Encoded);
			const masked = text.length <= BODY_CEILING ? maskJsonResponse(text) : undefined;
			if (masked === undefined)
				detail.bodyNote =
					text.length > BODY_CEILING
						? `The response is ${Math.round(text.length / 1e6)} MB, over the 2 MB this reads; fetch it with run_js.`
						: "The response isn't complete JSON, so it isn't shown; fetch it with run_js.";
			else if (masked.length <= MAX_RESPONSE_BODY) detail.responseBody = masked;
			else {
				// A cut-off fragment isn't the complete JSON promised: the shape, and where the rest is.
				detail.responseShape = cap(bodyShape(masked, "application/json"), MAX_REQUEST_SHAPE);
				detail.bodyNote = `The JSON response is ${masked.length} characters, more than the ${MAX_RESPONSE_BODY} shown; its shape is below. Fetch the values you need with run_js.`;
			}
		} catch {
			detail.bodyNote =
				"The browser no longer has this response body (it keeps recent ones only). Reload and read again.";
		}
	}
	return detail;
}

/** Query strings and fragments can carry tokens (?token=..., #token=...): masked for every reader. */
function maskedUrls(entry: NetworkEntry): Pick<NetworkEntry, "url" | "documentURL"> {
	return { url: maskUrl(entry.url), documentURL: entry.documentURL && maskUrl(entry.documentURL) };
}

function cap(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}… (cut at ${max} characters)` : text;
}

/** Whether read_network has turned capture on for this tab. */
export function networkCapturing(tabId: number): boolean {
	// Stopped and not yet reported is not capturing: what is buffered is from before.
	return networkBuffers.has(tabId) && (pendingGaps.get(tabId)?.network.length ?? 0) === 0;
}

export function readNetwork(tabId: number, clear = false): NetworkEntry[] {
	const buf = networkBuffers.get(tabId);
	if (!buf) return [];
	const out = [...buf.values()].map((e) => ({ ...e, ...maskedUrls(e) }));
	if (clear) buf.clear();
	return out;
}

// ---- Screencast --------------------------------------------------------------

export interface ScreencastOptions {
	format?: "jpeg" | "png";
	quality?: number;
	/** Device pixels; the frame is scaled down to fit inside both. */
	maxWidth?: number;
	maxHeight?: number;
	/** Upper bound on frames delivered per second; the ack is held back to meet it. */
	maxFps?: number;
	/** Main-world script run in every new document for as long as the cast lasts. */
	initScript?: string;
}

export interface ScreencastFrame {
	data: string;
	metadata: Record<string, unknown>;
}

interface Screencast {
	owner: string;
	sink: (frame: ScreencastFrame) => void;
	/** Told when the cast ends without being asked to (debugger detached, tab closed). */
	ended?: (reason: string) => void;
	minGapMs: number;
	lastAckAt: number;
	scriptId?: string;
}

/** Live casts by tab. A cast belongs to the client that started it; one per tab. */
const screencasts = new Map<number, Screencast>();
let screencastListenerInstalled = false;

function installScreencastListener(): void {
	if (screencastListenerInstalled) return;
	screencastListenerInstalled = true;
	chrome.debugger.onEvent.addListener((source, method, params) => {
		if (method !== "Page.screencastFrame" || source.tabId === undefined) return;
		const tabId = source.tabId;
		const cast = screencasts.get(tabId);
		const p = params as { data: string; metadata: Record<string, unknown>; sessionId: number };
		// The frame keeper's own cast: nobody reads its frames, and without an ack Chrome sends no more of them while the
		// page goes on drawing.
		if (!cast && drawing.has(tabId)) return;
		if (cast) cast.sink({ data: p.data, metadata: p.metadata });
		// Chrome sends the next frame only after this ack, so holding it is the frame-rate cap.
		const wait = cast ? Math.max(0, cast.lastAckAt + cast.minGapMs - Date.now()) : 0;
		setTimeout(() => {
			if (cast) cast.lastAckAt = Date.now();
			sendRaw(tabId, "Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => undefined);
		}, wait);
	});
	chrome.debugger.onDetach.addListener((source, reason) => {
		if (source.tabId === undefined) return;
		forgetDrawing(source.tabId);
		const cast = screencasts.get(source.tabId);
		screencasts.delete(source.tabId);
		if (cast) void cover?.conceal(source.tabId, "cast", false).catch(() => undefined);
		cast?.ended?.(`debugger detached: ${reason}`);
	});
	chrome.tabs.onRemoved.addListener((tabId) => {
		forgetDrawing(tabId);
		const cast = screencasts.get(tabId);
		screencasts.delete(tabId);
		cast?.ended?.("tab closed");
	});
}

/** Who is casting this tab right now (the owner given to startScreencast), if anyone. */
export function screencastOwner(tabId: number): string | undefined {
	return screencasts.get(tabId)?.owner;
}

/** Stream compositor frames of a tab, visible or not, to `sink` until stopped. */
export async function startScreencast(
	tabId: number,
	owner: string,
	options: ScreencastOptions,
	sink: (frame: ScreencastFrame) => void,
	ended?: (reason: string) => void,
): Promise<void> {
	installScreencastListener();
	await ensureAttached(tabId);
	if (screencasts.has(tabId)) await stopScreencast(tabId);
	const cast: Screencast = {
		owner,
		sink,
		ended,
		minGapMs: 1000 / Math.max(1, Math.min(60, options.maxFps ?? 30)),
		lastAckAt: 0,
	};
	screencasts.set(tabId, cast);
	await cover?.conceal(tabId, "cast", true).catch(() => undefined);
	await send(tabId, "Page.enable");
	if (options.initScript) {
		const { identifier } = await send<{ identifier: string }>(tabId, "Page.addScriptToEvaluateOnNewDocument", {
			source: options.initScript,
		});
		cast.scriptId = identifier;
		await send(tabId, "Runtime.evaluate", { expression: options.initScript }).catch(() => undefined);
	}
	const format = options.format ?? "jpeg";
	const start = () =>
		send(tabId, "Page.startScreencast", {
			format,
			...(format === "jpeg" ? { quality: options.quality ?? 80 } : {}),
			...(options.maxWidth ? { maxWidth: options.maxWidth } : {}),
			...(options.maxHeight ? { maxHeight: options.maxHeight } : {}),
			everyNthFrame: 1,
		});
	// The frame keeper's 1x1 cast (D62) gives way: Chrome runs one cast per tab, and this one draws the tab too.
	const keeper = drawing.has(tabId);
	forgetDrawing(tabId);
	if (keeper) await sendRaw(tabId, "Page.stopScreencast").catch(() => undefined);
	try {
		await start();
	} catch (err) {
		// A keeper's cast still on its way when this one asked: stop it and ask once more.
		if (!/already active/i.test(String(err instanceof Error ? err.message : err))) throw err;
		await sendRaw(tabId, "Page.stopScreencast").catch(() => undefined);
		await start();
	}
}

export async function stopScreencast(tabId: number): Promise<boolean> {
	const cast = screencasts.get(tabId);
	if (!cast) return false;
	screencasts.delete(tabId);
	// Stopping the cast stops the keeper's too: the next action starts a new one.
	forgetDrawing(tabId);
	void cover?.conceal(tabId, "cast", false).catch(() => undefined);
	await sendRaw(tabId, "Page.stopScreencast").catch(() => undefined);
	if (cast.scriptId)
		await sendRaw(tabId, "Page.removeScriptToEvaluateOnNewDocument", { identifier: cast.scriptId }).catch(
			() => undefined,
		);
	return true;
}

// ---- Frame keeper (D62) -----------------------------------------------------
//
// A tab out of sight draws no frames, and after a click or a key Chromium holds the page's tasks until the next frame
// or 50 ms (DeferRendererTasksAfterInput, kDiscreteInputResponseDeadline), so every input action waited those 50 ms
// before it could see what the page did. A screencast makes the browser draw the tab while it lasts, seen or not. While
// an agent acts in a tab, Local Studio keeps a 1x1 one going that nobody reads; it ends KEEP_DRAWING_MS after the last
// action, so an idle agent tab draws nothing, as before. A live view or recording (startScreencast) already draws, and
// takes the tab's one cast over from the keeper when it starts.

/** How long a tab keeps drawing after the last action that asked for it. Longer than an action's settle cap. */
export const KEEP_DRAWING_MS = 3000;
/** Tabs the keeper draws, each with the timer that ends it. */
const drawing = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Keep the tab drawing for the next KEEP_DRAWING_MS: call before an input goes out. The first call sends the cast;
 * later ones only push its end back. Best effort: a tab the debugger can't reach is left as it is.
 */
export async function keepDrawing(tabId: number): Promise<void> {
	installScreencastListener();
	const timer = drawing.get(tabId);
	armDrawing(tabId);
	if (timer !== undefined) {
		clearTimeout(timer);
		return;
	}
	if (screencasts.has(tabId)) return;
	try {
		await send(tabId, "Page.startScreencast", {
			format: "jpeg",
			quality: 0,
			maxWidth: 1,
			maxHeight: 1,
			everyNthFrame: 1,
		});
		// A start that had to attach again went through forgetAttachment, which dropped the entry: the cast it
		// started still needs its stop timer.
		if (!drawing.has(tabId) && !screencasts.has(tabId)) armDrawing(tabId);
	} catch {
		// No cast is running. An action that came in meanwhile saw the entry and sent nothing, so drop it whoever
		// set it: the next action starts the cast.
		forgetDrawing(tabId);
	}
}

/** Set the keeper's stop timer for a tab, KEEP_DRAWING_MS from now. */
function armDrawing(tabId: number): void {
	const next = setTimeout(() => {
		if (drawing.get(tabId) !== next) return;
		drawing.delete(tabId);
		if (!screencasts.has(tabId)) void sendRaw(tabId, "Page.stopScreencast").catch(() => undefined);
	}, KEEP_DRAWING_MS);
	drawing.set(tabId, next);
}

/** The keeper's cast is gone with the debugging session, the tab or a cast that replaced it. */
function forgetDrawing(tabId: number): void {
	clearTimeout(drawing.get(tabId));
	drawing.delete(tabId);
}

/** Stop every cast a client started; its frames would have nowhere to go. */
export async function stopScreencastsOwnedBy(owner: string | undefined): Promise<void> {
	for (const [tabId, cast] of [...screencasts]) {
		if (owner === undefined || cast.owner === owner) await stopScreencast(tabId);
	}
}
