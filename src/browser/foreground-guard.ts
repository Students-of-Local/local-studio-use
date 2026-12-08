/**
 * Foreground guard, runs in the service worker.
 *
 * Pages driven in the background open popups and target=_blank links, and Chrome
 * makes those new tabs active, stealing the user's focus. When a new tab's opener
 * is a tab some session owns, hand the tab to that session's group and put the
 * user's previous tab (and window, for cross-window/popup opens) back in front.
 * Built-in browser New Tab pages (Cmd+T / "+") are never adopted and are ungrouped
 * if Chrome inherited a session's group.
 */

import {
	allOwnedTabIds,
	BrowserSession,
	isAgentTouching,
	isBrowserNewTabUrl,
	listSessions,
	sessionOwningTab,
	touchTab,
} from "./session.js";

/** Tabs already handled, so the two events that report one popup adopt it once. */
const handled = new Set<number>();
let guardLog: (line: string) => void = () => undefined;

/** Route guard decisions into the bridge's debug log. */
export function setGuardLogger(log: (line: string) => void): void {
	guardLog = log;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
		timer.unref();
	}
}

function recordNormalWindowFocus(windowId: number): void {
	if (windowId === lastFocusedNormalWindowId) return;
	if (lastFocusedNormalWindowId !== undefined) previousFocusedNormalWindowId = lastFocusedNormalWindowId;
	lastFocusedNormalWindowId = windowId;
}

/**
 * If Chrome dropped a user's New Tab (Cmd+T / "+") into a Local Studio session's group,
 * ungroup it cleanly without stealing focus or adopting it.
 */
async function ejectUserNewTabFromGroup(tab: chrome.tabs.Tab): Promise<void> {
	if (tab.id === undefined || isAgentTouching(tab.id)) return;
	const tabId = tab.id;
	const owned = await allOwnedTabIds();
	if (owned.has(tabId)) return;
	let groupId = tab.groupId;
	if (groupId === undefined || groupId === -1) {
		const fresh = await chrome.tabs.get(tabId).catch(() => undefined);
		if (!fresh || !isBrowserNewTabUrl(fresh.pendingUrl ?? fresh.url)) return;
		groupId = fresh.groupId;
	}
	if (groupId === undefined || groupId === -1) return;
	const sessions = await listSessions();
	if (!sessions.some((s) => s.groupId === groupId)) return;
	const done = touchTab(tabId, 500);
	try {
		await chrome.tabs.ungroup(tabId).catch(() => undefined);
		guardLog(`ungrouped user new tab=${tabId} from session group=${groupId}`);
	} finally {
		done();
	}
}

