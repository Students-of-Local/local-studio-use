import assert from "node:assert/strict";
import { test } from "node:test";
import { installFakeChrome } from "./fake-chrome.mjs";

test("cross-origin iframe console capture awaits replay, tracks Page.frameNavigated, filters guarded ancestors, and handles file origins", async () => {
	const fake = installFakeChrome();
	const ev = () => ({ listeners: [], addListener() {}, removeListener() {} });
	chrome.tabs.onActivated ??= ev();
	chrome.webNavigation.onCommitted ??= ev();

	const { handlers } = await import("../src/bridge/tools.ts");
	const tabId = fake.addTab({ url: "https://app.example/page", status: "complete", title: "App" });
	const tab = async () => chrome.tabs.get(tabId);
	const ctx = {
		isGuarded: (u) => u.startsWith("http://127.0.0.1:41937/"),
		session: {
			id: "c-iframe-console",
			tabIds: [tabId],
			currentTabId: tabId,
			currentTab: tab,
			setCurrent() {},
			requireCurrentTab: tab,
			attachedCurrentTab: tab,
		},
	};

	const emit = (source, method, params) => {
		for (const fn of chrome.debugger.onEvent.listeners) fn(source, method, params);
	};

	const enabledSessions = [];
	const origSend = chrome.debugger.sendCommand;
	chrome.debugger.sendCommand = async (target, method, params) => {
		if (method === "Target.setAutoAttach" && params?.autoAttach && !target.sessionId) {
			// Simulate a pre-existing cross-origin iframe attached during autoAttach.
			emit({ tabId }, "Target.attachedToTarget", {
				sessionId: "sid-pre",
				targetInfo: { targetId: "t-pre", type: "iframe", url: "https://widget.example/boot?secret=123" },
			});
			// Exact duplicate delivery of the same sessionId must be ignored (no duplicate Runtime.enable).
			emit({ tabId }, "Target.attachedToTarget", {
				sessionId: "sid-pre",
				targetInfo: { targetId: "t-pre", type: "iframe", url: "https://widget.example/boot?secret=123" },
			});
		}
		if (method === "Runtime.enable" && target.sessionId) {
			enabledSessions.push(target.sessionId);
			if (target.sessionId === "sid-pre") {
				// Simulate Chrome replaying pre-existing iframe console history asynchronously during Runtime.enable.
				await new Promise((r) => setTimeout(r, 15));
				emit({ tabId, sessionId: "sid-pre" }, "Runtime.consoleAPICalled", {
					type: "log",
					args: [{ value: "pre-existing boot log" }],
					timestamp: 1000,
					executionContextId: 1,
				});
			}
		}
		if (method === "Page.getFrameTree" && target.sessionId === "sid-blank") {
			return { frameTree: { frame: { id: "f-blank", url: "about:blank" } } };
		}
		return origSend(target, method, params);
	};

	// First console.read must await sid-pre's Runtime.enable so replayed history is present immediately.
	const first = await handlers["console.read"](ctx, { tabId });
	assert.equal(
		enabledSessions.filter((s) => s === "sid-pre").length,
		1,
		"Runtime.enable sent once for sid-pre",
	);
	const pre = first.entries.find((e) => e.text === "pre-existing boot log");
	assert.ok(pre, "pre-existing iframe console replay captured on first console.read");
	assert.equal(pre.frame, "https://widget.example", "origin stripped of path and query");
	assert.equal("ancestorUrls" in pre, false, "internal ancestorUrls not leaked to caller");
	assert.equal("frameUrl" in pre, false, "internal frameUrl not leaked to caller");
	assert.equal("targetId" in pre, false, "internal targetId not leaked to caller");

	// Dynamically inserted iframe starting at about:blank, then committing via realistic Chromium Page.frameNavigated
	// (with parentId set and id === targetId). Must NOT enable Runtime while still about:blank.
	emit({ tabId }, "Target.attachedToTarget", {
		sessionId: "sid-blank",
		targetInfo: { targetId: "t-blank", type: "iframe", url: "about:blank" },
	});
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(enabledSessions.includes("sid-blank"), false, "about:blank iframe not enabled before web URL commits");
	emit({ tabId, sessionId: "sid-blank" }, "Page.frameNavigated", {
		frame: { id: "t-blank", parentId: "f-top", url: "https://dynamic.example/app?k=v" },
	});
	await new Promise((r) => setTimeout(r, 15));
	emit({ tabId, sessionId: "sid-blank" }, "Runtime.exceptionThrown", {
		timestamp: 2000,
		exceptionDetails: { exception: { description: "ReferenceError: dynamicBoom" }, executionContextId: 2 },
	});

	// Dynamically inserted about:blank iframe navigating to a guarded URL must never get Runtime.enable.
	emit({ tabId }, "Target.attachedToTarget", {
		sessionId: "sid-blank-guarded",
		targetInfo: { targetId: "t-blank-guarded", type: "iframe", url: "about:blank" },
	});
	emit({ tabId, sessionId: "sid-blank-guarded" }, "Page.frameNavigated", {
		frame: { id: "t-blank-guarded", parentId: "f-top", url: "http://127.0.0.1:41937/approve" },
	});
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(enabledSessions.includes("sid-blank-guarded"), false, "about:blank -> guarded never enabled");

	// Orphaned child whose parentSessionId is absent must fail closed and never be captured.
	emit({ tabId, sessionId: "sid-missing-parent" }, "Target.attachedToTarget", {
		sessionId: "sid-orphan",
		targetInfo: { targetId: "t-orphan", type: "iframe", url: "https://orphan.example/app" },
	});
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(enabledSessions.includes("sid-orphan"), false, "orphaned child session fails closed");
	emit({ tabId, sessionId: "sid-orphan" }, "Runtime.consoleAPICalled", {
		type: "log",
		args: [{ value: "orphan secret" }],
		timestamp: 2100,
		executionContextId: 5,
	});

	// file:// iframe must report "file://" rather than opaque "null".
	emit({ tabId }, "Target.attachedToTarget", {
		sessionId: "sid-file",
		targetInfo: { targetId: "t-file", type: "iframe", url: "file:///tmp/local.html" },
	});
	await new Promise((r) => setTimeout(r, 10));
	emit({ tabId, sessionId: "sid-file" }, "Runtime.consoleAPICalled", {
		type: "warn",
		args: [{ value: "file frame warning" }],
		timestamp: 2500,
		executionContextId: 3,
	});

	// Guarded parent iframe embedding an unguarded child iframe: neither logs may leak!
	emit({ tabId }, "Target.attachedToTarget", {
		sessionId: "sid-guarded",
		targetInfo: { targetId: "t-guarded", type: "iframe", url: "http://127.0.0.1:41937/approve" },
	});
	emit({ tabId, sessionId: "sid-guarded" }, "Target.attachedToTarget", {
		sessionId: "sid-nested-under-guarded",
		targetInfo: { targetId: "t-nested", type: "iframe", url: "https://embed.example/child" },
	});
	await new Promise((r) => setTimeout(r, 15));
	// Guard check prevents Runtime.enable on guarded frame and its child.
	assert.equal(enabledSessions.includes("sid-guarded"), false, "guarded iframe never enabled");
	assert.equal(enabledSessions.includes("sid-nested-under-guarded"), false, "child of guarded iframe never enabled");
	// Even if a message somehow arrived on the nested session, read-time ancestor filtering withholds it.
	emit({ tabId, sessionId: "sid-nested-under-guarded" }, "Runtime.consoleAPICalled", {
		type: "log",
		args: [{ value: "nested secret inside guarded" }],
		timestamp: 2600,
		executionContextId: 4,
	});

	// Detaching parent cascades cleanup to descendants while keeping top-document capture alive.
	emit({ tabId }, "Target.detachedFromTarget", { sessionId: "sid-guarded" });
	emit({ tabId }, "Runtime.consoleAPICalled", {
		type: "log",
		args: [{ value: "top still alive" }],
		timestamp: 3000,
		executionContextId: 9,
	});

	const res = await handlers["console.read"](ctx, { tabId });
	const texts = res.entries.map((e) => e.text);
	assert.ok(texts.includes("ReferenceError: dynamicBoom"), "dynamic Page.frameNavigated exception captured");
	assert.equal(
		res.entries.find((e) => e.text === "ReferenceError: dynamicBoom")?.frame,
		"https://dynamic.example",
	);
	assert.equal(
		res.entries.find((e) => e.text === "file frame warning")?.frame,
		"file://",
		"file:// iframe reports file:// instead of opaque null",
	);
	assert.equal(texts.includes("nested secret inside guarded"), false, "nested child of guarded iframe filtered");
	assert.equal(texts.includes("orphan secret"), false, "orphaned child log dropped fail-closed");
	assert.ok(texts.includes("top still alive"), "top document capture survives child detach");

	// Replacement sessionId for an existing targetId supersedes the old session without old detach wiping it.
	const { getIframeChildren, primeIframeAutoAttach, readConsole } = await import("../src/browser/cdp.ts");
	emit({ tabId }, "Target.attachedToTarget", {
		sessionId: "sid-pre-v2",
		targetInfo: { targetId: "t-pre", type: "iframe", url: "https://widget.example/v2" },
	});
	emit({ tabId }, "Target.detachedFromTarget", { sessionId: "sid-pre" });
	assert.equal(
		getIframeChildren(tabId).some(([tid, c]) => tid === "t-pre" && c.sessionId === "sid-pre-v2"),
		true,
		"replacement session survives stale session detach",
	);

	// Unfiltered readConsole fails closed on framed entries.
	const topOnly = readConsole(tabId, false);
	assert.equal(
		topOnly.some((e) => e.frame !== undefined),
		false,
		"readConsole omits framed entries when no allowFrame policy is supplied",
	);

	// After debugger detach stops capture, frames.ts priming must NOT restart OOPIF Runtime.enable.
	const beforeDetachCount = enabledSessions.length;
	for (const fn of chrome.debugger.onDetach.listeners) fn({ tabId }, "target_closed");
	await primeIframeAutoAttach(tabId);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(
		enabledSessions.length,
		beforeDetachCount,
		"frames.ts priming after debugger detach does not restart OOPIF Runtime.enable",
	);
});
