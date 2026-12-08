import assert from "node:assert/strict";
import test from "node:test";
import { installFakeChrome } from "./fake-chrome.mjs";

const loadSession = (ctx) => import(`../src/browser/session.ts?ctx=${ctx}-${Math.random()}`);
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
let nextTabBlock = 1000;
const freshFake = () => {
	nextTabBlock += 1000;
	return installFakeChrome({ firstTabId: nextTabBlock });
};

test("concurrent createTab calls produce one tab group with all tabs and zero false userTook notices", async () => {
	for (let run = 0; run < 8; run++) {
		const fake = freshFake();
		const { BrowserSession, takeNotices } = await import("../src/browser/session.ts");
		const { startGroupGestures } = await import(`../src/browser/group-gestures.ts?ctx=${Math.random()}`);
		startGroupGestures();
		const s = await BrowserSession.open(`bridge-claude-conc-${run}`, "claude", 1);
		const created = await Promise.all([
			s.createTab("https://example.com/1"),
			s.createTab("https://example.com/2"),
			s.createTab("https://example.com/3"),
			s.createTab("https://example.com/4"),
			s.createTab("https://example.com/5"),
		]);
		await settle();
		const stored = fake.table()[s.id];
		const createdGroups = fake.groupCalls.filter((c) => c.groupId === undefined);
		assert.equal(createdGroups.length, 1, `run ${run}: expected 1 group creation, got ${createdGroups.length}`);
		assert.equal(fake.allGroups().length, 1, `run ${run}: expected 1 group, got ${fake.allGroups().length}`);
		assert.notEqual(stored.groupId, undefined);
		for (const tab of created) {
			assert.ok(stored.tabIds.includes(tab.id), `run ${run}: tab ${tab.id} missing from session`);
			assert.equal(fake.groupOf(tab.id), stored.groupId, `run ${run}: tab ${tab.id} outside session group`);
		}
		// Moving a tab from another window into the session's group also produces zero false userTook notices.
		const otherWin = fake.addWindow({ type: "normal", focused: false });
		const remoteTab = fake.addTab({ url: "https://example.com/remote", windowId: otherWin });
		await s.adopt(remoteTab, false);
		await settle();
		assert.equal(fake.groupOf(remoteTab), stored.groupId);
		assert.deepEqual(await takeNotices(s.id), [], `run ${run}: false gesture notice fired during createTab/adopt`);
		await s.end({ close: true });
	}
});

test("reconcile batches multiple ungrouped tabs in the same window into one chrome.tabs.group call", async () => {
	const fake = installFakeChrome();
	const { BrowserSession } = await loadSession("batch");
	const s = await BrowserSession.open("bridge-claude-batch", "claude", 1);
	const a = fake.addTab({ url: "https://example.com/a" });
	const b = fake.addTab({ url: "https://example.com/b" });
	const c = fake.addTab({ url: "https://example.com/c" });
	const table = fake.table();
	table[s.id].tabIds.push(a, b, c);
	await chrome.storage.local.set({ browser_sessions: table });
	fake.groupCalls.length = 0;
	await s.reconcile();
	assert.equal(fake.groupCalls.length, 1, `expected 1 batched group call, got ${fake.groupCalls.length}`);
	assert.deepEqual([...fake.groupCalls[0].tabIds].sort(), [a, b, c].sort());
	const g = fake.groupOf(a);
	assert.notEqual(g, -1);
	assert.equal(fake.groupOf(b), g);
	assert.equal(fake.groupOf(c), g);
});

test("createTab inserts at the end of the existing group and preserves collapsed state", async () => {
	const fake = installFakeChrome();
	const { BrowserSession } = await loadSession("index");
	// Layout: [user0 (idx 0), agent1 (idx 1), agent2 (idx 2), user3 (idx 3), user4 (idx 4)]
	fake.addTab({ index: 0, url: "https://user.example/0", active: true });
	const s = await BrowserSession.open("bridge-claude-idx", "claude", 1);
	const a1 = fake.addTab({ index: 1, url: "https://agent.example/1" });
	const a2 = fake.addTab({ index: 2, url: "https://agent.example/2" });
	fake.addTab({ index: 3, url: "https://user.example/3" });
	fake.addTab({ index: 4, url: "https://user.example/4" });
	await s.adopt(a1, false);
	await s.adopt(a2, false);
	const groupId = s.groupId;
	assert.notEqual(groupId, undefined);
	await chrome.tabGroups.update(groupId, { collapsed: true });
	assert.equal(fake.group(groupId).collapsed, true);

	fake.createCalls.length = 0;
	const created = await s.createTab("https://agent.example/3");
	assert.equal(fake.createCalls.length, 1);
	assert.equal(fake.createCalls[0].index, 3, "new tab should spawn right after maxIndex (2) of group");
	assert.equal(fake.groupOf(created.id), groupId);
	assert.equal(fake.group(groupId).collapsed, true, "collapsed group must stay collapsed after background tab add");
});

