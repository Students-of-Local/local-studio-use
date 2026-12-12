/**
 * Foreground guard, runs in the service worker.
 *
 * Pages driven in the background open popups and target=_blank links, and Chrome
 * makes those new tabs or popup windows active, stealing the user's focus. When a
 * new tab's opener is a tab some session owns, hand the tab to that session's group
 * and put the user's previous tab and window back in front.
 */

import { allOwnedTabIds, BrowserSession, sessionOwningTab } from "./session.js";

/** Tabs already handled, so the two events that report one popup adopt it once. */
const handled = new Set<number>();
const handledTimers = new Map<number, ReturnType<typeof setTimeout>>();
let guardLog: (line: string) => void = () => undefined;

/** Route guard decisions into the bridge's debug log. */
export function setGuardLogger(log: (line: string) => void): void {
	guardLog = log;
}

/** Clear in-memory guard tracking (for unit tests). */
export function resetForegroundGuardForTest(): void {
	for (const timer of handledTimers.values()) clearTimeout(timer);
	handledTimers.clear();
	handled.clear();
	lastActive.clear();
	activeTab.clear();
	previousActiveTab.clear();
	focusedWindowId = undefined;
	previousFocusedWindowId = undefined;
}

async function restoreWindowTab(windowId: number, avoidTabId: number, owned: Set<number>): Promise<boolean> {
	const now = activeTab.get(windowId);
	const userWasOn = now === avoidTabId ? previousActiveTab.get(windowId) : now;
	const previous = await chrome.tabs.query({ windowId }).catch(() => []);
	const restore =
		previous.find((t) => t.id !== avoidTabId && t.id === userWasOn) ??
		previous.find((t) => t.id !== avoidTabId && t.id === lastActive.get(windowId));
	const target = restore ?? previous.find((t) => t.id !== avoidTabId && !owned.has(t.id ?? -1));
	if (target?.id !== undefined) {
		await chrome.tabs.update(target.id, { active: true }).catch(() => undefined);
		return true;
	}
	return false;
}

export async function onNewTab(tabId: number, sourceTabId: number, via: string): Promise<void> {
	if (handled.has(tabId)) return;
	const owned = await allOwnedTabIds();
	if (!owned.has(sourceTabId) || owned.has(tabId)) return;
	guardLog(`new tab=${tabId} from owned tab=${sourceTabId} (${via})`);
	const owner = await sessionOwningTab(sourceTabId);
	if (!owner) return;
	handled.add(tabId);
	const timer = setTimeout(() => {
		handled.delete(tabId);
		handledTimers.delete(tabId);
	}, 60000);
	(timer as { unref?: () => void }).unref?.();
	handledTimers.set(tabId, timer);
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (!tab) return;
	const sourceTab = await chrome.tabs.get(sourceTabId).catch(() => undefined);

	// Restore whatever the user had active before this tab appeared, but only when the
	// agent opened it from a tab the user was not looking at. If the user is looking at
	// the opener (they clicked a link on a shared tab themselves), the new tab is theirs.
	let restored = false;
	if (sourceTab && tab.windowId !== sourceTab.windowId) {
		const sourceActive = activeTab.get(sourceTab.windowId);
		const userOnSource =
			sourceActive === sourceTabId &&
			(focusedWindowId === sourceTab.windowId ||
				(focusedWindowId === tab.windowId && previousFocusedWindowId === sourceTab.windowId));
		if (!userOnSource) {
			const restoreWin =
				focusedWindowId !== undefined && focusedWindowId !== tab.windowId
					? focusedWindowId
					: previousFocusedWindowId !== undefined && previousFocusedWindowId !== tab.windowId
						? previousFocusedWindowId
						: sourceTab.windowId;
			// Move the popup tab out of its stray popup window into the opener's window so the
			// popup window closes quietly and the tab joins the agent's group without stealing focus.
			await chrome.tabs.move(tabId, { windowId: sourceTab.windowId, index: -1 }).catch(() => undefined);
			if (restoreWin !== undefined) {
				await chrome.windows.update(restoreWin, { focused: true }).catch(() => undefined);
				restored = true;
			}
			if (await restoreWindowTab(sourceTab.windowId, tabId, owned)) restored = true;
		}
	} else {
		const now = activeTab.get(tab.windowId);
		const userWasOn = now === tabId ? previousActiveTab.get(tab.windowId) : now;
		if (tab.active && userWasOn !== sourceTabId) {
			restored = await restoreWindowTab(tab.windowId, tabId, owned);
		}
	}

	// Re-resolve the owner under the lock: the panel may have renamed it (first save) while
	// this ran, and opening the id read above would recreate the old record.
	const session = await BrowserSession.openOwnerOf(sourceTabId);
	if (!session) return;
	// The popup becomes the session's current tab, as the model would expect after a click. A
	// tab opened from one of the user's own tabs stays out of the group, like its opener.
	await session.adopt(tabId, true, { group: !session.isLoose(sourceTabId) });
	guardLog(`popup tab=${tabId} from=${sourceTabId} -> ${session.id}${restored ? " (focus restored)" : ""}`);
}

export function startForegroundGuard(): void {
	chrome.tabs.onCreated.addListener((tab) => {
		if (tab.id !== undefined && tab.openerTabId !== undefined)
			void onNewTab(tab.id, tab.openerTabId, "opener").catch((e) => guardLog(`guard error ${e}`));
	});
	// target=_blank implies noopener, and then Chrome may not set openerTabId; this event
	// still names the source tab.
	chrome.webNavigation.onCreatedNavigationTarget.addListener(
		(d) => void onNewTab(d.tabId, d.sourceTabId, "target").catch((e) => guardLog(`guard error ${e}`)),
	);

	// Remember the user's active tab per window so the guard can restore it.
	chrome.tabs.onActivated.addListener(async (info) => {
		const before = activeTab.get(info.windowId);
		if (before !== undefined && before !== info.tabId) previousActiveTab.set(info.windowId, before);
		activeTab.set(info.windowId, info.tabId);
		const owned = await allOwnedTabIds();
		if (!owned.has(info.tabId)) lastActive.set(info.windowId, info.tabId);
	});

	// Remember the user's focused window so cross-window popups cannot steal OS focus.
	chrome.windows?.onFocusChanged?.addListener((windowId) => {
		const none = chrome.windows?.WINDOW_ID_NONE ?? -1;
		if (windowId === none || windowId < 0) return;
		if (focusedWindowId !== undefined && focusedWindowId !== windowId) previousFocusedWindowId = focusedWindowId;
		focusedWindowId = windowId;
	});
}

const lastActive = new Map<number, number>();
/** Active tab per window (any tab) and the one before it, to tell who opened a new tab. */
const activeTab = new Map<number, number>();
const previousActiveTab = new Map<number, number>();
let focusedWindowId: number | undefined;
let previousFocusedWindowId: number | undefined;
