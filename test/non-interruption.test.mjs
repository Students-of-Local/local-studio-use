import assert from "node:assert/strict";
import { test } from "node:test";
import { installFakeChrome } from "./fake-chrome.mjs";

test("closeTab releases a shared user tab without closing it, and closes an agent-created tab", async () => {
	const fake = installFakeChrome();
	const { BrowserSession } = await import(`../src/browser/session.ts?ctx=${Math.random()}`);

	// User's own tab shared with the session (loose = true, group: false)
	const userTab = await chrome.tabs.create({ url: "https://example.com/user-work", active: true });
	const session = await BrowserSession.open("bridge-safe-close", { label: "Test", windowId: 1 });
	await session.adopt(userTab.id, true, { group: false });
	assert.equal(session.isLoose(userTab.id), true);

	const sharedOutcome = await session.closeTab(userTab.id);
	assert.deepEqual(sharedOutcome, { closed: false, released: true });
	assert.equal(fake.hasTab(userTab.id), true, "shared user tab must remain open");
	assert.equal(session.tabIds.includes(userTab.id), false, "shared user tab is released from the session");

	// Agent-created tab (not loose) closes normally
	const agentTab = await session.createTab("https://example.com/agent-tab");
	assert.equal(session.isLoose(agentTab.id), false);
	const agentOutcome = await session.closeTab(agentTab.id);
	assert.deepEqual(agentOutcome, { closed: true, released: false });
	assert.equal(fake.hasTab(agentTab.id), false, "agent-created tab is closed");
});

test("foreground guard pulls a cross-window popup into the opener window and restores the user's focus", async () => {
	installFakeChrome();
	const focusListeners = [];
	const focusedCalls = [];
	const moveCalls = [];
	chrome.windows.WINDOW_ID_NONE = -1;
	chrome.windows.onFocusChanged = {
		addListener(fn) {
			focusListeners.push(fn);
		},
	};
	chrome.windows.update = async (windowId, info) => {
		focusedCalls.push({ windowId, info });
		return { id: windowId, focused: Boolean(info.focused) };
	};
	const origMove = chrome.tabs.move;
	chrome.tabs.move = async (tabId, props) => {
		moveCalls.push({ tabId, props });
		return origMove ? origMove(tabId, props) : chrome.tabs.get(tabId);
	};

	const { BrowserSession } = await import(`../src/browser/session.ts?ctx=${Math.random()}`);
	const guard = await import(`../src/browser/foreground-guard.ts?ctx=${Math.random()}`);
	guard.resetForegroundGuardForTest();
	guard.startForegroundGuard();

	// User has userTab active in window 1, and window 2 is another browser window the user is working in.
	const userTab = await chrome.tabs.create({ url: "https://example.com/docs", windowId: 1, active: true });
	const session = await BrowserSession.open("bridge-popup-guard", { label: "Test", windowId: 1 });
	const agentTab = await session.createTab("https://example.com/app");

	// Record user working in window 1 on userTab, then switching to window 2.
	for (const fn of chrome.tabs.onActivated.listeners) await fn({ windowId: 1, tabId: userTab.id });
	for (const fn of focusListeners) fn(2);

	// Background agent tab opens a popup in a new window (windowId 99) and Chrome shifts focus to window 99.
	const popupTab = await chrome.tabs.create({ url: "https://example.com/oauth", windowId: 99, active: true });
	for (const fn of focusListeners) fn(99);

	await guard.onNewTab(popupTab.id, agentTab.id, "target");

	assert.ok(
		moveCalls.some((c) => c.tabId === popupTab.id && c.props.windowId === 1),
		"moves popup tab into the opener window",
	);
	assert.ok(
		focusedCalls.some((c) => c.windowId === 2 && c.info.focused === true),
		"restores focus to the user's window (window 2)",
	);
	assert.equal((await chrome.tabs.get(userTab.id)).active, true, "user's active tab in window 1 stays active");
	await session.refresh();
	assert.equal(session.tabIds.includes(popupTab.id), true, "popup is adopted by the agent's session");
});

test("foreground guard leaves focus alone when the user is looking at a shared opener tab", async () => {
	installFakeChrome();
	const focusListeners = [];
	const focusedCalls = [];
	const moveCalls = [];
	chrome.windows.WINDOW_ID_NONE = -1;
	chrome.windows.onFocusChanged = {
		addListener(fn) {
			focusListeners.push(fn);
		},
	};
	chrome.windows.update = async (windowId, info) => {
		focusedCalls.push({ windowId, info });
		return { id: windowId, focused: Boolean(info.focused) };
	};
	const origMove = chrome.tabs.move;
	chrome.tabs.move = async (tabId, props) => {
		moveCalls.push({ tabId, props });
		return origMove ? origMove(tabId, props) : chrome.tabs.get(tabId);
	};

	const { BrowserSession } = await import(`../src/browser/session.ts?ctx=${Math.random()}`);
	const guard = await import(`../src/browser/foreground-guard.ts?ctx=${Math.random()}`);
	guard.resetForegroundGuardForTest();
	guard.startForegroundGuard();

	const sharedTab = await chrome.tabs.create({ url: "https://example.com/shared", windowId: 1, active: true });
	const session = await BrowserSession.open("bridge-shared-opener", { label: "Test", windowId: 1 });
	await session.adopt(sharedTab.id, true, { group: false });

	for (const fn of chrome.tabs.onActivated.listeners) await fn({ windowId: 1, tabId: sharedTab.id });
	for (const fn of focusListeners) fn(1);

	const popupTab = await chrome.tabs.create({ url: "https://example.com/child", windowId: 88, active: true });
	for (const fn of focusListeners) fn(88);

	await guard.onNewTab(popupTab.id, sharedTab.id, "target");

	assert.equal(moveCalls.length, 0, "user-initiated popup window is not pulled away");
	assert.equal(focusedCalls.length, 0, "focus is not pulled back when user was on the opener");
});
