import assert from "node:assert/strict";
import test from "node:test";
import { installFakeChrome } from "./fake-chrome.mjs";

test("cross-origin iframe console logs and exceptions are captured, guarded frames are filtered, and child detach leaves tab capture alive", async () => {
	const fake = installFakeChrome();
	const ev = () => ({ listeners: [], addListener() {}, removeListener() {} });
	chrome.tabs.onActivated ??= ev();
	chrome.webNavigation.onCommitted ??= ev();

	const { handlers } = await import("../src/bridge/tools.ts");
	const tabId = fake.addTab({ url: "https://app.example/", status: "complete", title: "App" });
	const sent = [];
	const origSend = chrome.debugger.sendCommand;
	chrome.debugger.sendCommand = async (target, method, params) => {
		sent.push({ target, method, params });
		return origSend(target, method, params);
	};

	const tab = async () => chrome.tabs.get(tabId);
	const ctx = {
		isGuarded: (u) => u.startsWith("http://localhost:8787/"),
		session: {
			id: "s",
			tabIds: [tabId],
			currentTabId: tabId,
			currentTab: tab,
			setCurrent() {},
			requireCurrentTab: tab,
			attachedCurrentTab: tab,
		},
	};

	try {
		// Turn on console capture.
		await handlers["console.read"](ctx, {});
		assert.ok(
			sent.some((c) => c.method === "Target.setAutoAttach" && !c.target.sessionId),
			"enableConsoleCapture turns on Target.setAutoAttach",
		);

		const emit = (source, method, params) => {
			for (const fn of chrome.debugger.onEvent.listeners) fn(source, method, params);
		};

		// Attach three iframes: normal web iframe, guarded localhost iframe, and extension iframe.
		emit({ tabId }, "Target.attachedToTarget", {
			sessionId: "sid-widget",
			targetInfo: { targetId: "t-widget", type: "iframe", url: "https://widget.example/embed?token=secret" },
		});
		emit({ tabId }, "Target.attachedToTarget", {
			sessionId: "sid-guard",
			targetInfo: { targetId: "t-guard", type: "iframe", url: "http://localhost:8787/authorize" },
		});
		emit({ tabId }, "Target.attachedToTarget", {
			sessionId: "sid-ext",
			targetInfo: { targetId: "t-ext", type: "iframe", url: "chrome-extension://abc/panel.html" },
		});
		await new Promise((r) => setTimeout(r, 10));

		assert.ok(
			sent.some((c) => c.target.sessionId === "sid-widget" && c.method === "Runtime.enable"),
			"web iframe session gets Runtime.enable",
		);
		assert.ok(
			!sent.some((c) => c.target.sessionId === "sid-ext" && c.method === "Runtime.enable"),
			"extension iframe never gets Runtime.enable",
		);

		const now = Date.now() + 100;
		emit({ tabId }, "Runtime.consoleAPICalled", {
			type: "log",
			args: [{ value: "top log" }],
			timestamp: now,
			executionContextId: 1,
		});
		emit({ tabId, sessionId: "sid-widget" }, "Runtime.consoleAPICalled", {
			type: "warn",
			args: [{ value: "widget warning" }],
			timestamp: now + 1,
			executionContextId: 1,
		});
		emit({ tabId, sessionId: "sid-widget" }, "Runtime.exceptionThrown", {
			timestamp: now + 2,
			exceptionDetails: { exception: { description: "Error: widget boom" }, executionContextId: 1 },
		});
		emit({ tabId, sessionId: "sid-guard" }, "Runtime.consoleAPICalled", {
			type: "log",
			args: [{ value: "guarded secret" }],
			timestamp: now + 3,
			executionContextId: 1,
		});
		emit({ tabId, sessionId: "sid-ext" }, "Runtime.consoleAPICalled", {
			type: "log",
			args: [{ value: "extension internal" }],
			timestamp: now + 4,
			executionContextId: 1,
		});

		// A child session detaching must NOT trigger a capture gap on the tab.
		emit({ tabId, sessionId: "sid-widget" }, "Inspector.detached", { reason: "target_closed" });

		const res = await handlers["console.read"](ctx, {});
		assert.equal(res.capture, undefined, "child session detach did not report a tab capture gap");
		const texts = res.entries.map((e) => [e.level, e.text, e.frame]);
		assert.deepEqual(texts, [
			["log", "top log", undefined],
			["warn", "widget warning", "https://widget.example"],
			["error", "Error: widget boom", "https://widget.example"],
		]);
	} finally {
		chrome.debugger.sendCommand = origSend;
	}
});

test("Chrome Web Store URLs give a clear extension-blocked message instead of browser-internal", async () => {
	const { restrictedReason } = await import("../src/browser/cdp.ts");
	assert.match(
		restrictedReason("https://chromewebstore.google.com/detail/foo"),
		/Chrome blocks extensions on the Chrome Web Store/,
	);
	assert.match(
		restrictedReason("https://chrome.google.com/webstore/detail/foo"),
		/Chrome blocks extensions on the Chrome Web Store/,
	);
	assert.equal(restrictedReason("chrome://settings"), "browser-internal pages are protected");
});