test("isBrowserNewTabUrl matches browser new-tab pages and excludes about:blank", async () => {
	installFakeChrome();
	const { isBrowserNewTabUrl } = await loadSession("newtab-helper");
	for (const url of [
		"chrome://newtab",
		"chrome://newtab/",
		"chrome://new-tab-page",
		"chrome://new-tab-page/?source=test",
		"brave://newtab/",
		"edge://newtab",
		"vivaldi://newtab/",
		"opera://startpage",
		"about:newtab",
	]) {
		assert.equal(isBrowserNewTabUrl(url), true, `expected true for ${url}`);
	}
	for (const url of [undefined, "", "about:blank", "https://example.com/", "chrome://newtab-other"]) {
		assert.equal(isBrowserNewTabUrl(url), false, `expected false for ${url}`);
	}
});

test("user Cmd+T from an agent tab is ungrouped cleanly, keeps focus, and is never adopted or swept by reconcile", async () => {
	const fake = freshFake();
	const { BrowserSession } = await import("../src/browser/session.ts");
	const { startForegroundGuard } = await import(`../src/browser/foreground-guard.ts?ctx=${Math.random()}`);
	const { startGroupGestures } = await import(`../src/browser/group-gestures.ts?ctx=${Math.random()}`);
	startForegroundGuard();
	startGroupGestures();

	const s = await BrowserSession.open("bridge-claude-newtab", "claude", 1);
	const agentTab = (await s.createTab("https://example.com/work")).id;
	const groupId = s.groupId;
	assert.notEqual(groupId, undefined);

	// User switches to the agent's tab and presses Cmd+T: Chrome inherits openerTabId and groupId.
	await chrome.tabs.update(agentTab, { active: true });
	for (const fn of chrome.tabs.onActivated.listeners) fn({ tabId: agentTab, windowId: 1 });
	await settle(20);

	const userNewTab = fake.addTab({
		url: "chrome://newtab/",
		pendingUrl: "chrome://newtab/",
		active: true,
		openerTabId: agentTab,
		groupId,
	});
	await chrome.tabs.update(userNewTab, { active: true });
	for (const fn of chrome.tabs.onCreated.listeners) fn(fake.tab(userNewTab));
	for (const fn of chrome.tabs.onUpdated.listeners) fn(userNewTab, { groupId }, fake.tab(userNewTab));
	await settle();

	assert.equal(fake.table()[s.id].tabIds.includes(userNewTab), false, "user New Tab was adopted into agent session");
	assert.equal(fake.groupOf(userNewTab), -1, "user New Tab stayed trapped in agent group");
	assert.equal(fake.tab(userNewTab).active, true, "focus was stolen from user New Tab");

	// Even if a user New Tab sits in the group while the worker slept, reconcile must ungroup it and never adopt it.
	const strayNewTab = fake.addTab({
		url: "chrome://new-tab-page/",
		active: true,
		groupId,
	});
	await s.reconcile();
	assert.equal(fake.table()[s.id].tabIds.includes(strayNewTab), false, "reconcile swept user New Tab into session");
	assert.equal(fake.groupOf(strayNewTab), -1, "reconcile left user New Tab inside agent group");

	await s.end({ close: true });
});