async function onNewTab(tabId: number, sourceTabId: number, via: string): Promise<void> {
	if (handled.has(tabId)) return;
	const owned = await allOwnedTabIds();
	if (!owned.has(sourceTabId) || owned.has(tabId)) return;
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (!tab) return;
	// User pressed Cmd+T / "+" while viewing an agent's tab: never adopt or steal focus.
	if (isBrowserNewTabUrl(tab.pendingUrl ?? tab.url)) {
		await ejectUserNewTabFromGroup(tab);
		return;
	}
	guardLog(`new tab=${tabId} from owned tab=${sourceTabId} (${via})`);
	const owner = await sessionOwningTab(sourceTabId);
	if (!owner) return;
	handled.add(tabId);
	unrefTimer(setTimeout(() => handled.delete(tabId), 60000));

	const sourceTab = await chrome.tabs.get(sourceTabId).catch(() => undefined);
	const crossWindow = sourceTab !== undefined && tab.windowId !== sourceTab.windowId;
	let restored = false;

	if (!crossWindow) {
		// Restore whatever the user had active in that window before this tab appeared, but only
		// when the agent opened it from a hidden tab. If the user is looking at the opener (they
		// clicked a link on a shared tab themselves), the new tab is theirs to see.
		const now = activeTab.get(tab.windowId);
		const userWasOn = now === tabId ? previousActiveTab.get(tab.windowId) : now;
		if (tab.active && userWasOn !== sourceTabId) {
			const previous = await chrome.tabs.query({ windowId: tab.windowId });
			// The tab active right before the popup is what the user was looking at; lastActive is
			// the fallback (it can already point at the popup, which is not owned when activated).
			const restore =
				previous.find((t) => t.id !== tabId && t.id === userWasOn) ??
				previous.find((t) => t.id !== tabId && t.id === lastActive.get(tab.windowId));
			const target = restore ?? previous.find((t) => t.id !== tabId && !owned.has(t.id ?? -1));
			if (target?.id !== undefined) {
				await chrome.tabs.update(target.id, { active: true }).catch(() => undefined);
				activeTab.set(tab.windowId, target.id);
				restored = true;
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
		return;
	}

	// Cross-window or popup-window open: move into the session's normal window and restore the
	// user's previous normal window focus when they were not looking at the opener.
	const prevWinId =
		lastFocusedNormalWindowId !== undefined && lastFocusedNormalWindowId !== tab.windowId
			? lastFocusedNormalWindowId
			: previousFocusedNormalWindowId !== undefined && previousFocusedNormalWindowId !== tab.windowId
				? previousFocusedNormalWindowId
				: undefined;
	const openerActive = activeTab.get(sourceTab.windowId);
	const openerVisible = openerActive !== undefined ? openerActive === sourceTabId : Boolean(sourceTab.active);
	const userLookingAtOpener = openerVisible && (prevWinId === undefined || prevWinId === sourceTab.windowId);

	const session = await BrowserSession.openOwnerOf(sourceTabId);
	if (!session) return;
	const shouldGroup = !session.isLoose(sourceTabId);

	if (!userLookingAtOpener) {
		const targetWinId = (await session.normalWindowId()) ?? prevWinId;
		const restoreWinId = prevWinId ?? targetWinId;
		let restoreTabId: number | undefined;
		if (restoreWinId !== undefined) {
			const prevTabs = await chrome.tabs.query({ windowId: restoreWinId }).catch(() => [] as chrome.tabs.Tab[]);
			const candidate = activeTab.get(restoreWinId) ?? lastActive.get(restoreWinId);
			const found =
				prevTabs.find((t) => t.id !== tabId && t.active) ??
				prevTabs.find((t) => t.id !== tabId && t.id === candidate) ??
				prevTabs.find((t) => t.id !== tabId && t.id === lastActive.get(restoreWinId)) ??
				prevTabs.find((t) => t.id !== tabId && !owned.has(t.id ?? -1));
			restoreTabId = found?.id;
		}
		if (targetWinId !== undefined && targetWinId !== tab.windowId) {
			const done = touchTab(tabId, 500);
			try {
				await chrome.tabs.move(tabId, { windowId: targetWinId, index: -1 }).catch(() => undefined);
			} finally {
				done();
			}
		}
		await session.adopt(tabId, true, { group: shouldGroup });
		if (restoreWinId !== undefined) {
			await chrome.windows.update(restoreWinId, { focused: true }).catch(() => undefined);
			if (restoreTabId !== undefined) {
				await chrome.tabs.update(restoreTabId, { active: true }).catch(() => undefined);
				activeTab.set(restoreWinId, restoreTabId);
			}
			restored = true;
		}
	} else {
		await session.adopt(tabId, true, { group: shouldGroup });
	}
	guardLog(`popup tab=${tabId} from=${sourceTabId} -> ${session.id}${restored ? " (focus restored)" : ""}`);
}

export function startForegroundGuard(): void {
	chrome.windows
		?.getLastFocused?.({ windowTypes: ["normal"] })
		.then((win) => {
			if (win?.id !== undefined && win.type === "normal") recordNormalWindowFocus(win.id);
		})
		.catch(() => undefined);

	chrome.windows?.onFocusChanged?.addListener((windowId) => {
		const noneId = chrome.windows?.WINDOW_ID_NONE ?? -1;
		if (windowId === noneId || windowId < 0) return;
		void chrome.windows
			.get(windowId)
			.then((win) => {
				if (win.type === "normal") recordNormalWindowFocus(windowId);
			})
			.catch(() => undefined);
	});

	chrome.tabs.onCreated.addListener((tab) => {
		if (tab.id === undefined) return;
		if (isBrowserNewTabUrl(tab.pendingUrl ?? tab.url)) {
			if (
				!isAgentTouching(tab.id) &&
				(tab.openerTabId !== undefined || (tab.groupId !== undefined && tab.groupId !== -1))
			) {
				void ejectUserNewTabFromGroup(tab).catch((e) => guardLog(`guard error ${e}`));
			}
			return;
		}
		if (tab.openerTabId !== undefined)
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
}

const lastActive = new Map<number, number>();
/** Active tab per window (any tab) and the one before it, to tell who opened a new tab. */
const activeTab = new Map<number, number>();
const previousActiveTab = new Map<number, number>();
/** Most recently focused normal window and the one before it, for restoring cross-window popups. */
let lastFocusedNormalWindowId: number | undefined;
let previousFocusedNormalWindowId: number | undefined;