test("agent about:blank and cross-window/popup popups are adopted, moved to normal window, grouped, and restore user focus", async () => {
	const fake = freshFake();
	const { BrowserSession } = await import("../src/browser/session.ts");
	const { startForegroundGuard } = await import(`../src/browser/foreground-guard.ts?ctx=${Math.random()}`);
	startForegroundGuard();

	const userTab = fake.addTab({ url: "https://mail.example/", active: true, windowId: 1 });
	for (const fn of chrome.tabs.onActivated.listeners) fn({ tabId: userTab, windowId: 1 });
	fake.focusWindow(1);
	await settle(30);

	const s = await BrowserSession.open("bridge-claude-popups", "claude", 1);
	const agentTab = (await s.createTab("https://app.example/")).id;
	const groupId = s.groupId;

	// 1. Same-window window.open("about:blank") from background agent tab
	const blankPopup = fake.addTab({ url: "about:blank", active: true, windowId: 1, openerTabId: agentTab });
	await chrome.tabs.update(blankPopup, { active: true });
	for (const fn of chrome.tabs.onActivated.listeners) fn({ tabId: blankPopup, windowId: 1 });
	for (const fn of chrome.tabs.onCreated.listeners) fn(fake.tab(blankPopup));
	await settle();

	assert.ok(fake.table()[s.id].tabIds.includes(blankPopup), "about:blank popup must be adopted");
	assert.equal(fake.groupOf(blankPopup), groupId, "about:blank popup must join agent group");
	assert.equal(fake.tab(userTab).active, true, "user active tab must be restored");

	// 2. Popup window (type: "popup") opened by background agent tab
	const popupWinId = fake.addWindow({ type: "popup", focused: true });
	fake.focusWindow(popupWinId);
	const popupWinTab = fake.addTab({ url: "about:blank", active: true, windowId: popupWinId, openerTabId: agentTab });
	for (const fn of chrome.tabs.onCreated.listeners) fn(fake.tab(popupWinTab));
	await settle();

	assert.ok(fake.table()[s.id].tabIds.includes(popupWinTab), "popup-window tab must be adopted");
	assert.equal(fake.tab(popupWinTab).windowId, 1, "popup-window tab must move to normal window");
	assert.equal(fake.groupOf(popupWinTab), groupId, "popup-window tab must join agent group");
	assert.equal(fake.window(1).focused, true, "user normal window focus must be restored");
	assert.equal(fake.tab(userTab).active, true, "user active tab must remain active");

	// 3. New normal window opened by background agent tab
	const otherNormalWinId = fake.addWindow({ type: "normal", focused: true });
	fake.focusWindow(otherNormalWinId);
	await settle(20);
	const win2Tab = fake.addTab({
		url: "https://app.example/child",
		active: true,
		windowId: otherNormalWinId,
		openerTabId: agentTab,
	});
	for (const fn of chrome.tabs.onCreated.listeners) fn(fake.tab(win2Tab));
	await settle();

	assert.ok(fake.table()[s.id].tabIds.includes(win2Tab), "cross-window tab must be adopted");
	assert.equal(fake.tab(win2Tab).windowId, 1, "cross-window tab must move to session normal window");
	assert.equal(fake.groupOf(win2Tab), groupId, "cross-window tab must join agent group");
	assert.equal(fake.window(1).focused, true, "previous normal window focus must be restored");
	assert.equal(fake.tab(userTab).active, true, "previous active tab must be restored");

	// 4. Direct adopt() of a tab sitting in a popup window moves it into the normal window and groups it
	const strayPopupWin = fake.addWindow({ type: "popup", focused: false });
	const strayPopupTab = fake.addTab({ url: "https://app.example/direct", windowId: strayPopupWin });
	await s.adopt(strayPopupTab, false);
	assert.equal(fake.tab(strayPopupTab).windowId, 1, "direct adopt must move popup tab to normal window");
	assert.equal(fake.groupOf(strayPopupTab), groupId, "direct adopt must group moved popup tab");

	await s.end({ close: true });
});

test("vanished group mid-call during groupTab recovers immediately into a fresh group", async () => {
	const fake = installFakeChrome();
	const { BrowserSession } = await loadSession("vanished");
	const s = await BrowserSession.open("bridge-claude-vanish", "claude", 1);
	await s.createTab("https://example.com/a");
	const staleGroupId = s.groupId;
	assert.notEqual(staleGroupId, undefined);

	const origGroup = chrome.tabs.group;
	let triggered = false;
	chrome.tabs.group = async (opts) => {
		if (!triggered && opts.groupId === staleGroupId) {
			triggered = true;
			fake.deleteGroup(staleGroupId);
			throw new Error(`No group with id: ${staleGroupId}`);
		}
		return origGroup(opts);
	};

	const t0 = Date.now();
	let b;
	try {
		b = await s.createTab("https://example.com/b");
	} finally {
		chrome.tabs.group = origGroup;
	}
	const elapsed = Date.now() - t0;

	assert.equal(triggered, true);
	assert.notEqual(fake.groupOf(b.id), -1, "tab must not be stranded ungrouped");
	assert.notEqual(s.groupId, staleGroupId, "session must hold the newly created group id");
	assert.equal(fake.groupOf(b.id), s.groupId);
	assert.ok(elapsed < 500, `vanished-group recovery took too long: ${elapsed}ms`);
});
