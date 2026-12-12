// The bridge in the service worker keeps one BrowserSession per harness session key. When Claude
// Code restarts its MCP server, the new process connects with the same session id before the old
// socket closes; the old client's disconnect must not suspend or forget the session the new
// client is using.
import assert from "node:assert/strict";
import test from "node:test";
import { pruneSessions as coldPrune } from "../src/browser/session.ts?ctx=cold";
import { installFakeChrome } from "./fake-chrome.mjs";

async function startBridge(fake = installFakeChrome()) {
	const native = await import(`../src/bridge/native.ts?ctx=${Math.random()}`);
	// startBridge schedules a prune 20 s out; don't let that timer hold the test process open.
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) => {
		const t = realSetTimeout(fn, ms, ...args);
		if (ms >= 10000) t.unref();
		return t;
	};
	try {
		native.startBridge();
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	const port = fake.ports.at(-1);
	let nextId = 1;
	const request = async (clientId, method, params = {}) => {
		const id = nextId++;
		port.deliver({ type: "request", clientId, id, method, params });
		for (let i = 0; i < 500; i++) {
			const reply = port.sent.find((m) => m.type === "response" && m.clientId === clientId && m.id === id);
			if (reply) return reply;
			await new Promise((r) => realSetTimeout(r, 5));
		}
		throw new Error(`no reply to ${method}`);
	};
	const settle = () => new Promise((r) => realSetTimeout(r, 100));
	const connect = (clientId, session, extra = {}) =>
		port.deliver({ type: "client_connected", clientId, client: { name: "claude", session, ...extra } });
	/** Events the extension sent one client. */
	const events = (clientId, name) => port.sent.filter((m) => m.type === "event" && m.clientId === clientId && m.event === name).map((m) => m.data);
	const disconnect = (clientId) => port.deliver({ type: "client_disconnected", clientId });
	return { fake, port, request, settle, connect, disconnect, events, native };
}

async function cleanupFixture(t) {
	const bridge = await startBridge();
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const createTab = chrome.tabs.create;
	chrome.tabs.create = async (options) => chrome.tabs.update((await createTab(options)).id, { lastAccessed: Date.now() });
	const alarms = [];
	chrome.alarms.create = (name, { when }) => alarms.push({ name, when });
	const elapse = (ms) => { now += ms; };
	const advance = async (ms, alarm) => {
		elapse(ms);
		// Drive the same periodic sweep even if the one-shot alarm never arrived.
		for (let i = 0; i < (alarm ? 1 : 10); i++)
			for (const listener of chrome.alarms.onAlarm.listeners) await listener(alarm ?? { name: "local-studio-bridge-keepalive" });
		await bridge.settle();
	};
	const create = async (clientId, props = {}) => {
		const { result, error } = await bridge.request(clientId, "tabs.create");
		assert.equal(error, undefined, JSON.stringify(error));
		await chrome.tabs.update(result.tabId, { url: "https://example.com/report", ...props });
		return result.tabId;
	};
	const leave = (id) => {
		bridge.disconnect(id);
		return bridge.settle();
	};
	return { ...bridge, advance, elapse, alarms, create, leave };
}

test("cleanup gives a returning project a full new grace, then closes only its unused background tabs", async (t) => {
	const { fake, connect, leave, create, advance, alarms } = await cleanupFixture(t);
	connect("a", "reports", { auto: true });
	const [disposable, second, moved] = await Promise.all([create("a"), create("a"), create("a")]);
	const protectedTabs = [{ pinned: true }, { audible: true }, { active: true }, { windowId: 2 }];
	const keep = await Promise.all(protectedTabs.map((props) => create("a", props)));
	fake.userSetGroup(moved, -1);
	const adopted = fake.addTab({ url: "about:blank", groupId: fake.groupOf(disposable) });
	const { BrowserSession } = await import("../src/browser/session.ts");
	const session = await BrowserSession.openOwnerOf(disposable);
	await session.adopt(adopted, false);
	const released = await create("a");
	await session.release(released);
	await session.adopt(released, false);
	await leave("a");
	await advance(119_999);
	assert.ok(fake.hasTab(disposable));
	connect("b", "reports", { auto: true });
	await leave("b"); // No tools called before it left again.
	await advance(1);
	assert.ok(fake.hasTab(disposable), "the first deadline must not close a reconnected tab");
	const deadline = alarms.find((alarm) => alarm.when === Date.now() + 119_999);
	assert.ok(deadline, "scheduled the renewed deadline");
	await advance(119_999, deadline);
	assert.equal(fake.hasTab(disposable), false);
	assert.equal(fake.hasTab(second), false);
	for (const id of [...keep, moved, adopted, released]) assert.ok(fake.hasTab(id), "protected tab " + id);
});

test("cleanup preserves legacy, remote, named and renamed sessions including new tabs after a rename", async (t) => {
	const { fake, connect, leave, create, advance, request } = await cleanupFixture(t);
	const keep = [];
	for (const [id, hello] of Object.entries({ old: {}, remote: { named: false, remote: true }, user: { named: true } })) {
		connect(id, id, hello);
		keep.push(await create(id));
		await leave(id);
	}
	connect("a", "tmp", { named: false });
	keep.push(await create("a"));
	connect("admin");
	assert.equal((await request("admin", "sessions.rename", { from: "tmp", to: "saved" })).error, undefined);
	keep.push(await create("a"));
	await leave("a");
	await advance(180_000);
	for (const id of keep) assert.ok(fake.hasTab(id), "protected tab " + id);
});

test("cleanup honors a shared name before lazy creation in either disconnect order, for that group only", async (t) => {
	const { fake, connect, leave, create, request, advance } = await cleanupFixture(t);
	const keep = [];
	for (const [first, last] of [["named", "temp"], ["temp", "named"]]) {
		connect("temp", first, { named: false });
		connect("named", first, { named: true });
		keep.push(await create("temp"));
		assert.equal(fake.table()["bridge-claude-" + first].keepOnDisconnect, true, "the first tab is protected");
		await leave(first);
		await leave(last);
	}
	connect("a", "reuse", { named: false });
	connect("b", "reuse", { named: true });
	await leave("b");
	keep.push(await create("a"));
	assert.equal(fake.table()["bridge-claude-reuse"].keepOnDisconnect, true, "a name survives until the first call");
	assert.equal((await request("a", "session.end")).error, undefined);
	const next = await create("a");
	await leave("a");
	await advance(120_000);
	for (const id of keep) assert.ok(fake.hasTab(id), "kept named group tab " + id);
	assert.equal(fake.hasTab(next), false, "the next group is temporary again");
});

test("cleanup rechecks a returning owner during the final tab read and retries a refused close", async (t) => {
	const { fake, connect, leave, create, advance } = await cleanupFixture(t);
	connect("a", "proc", { named: false });
	const [seen, released, id] = await Promise.all([create("a"), create("a"), create("a")]);
	const { BrowserSession } = await import("../src/browser/session.ts");
	const session = await BrowserSession.openOwnerOf(id);
	connect("shared", "proc", { named: false });
	await leave("a");
	await advance(180_000);
	assert.ok(fake.hasTab(id), "another client is still working");
	await leave("shared");
	const get = chrome.tabs.get;
	chrome.tabs.get = async (tabId) => {
		const tab = await get(tabId);
		if (tabId === id) connect("b", "proc", { named: false });
		if (tabId === seen) for (const fn of chrome.tabs.onActivated.listeners) fn({ tabId, windowId: 1 });
		if (tabId === released) void session.release(released);
		return tab;
	};
	await advance(120_000);
	assert.ok(fake.hasTab(id) && fake.hasTab(seen) && fake.hasTab(released));
	chrome.tabs.get = get;
	await leave("b");
	const remove = chrome.tabs.remove;
	chrome.tabs.remove = async () => { throw new Error("tab strip busy"); };
	await advance(120_000);
	assert.ok(fake.table()["bridge-claude-proc"].tabIds.includes(id));
	chrome.tabs.remove = remove;
	await advance(1);
	assert.equal(fake.hasTab(id), false);
	assert.ok(fake.hasTab(seen) && fake.hasTab(released));
});

test("cleanup re-arms a cold worker alarm, honors a reconnect and forgets proof on browser restart", async (t) => {
	const { fake, connect, leave, create, advance, elapse, alarms } = await cleanupFixture(t);
	for (const key of ["idle", "resumed"]) {
		connect(key, key, { named: false });
		await create(key);
		await leave(key);
	}
	const [idle, resumed] = (await chrome.tabs.query({})).map((tab) => tab.id);
	const due = alarms[0];
	elapse(120_000);
	chrome.alarms.onAlarm.listeners.length = 0;
	const worker = await startBridge(fake);
	await advance(0, due);
	const deferred = alarms.find((alarm) => alarm.when === Date.now() + 20_000);
	assert.ok(deferred && fake.hasTab(idle), "the worker must wait for client announcements and wake again");
	worker.connect("back", "resumed", { named: false });
	await advance(20_000, deferred);
	assert.ok(!fake.hasTab(idle) && fake.hasTab(resumed));
	worker.disconnect("back");
	await worker.settle();
	await chrome.storage.session.remove(Object.keys(fake.session()));
	await chrome.tabs.update(resumed, { url: "about:blank" });
	await advance(200_000);
	assert.ok(fake.hasTab(resumed), "a tab number from local storage is not proof");
});

test("cleanup keeps tabs with a second owner or an unprovable last visit", async (t) => {
	const { fake, connect, leave, create, advance } = await cleanupFixture(t);
	connect("a", "visits", { named: false });
	const shared = await create("a");
	const missingNow = await create("a", { lastAccessed: undefined });
	const changed = await create("a", { lastAccessed: Date.now() + 10 });
	const original = chrome.tabs.create;
	chrome.tabs.create = async (options) => chrome.tabs.update((await original(options)).id, { lastAccessed: undefined });
	const missingBoth = await create("a");
	const missingThen = await create("a", { lastAccessed: Date.now() });
	await leave("a");
	const table = fake.table();
	table.panel = { id: "panel", tabIds: [shared], windowId: 1 };
	await chrome.storage.local.set({ browser_sessions: table });
	await advance(120_000);
	for (const id of [shared, missingNow, missingThen, missingBoth, changed]) assert.ok(fake.hasTab(id), "protected tab " + id);
	for (const owner of ["panel", "bridge-claude-visits"]) assert.ok(fake.table()[owner].tabIds.includes(shared));
});

test("cleanup protects a direct group move even if the final lookup returns a stale tab", async (t) => {
	const { fake, connect, leave, create, advance } = await cleanupFixture(t);
	connect("a", "move", { named: false });
	const id = await create("a");
	const group = chrome.tabs.group;
	chrome.tabs.group = async (options) => {
		const own = await group(options);
		for (const fn of chrome.tabs.onUpdated.listeners) fn(options.tabIds[0], { groupId: 73 });
		return own;
	};
	const early = await create("a");
	await leave("a");
	const get = chrome.tabs.get;
	chrome.tabs.get = async (tabId) => {
		const stale = await get(tabId);
		if (tabId !== id) return stale;
		fake.userSetGroup(tabId, 72);
		for (const fn of chrome.tabs.onUpdated.listeners) fn(tabId, { groupId: 72 }, { ...stale, groupId: 72 });
		return stale;
	};
	await advance(120_000);
	assert.ok(fake.hasTab(id), "the positive group change takes precedence over the stale read");
	assert.ok(fake.hasTab(early), "a move before the group reply also cancels cleanup");
});

test("cleanup vetoes cross-window group moves during a stale lookup and after a round trip", async (t) => {
	const { fake, connect, leave, create, advance } = await cleanupFixture(t);
	connect("a", "windows", { named: false });
	const [detached, attached, back] = await Promise.all([create("a"), create("a"), create("a")]);
	await leave("a");
	const move = async (id, destination, event) => {
		const previous = (await get(id)).windowId;
		await chrome.tabs.update(id, { windowId: destination });
		for (const fn of chrome.tabs[event].listeners) fn(id, { oldWindowId: previous, newWindowId: destination });
	};
	const get = chrome.tabs.get;
	await move(back, 2, "onDetached");
	await move(back, 1, "onAttached");
	chrome.tabs.get = async (id) => {
		const stale = await get(id);
		if (id !== back) await move(id, 2, id === detached ? "onDetached" : "onAttached");
		return stale;
	};
	await advance(120_000);
	for (const id of [detached, attached, back]) assert.ok(fake.hasTab(id), "moved tab " + id);
});

test("cleanup cannot reuse an old deadline if reconnect cancellation fails and the host drops", async (t) => {
	const { fake, port, connect, leave, create, settle, advance } = await cleanupFixture(t);
	const ids = [];
	const attempts = { busy: 0, stuck: 0, blocked: 0 };
	for (const key of Object.keys(attempts)) {
		connect(key, key, { named: false });
		ids.push(await create(key));
		await leave(key);
	}
	const storage = chrome.storage.session;
	const remove = storage.remove;
	const set = storage.set;
	storage.set = async (values) => {
		if ("agent-left:bridge-claude-blocked" in values) throw new Error("writes unavailable");
		return set(values);
	};
	storage.remove = async (key) => {
		for (const name of Object.keys(attempts))
			if (key === "agent-left:bridge-claude-" + name && (++attempts[name] === 1 || name !== "busy")) throw new Error("busy");
		return remove(key);
	};
	for (const name of Object.keys(attempts)) connect(name, name, { named: false });
	await settle();
	for (const fn of port.onDisconnect.listeners) fn();
	await advance(180_000);
	for (const id of ids) assert.ok(fake.hasTab(id), "a host outage is not a new departure");
	assert.deepEqual(attempts, { busy: 2, stuck: 2, blocked: 2 });
	assert.equal(fake.session()["agent-left:bridge-claude-stuck"], null, "invalidate the deadline across worker restarts");
	assert.equal(typeof fake.session()["agent-left:bridge-claude-blocked"], "number", "the old timer still exists");
	storage.remove = remove;
	storage.set = set;
	await coldPrune(new Set()); // A separate worker with no in-memory cancellation state.
	for (const id of ids) assert.ok(fake.hasTab(id), "a worker restart cannot revive a cancelled timer");
	const next = fake.ports.at(-1);
	for (const name of Object.keys(attempts)) {
		next.deliver({ type: "client_connected", clientId: name, client: { name: "claude", session: name, named: false } });
		next.deliver({ type: "client_disconnected", clientId: name });
	}
	await settle();
	await advance(119_999);
	for (const id of ids) assert.ok(fake.hasTab(id));
	await advance(1);
	for (const id of ids) assert.equal(fake.hasTab(id), false);
});

test("cleanup retries a failed deadline write without restarting the grace", async (t) => {
	const { fake, connect, leave, create, advance } = await cleanupFixture(t);
	connect("a", "busy", { named: false });
	const id = await create("a");
	const set = chrome.storage.session.set;
	let attempts = 0;
	chrome.storage.session.set = async (values) => {
		if (Object.keys(values).some((key) => key.startsWith("agent-left:")) && ++attempts === 1) throw new Error("busy");
		return set(values);
	};
	await leave("a");
	await advance(120_000);
	assert.equal(attempts, 2);
	assert.equal(fake.hasTab(id), false);
});

test("cleanup waits for the last queued call to finish before starting grace", async (t) => {
	const { fake, connect, leave, create, settle, advance } = await cleanupFixture(t);
	connect("q", "waiting", { named: false });
	const id = await create("q");
	const gate = Promise.withResolvers();
	const original = chrome.tabs.create;
	chrome.tabs.create = (params) => gate.promise.then(() => original(params));
	const waiting = Promise.all([create("q"), create("q")]);
	await leave("q");
	await advance(180_000);
	assert.ok(fake.hasTab(id));
	gate.resolve();
	const ids = [id, ...(await waiting)];
	await settle();
	await advance(119_999);
	for (const tab of ids) assert.ok(fake.hasTab(tab));
	await advance(1);
	for (const tab of ids) assert.equal(fake.hasTab(tab), false);
});

test("cleanup never treats a native host outage as the last client leaving", async (t) => {
	const { fake, port, connect, create, settle, advance } = await cleanupFixture(t);
	connect("a", "outage", { auto: true });
	const id = await create("a");
	for (const fn of port.onDisconnect.listeners) fn();
	await advance(180_000);
	assert.ok(fake.hasTab(id));
	const next = fake.ports.at(-1);
	assert.notEqual(next, port);
	next.deliver({ type: "client_connected", clientId: "b", client: { name: "claude", session: "outage", auto: true } });
	next.deliver({ type: "client_disconnected", clientId: "b" });
	await settle();
	await advance(120_000);
	assert.equal(fake.hasTab(id), false);
});

test("an old client hanging up leaves the session its successor shares untouched", async () => {
	const { fake, request, settle, connect, disconnect } = await startBridge();
	connect("c1", "abc");
	const created = await request("c1", "tabs.create");
	assert.equal(created.error, undefined, JSON.stringify(created.error));
	const tabId = created.result.tabId;
	// The restarted MCP server connects first; the old socket closes after.
	connect("c2", "abc");
	await request("c2", "tabs.context");
	fake.detachCalls.length = 0;
	disconnect("c1");
	await settle();
	assert.deepEqual(fake.detachCalls, [], "the shared session's tabs were suspended under the live client");
	// The last client leaving still suspends.
	disconnect("c2");
	await settle();
	assert.ok(fake.detachCalls.includes(tabId), "the session is suspended once nobody uses it");
	assert.ok(fake.table()["bridge-claude-abc"], "a suspended session keeps its record");
});

test("an old client hanging up does not forget a tabless session its successor shares", async () => {
	const { fake, request, settle, connect, disconnect } = await startBridge();
	connect("c1", "xyz");
	await request("c1", "tabs.context");
	connect("c2", "xyz");
	disconnect("c1");
	await settle();
	assert.ok(fake.table()["bridge-claude-xyz"], "the shared session was closed under the live client");
	disconnect("c2");
	await settle();
	assert.equal(fake.table()["bridge-claude-xyz"], undefined, "a tabless session is dropped once nobody uses it");
});

test("a result too big for the native port fails that request with a clear error", async () => {
	const { request, connect } = await startBridge();
	connect("c1", "big");
	const created = await request("c1", "tabs.create");
	await chrome.tabs.update(created.result.tabId, { title: "x".repeat(61 * 1024 * 1024) });
	const reply = await request("c1", "tabs.context");
	assert.equal(reply.result, undefined, "the oversized result was sent anyway");
	assert.match(reply.error?.message ?? "", /too large|exceeds/i);
});

test("a host that exits before saying anything is retried with growing backoff", async () => {
	const { fake } = await startBridge();
	const portCount = async (n) => {
		for (let i = 0; i < 400 && fake.ports.length < n; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(fake.ports.length, n, `port ${n} opened`);
		return Date.now();
	};
	const drop = (port) => {
		for (const fn of port.onDisconnect.listeners) fn();
	};
	drop(fake.ports[0]);
	const t1 = await portCount(2);
	drop(fake.ports[1]);
	const t2 = await portCount(3);
	assert.ok(t2 - t1 >= 1800, `second retry came after ${t2 - t1} ms; the backoff was reset by a silent host`);
	// A host that answers resets it.
	fake.ports[2].deliver({ type: "ping" });
	drop(fake.ports[2]);
	const t3 = Date.now();
	const t4 = await portCount(4);
	assert.ok(t4 - t3 < 1500, `retry after a talking host took ${t4 - t3} ms`);
	drop(fake.ports[3]);
});

test("when the native host goes away mid-request, the running handler sends no more input", async () => {
	const { fake, port, request, connect } = await startBridge();
	// The CDP input path listens for navigations; the shared fake leaves that event out.
	chrome.webNavigation.onCommitted ??= { listeners: [], addListener() {}, removeListener() {} };
	connect("c1", "abort");
	const created = await request("c1", "tabs.create");
	assert.equal(created.error, undefined, JSON.stringify(created.error));
	// A real page: browser-internal ones (about:blank) refuse input before any key.
	await chrome.tabs.update(created.result.tabId, { url: "https://example.com/" });
	const keys = [];
	const send = chrome.debugger.sendCommand;
	chrome.debugger.sendCommand = async (target, method, params) => {
		if (method === "Input.dispatchKeyEvent" && params?.type !== "keyUp") keys.push(params?.key);
		return send(target, method, params);
	};
	// With the host there, the batch does press its key (so the test can see one).
	await request("c1", "actions", { steps: [{ wait: 50 }, { press: "b" }] });
	assert.deepEqual(keys, ["b"]);
	keys.length = 0;
	// An input batch: a pause, then a keypress the agent may repeat after the host answered
	// "interrupted: it may have run".
	port.deliver({ type: "request", clientId: "c1", id: 900, method: "actions", params: { steps: [{ wait: 300 }, { press: "a" }] } });
	await new Promise((r) => setTimeout(r, 100));
	for (const fn of port.onDisconnect.listeners) fn();
	await new Promise((r) => setTimeout(r, 700));
	assert.deepEqual(keys, [], "the cut-off request kept typing after its host was gone");
	assert.ok(fake.ports.length >= 1);
});

/** Count key-downs the CDP input path sends from now on. */
function watchKeys() {
	// The CDP input path listens for navigations; the shared fake leaves that event out.
	chrome.webNavigation.onCommitted ??= { listeners: [], addListener() {}, removeListener() {} };
	const keys = [];
	const send = chrome.debugger.sendCommand;
	chrome.debugger.sendCommand = async (target, method, params) => {
		if (method === "Input.dispatchKeyEvent" && params?.type !== "keyUp") keys.push(params?.key);
		return send(target, method, params);
	};
	return keys;
}

async function pageTab(request, clientId) {
	const created = await request(clientId, "tabs.create");
	await chrome.tabs.update(created.result.tabId, { url: "https://example.com/" });
}

test("requests queued behind the one the host's loss cut off never start", async () => {
	const { port, request, connect } = await startBridge();
	connect("c1", "queued");
	await pageTab(request, "c1");
	const keys = watchKeys();
	port.deliver({ type: "request", clientId: "c1", id: 901, method: "actions", params: { steps: [{ wait: 300 }, { press: "a" }] } });
	port.deliver({ type: "request", clientId: "c1", id: 902, method: "press", params: { key: "b" } });
	await new Promise((r) => setTimeout(r, 100));
	for (const fn of port.onDisconnect.listeners) fn();
	await new Promise((r) => setTimeout(r, 700));
	assert.deepEqual(keys, [], "a request the host already answered as interrupted ran anyway");
});

test("a request whose host goes away before its handler starts never starts", async () => {
	const { port, request, connect, native } = await startBridge();
	connect("c1", "preamble");
	await pageTab(request, "c1");
	const before = (await chrome.tabs.query({})).length;
	// Hold a tabs.create (a handler with no abort checks of its own) in its preamble, the update
	// gate; drop the host; then let it go on.
	let open;
	native.setGateReady(new Promise((r) => (open = r)));
	port.deliver({ type: "request", clientId: "c1", id: 903, method: "tabs.create", params: {} });
	await new Promise((r) => setTimeout(r, 50));
	for (const fn of port.onDisconnect.listeners) fn();
	open();
	await new Promise((r) => setTimeout(r, 300));
	assert.equal((await chrome.tabs.query({})).length, before, "the cut-off tabs.create opened a tab");
	native.setGateReady(Promise.resolve());
});

test("a request refused during an update install is not_sent, so the client resends it later", async () => {
	const { request, connect, native } = await startBridge();
	connect("c1", "install");
	native.setInstallGate(() => true);
	try {
		const r = await request("c1", "tabs.context");
		assert.equal(r.error?.code, "not_sent");
		assert.match(r.error.message, /did not run/);
	} finally {
		native.setInstallGate(() => false);
	}
});

test("two agents in one project at once get separate sessions, titled with the agent and the project", async () => {
	const { fake, request, settle, connect, events } = await startBridge();
	connect("c1", "shop-1a2b", { auto: true, project: "shop" });
	connect("c2", "shop-1a2b", { auto: true, project: "shop" });
	const one = await request("c1", "tabs.create", {});
	const two = await request("c2", "tabs.create", {});
	await settle();
	const t = fake.table();
	assert.ok(t["bridge-claude-shop-1a2b"]?.tabIds.includes(one.result.tabId));
	assert.ok(t["bridge-claude-shop-1a2b-2"]?.tabIds.includes(two.result.tabId), JSON.stringify(Object.keys(t)));
	assert.equal(t["bridge-claude-shop-1a2b"].label, "claude · shop");
	assert.equal(t["bridge-claude-shop-1a2b-2"].label, "claude · shop 2");
	assert.notEqual(t["bridge-claude-shop-1a2b"].color, t["bridge-claude-shop-1a2b-2"].color);
	// The second is told its name, so a reconnect after a reload can't land on the first one's tabs.
	assert.deepEqual(events("c2", "session_assigned"), [{ session: "shop-1a2b-2" }]);
	assert.deepEqual(events("c1", "session_assigned"), []);
	const ctx = await request("c2", "tabs.context");
	assert.deepEqual(ctx.result.tabs.map((x) => x.tabId), [two.result.tabId], "an agent saw another agent's tab");
	assert.equal(ctx.result.session.name, "shop-1a2b-2");
	assert.equal(ctx.result.session.group.title, "Local Studio · claude · shop 2");
});

test("a name the user chose is shared, not split", async () => {
	const { fake, request, settle, connect } = await startBridge();
	connect("c1", "research", { named: true });
	connect("c2", "research", { named: true });
	await request("c1", "tabs.create", {});
	await request("c2", "tabs.create", {});
	await settle();
	assert.deepEqual(Object.keys(fake.table()), ["bridge-claude-research"]);
	assert.equal(fake.table()["bridge-claude-research"].label, "claude · research");
});

test("a restarted harness that connected before its old process hung up gets its project session back", async () => {
	const { fake, request, settle, connect, disconnect, events } = await startBridge();
	connect("old", "shop-1a2b", { auto: true, project: "shop" });
	const tab = (await request("old", "tabs.create", {})).result.tabId;
	connect("new", "shop-1a2b", { auto: true, project: "shop" });
	assert.deepEqual(events("new", "session_assigned"), [{ session: "shop-1a2b-2" }]);
	disconnect("old");
	await settle();
	assert.deepEqual(events("new", "session_assigned").at(-1), { session: "shop-1a2b" });
	const ctx = await request("new", "tabs.context");
	assert.deepEqual(ctx.result.tabs.map((x) => x.tabId), [tab]);
	assert.equal(fake.table()["bridge-claude-shop-1a2b-2"], undefined, "an empty -2 session was left behind");
});

test("a restarted harness whose first call (status) opened its empty -2 session still gets its project session back", async () => {
	const { fake, request, settle, connect, disconnect, events } = await startBridge();
	connect("old", "shop-1a2b", { auto: true, project: "shop" });
	const tab = (await request("old", "tabs.create", {})).result.tabId;
	connect("new", "shop-1a2b", { auto: true, project: "shop" });
	// The instructions say to call status first; it opens the -2 session, which has no tabs.
	await request("new", "status");
	await settle();
	disconnect("old");
	await settle();
	assert.deepEqual(events("new", "session_assigned").at(-1), { session: "shop-1a2b" });
	const ctx = await request("new", "tabs.context");
	assert.deepEqual(ctx.result.tabs.map((x) => x.tabId), [tab]);
	assert.equal(fake.table()["bridge-claude-shop-1a2b-2"], undefined, "the empty -2 session was left behind");
});

test("a second agent that already has tabs of its own keeps its -2 session when the first one leaves", async () => {
	const { fake, request, settle, connect, disconnect, events } = await startBridge();
	connect("old", "shop-1a2b", { auto: true, project: "shop" });
	await request("old", "tabs.create", {});
	connect("new", "shop-1a2b", { auto: true, project: "shop" });
	const mine = (await request("new", "tabs.create", {})).result.tabId;
	disconnect("old");
	await settle();
	assert.deepEqual(events("new", "session_assigned").at(-1), { session: "shop-1a2b-2" });
	assert.ok(fake.table()["bridge-claude-shop-1a2b-2"].tabIds.includes(mine));
});

test("tabs_release hands one tab to the user; session_end hands over the rest and the next call starts fresh", async () => {
	const { fake, request, settle, connect } = await startBridge();
	connect("c1", "work");
	const a = (await request("c1", "tabs.create", {})).result.tabId;
	const b = (await request("c1", "tabs.create", {})).result.tabId;
	const released = await request("c1", "tabs.release", { tabId: a });
	assert.equal(released.result.released, a);
	assert.equal(fake.groupOf(a), -1);
	assert.ok(fake.hasTab(a));
	const notMine = await request("c1", "tabs.release", { tabId: a });
	assert.equal(notMine.error.code, "not_found");
	assert.match(notMine.error.message, /tabs_context lists them/);
	const ended = await request("c1", "session.end", {});
	assert.deepEqual(ended.result, { ended: true, tabs: [b], closed: false });
	await settle();
	assert.equal(fake.table()["bridge-claude-work"], undefined);
	const fresh = await request("c1", "tabs.context");
	assert.deepEqual(fresh.result.tabs, []);
});

test("the CLI's admin methods list, rename and end sessions without opening one of their own", async () => {
	const { fake, port, request, settle, connect, events } = await startBridge();
	connect("agent", "shop-1a2b", { auto: true, project: "shop" });
	const tab = (await request("agent", "tabs.create", {})).result.tabId;
	connect("cli", undefined);
	const list = await request("cli", "sessions.list", {});
	assert.deepEqual(
		list.result.sessions.map((s) => [s.name, s.agent, s.project, s.tabCount, s.connected]),
		[["shop-1a2b", "claude", "shop", 1, 1]],
	);
	const renamed = await request("cli", "sessions.rename", { from: "shop", to: "checkout" });
	assert.equal(renamed.error, undefined, JSON.stringify(renamed.error));
	assert.deepEqual(events("agent", "session_renamed"), [{ session: "checkout" }]);
	await settle();
	assert.ok(fake.table()["bridge-claude-checkout"]?.tabIds.includes(tab));
	assert.equal(fake.table()["bridge-claude-shop-1a2b"], undefined);
	// The agent keeps driving it under the new name.
	const ctx = await request("agent", "tabs.context");
	assert.deepEqual(ctx.result.tabs.map((x) => x.tabId), [tab]);
	assert.equal(ctx.result.session.name, "checkout");
	const bad = await request("cli", "sessions.rename", { from: "checkout", to: "../x" });
	assert.equal(bad.error.code, "bad_params");
	const ended = await request("cli", "sessions.end", { name: "checkout" });
	assert.deepEqual(ended.result.tabs, [tab]);
	await settle();
	// The agent's next call opens a fresh session and hears why.
	const after = await request("agent", "tabs.context");
	assert.deepEqual(after.result.tabs, []);
	assert.match(after.result.notices[0], /The user ended your session from the terminal/);
	// None of this made a session for the CLI client.
	assert.ok(!Object.keys(fake.table()).some((k) => k.includes("cli")), JSON.stringify(Object.keys(fake.table())));
	assert.equal(port.sent.filter((m) => m.clientId === "cli" && m.error).length, 1, "only the bad rename failed");
});

test("local-studio-browser sessions focus shows a tab that still exists, even when the current one is gone", async () => {
	const { fake, request, settle, connect } = await startBridge();
	connect("agent", "focus-1a2b", { auto: true, project: "focus" });
	const first = (await request("agent", "tabs.create", {})).result.tabId;
	const second = (await request("agent", "tabs.create", {})).result.tabId;
	await request("agent", "tabs.context");
	await settle();
	// The current tab vanished without the worker hearing of it yet.
	fake.removeTab(second);
	connect("cli", undefined);
	const focused = await request("cli", "sessions.group", { name: "focus", action: "focus" });
	assert.equal(focused.error, undefined, JSON.stringify(focused.error));
	assert.equal(focused.result.tabId, first);
	assert.equal((await chrome.tabs.get(first)).active, true);
});

test("releasing its current tab leaves the agent with no current tab, not silently on another page", async () => {
	const { request, connect } = await startBridge();
	connect("c1", "rel");
	const a = (await request("c1", "tabs.create", {})).result.tabId;
	const b = (await request("c1", "tabs.create", {})).result.tabId;
	const released = await request("c1", "tabs.release", { tabId: b });
	assert.match(released.result.note, /It was your current tab/);
	const ctx = await request("c1", "tabs.context");
	assert.equal(ctx.result.session.currentTabId, null, JSON.stringify(ctx.result));
	assert.ok(!ctx.result.tabs.some((t) => t.current));
	assert.deepEqual(ctx.result.tabs.map((t) => t.tabId), [a]);
});

test("a session id the user didn't choose (a remote session, an older CLI) stays out of the group title", async () => {
	const { fake, request, settle, connect } = await startBridge();
	connect("r1", "remote-3f9c01ab-ab12cd34", { name: "remote-phone" });
	connect("o1", "6f1c2a9e-4b7d-4c1e-9a3f-1b2c3d4e5f60");
	await request("r1", "tabs.create", {});
	await request("o1", "tabs.create", {});
	await settle();
	assert.equal(fake.table()["bridge-remote-phone-remote-3f9c01ab-ab12cd34"].label, "remote-phone");
	assert.equal(fake.table()["bridge-claude-6f1c2a9e-4b7d-4c1e-9a3f-1b2c3d4e5f60"].label, "claude");
});

test("local-studio-browser status, which names no session, is answered without storing a session record", async () => {
	const { fake, port, request } = await startBridge();
	// Settings > Agents lists every stored bridge session. A record kept for the length of this one-shot
	// command showed there as one more agent for a moment and moved the Connect section down a row.
	const stored = [];
	globalThis.chrome.storage.onChanged.addListener((changes) => {
		for (const id of Object.keys(changes.browser_sessions?.newValue ?? {})) stored.push(id);
	});
	port.deliver({ type: "client_connected", clientId: "s1", client: { name: "status" } });
	const reply = await request("s1", "status");
	assert.equal(reply.error, undefined, JSON.stringify(reply.error));
	// Nothing stored is Auto (D67), which an older CLI reads by its 1.4.0 name.
	assert.equal(reply.result.mode, "auto");
	assert.equal(reply.result.permissionMode, "by_model");
	assert.deepEqual(reply.result.allowedHosts, []);
	assert.equal(typeof reply.result.extensionVersion, "string");
	assert.deepEqual(reply.result.tabs, []);
	assert.deepEqual(Object.keys(fake.table()), [], "the status command left a session record while it was connected");
	assert.deepEqual(stored, [], "a session record was stored and taken away again");
});

test("an agent's status call still opens its session and names its tab group", async () => {
	const { fake, request, connect } = await startBridge();
	connect("c1", "abc");
	const reply = await request("c1", "status");
	assert.equal(reply.error, undefined, JSON.stringify(reply.error));
	assert.equal(typeof reply.result.tabGroup, "string");
	assert.ok(fake.table()["bridge-claude-abc"], "the agent's session was not stored");
});

test("a group opens in the background, scripts stay on the selected tab and the next group starts fresh", async (t) => {
	const { fake, request, connect } = await startBridge();
	connect("agent", "receipts");
	const call = (method, params = {}) => request("agent", method, params);
	const a = (await call("tabs.create")).result.tabId;
	const b = (await call("tabs.create")).result.tabId;
	const group = fake.groupOf(a);
	assert.ok(group >= 0);
	assert.equal(fake.groupOf(b), group);
	for (const id of [a, b]) {
		await chrome.tabs.update(id, { url: "https://example.com/" + id, status: "complete" });
		assert.equal((await chrome.tabs.get(id)).active, false);
	}
	const sent = [];
	const send = chrome.debugger.sendCommand;
	t.mock.method(chrome.debugger, "sendCommand", async (target, method, params) => {
		if (method === "Runtime.evaluate" && params.expression === "document.title") {
			sent.push(target.tabId);
			return { result: { value: "Receipt" } };
		}
		return send(target, method, params);
	});
	const script = { code: "document.title", world: "main" };
	assert.equal((await call("tabs.select", { tabId: a })).result.tabId, a);
	assert.equal((await call("evaluate", script)).result.value, "Receipt");
	assert.equal((await call("evaluate", { ...script, tabId: a })).result.value, "Receipt");
	assert.deepEqual(sent, [a, a]);
	assert.equal((await chrome.tabs.get(a)).active, false);
	assert.deepEqual((await call("session.end", { close: true })).result, { ended: true, tabs: [a, b], closed: true });
	assert.equal(fake.hasTab(a) || fake.hasTab(b), false);
	const next = (await call("tabs.create")).result.tabId;
	assert.ok(fake.groupOf(next) >= 0 && fake.groupOf(next) !== group);
	assert.deepEqual((await call("tabs.context")).result.tabs.map((tab) => tab.tabId), [next]);
});

test("an explicit script target cannot follow a concurrent tab selection", async (t) => {
	installFakeChrome();
	const { BrowserSession } = await import("../src/browser/session.ts");
	const { handlers } = await import("../src/bridge/tools.ts");
	const session = await BrowserSession.open("bridge-script", "Script", 1);
	const a = await session.createTab("https://example.com/a");
	const b = await session.createTab("https://example.com/b");
	const select = session.setCurrent.bind(session);
	t.mock.method(session, "setCurrent", async (id) => {
		const chosen = await select(id);
		await select(b.id);
		return chosen;
	});
	const sent = [];
	const send = chrome.debugger.sendCommand;
	t.mock.method(chrome.debugger, "sendCommand", async (target, method, params) => {
		if (method === "Runtime.evaluate" && params.expression === "document.title") {
			sent.push(target.tabId);
			return { result: { value: "Wrong tab" } };
		}
		return send(target, method, params);
	});
	const ctx = { session, isGuarded: () => false };
	await assert.rejects(handlers.evaluate(ctx, { tabId: a.id, code: "document.title", world: "main" }),
		{ code: "not_actionable", message: /tabs_context/ });
	assert.deepEqual(sent, []);
});

for (const method of ["tabs.close", "session.end"]) {
	test(`a rejected ${method} keeps surviving tabs available for a checked retry`, async (t) => {
		const { fake, request, connect } = await startBridge();
		connect("agent", "cleanup");
		const call = (name, args = {}) => request("agent", name, args);
		const a = (await call("tabs.create")).result.tabId;
		const b = (await call("tabs.create")).result.tabId;
		const group = fake.groupOf(b);
		const params = method === "tabs.close" ? { tabId: b } : { close: true };
		if (method === "session.end") assert.equal((await call("tabs.select", { tabId: a })).result.tabId, a);
		const attempts = [];
		const remove = chrome.tabs.remove;
		const get = chrome.tabs.get;
		let blocked = true;
		t.mock.method(chrome.tabs, "remove", async (id) => {
			attempts.push(id);
			if (blocked && id === b) throw new Error("Busy");
			return remove(id);
		});
		t.mock.method(chrome.tabs, "get", async (id) => {
			if (blocked && id === b && attempts.includes(b)) throw new Error("Lookup unavailable");
			return get(id);
		});
		const failed = await call(method, params);
		assert.equal(failed.error?.code, "interrupted");
		assert.equal(failed.error.source, "extension");
		assert.match(failed.error.message, new RegExp(`tab ${b}.*tabs_context`));
		const whole = method === "session.end";
		assert.deepEqual(attempts, whole ? [a, b] : [b]);
		assert.equal(fake.groupOf(b), group);
		const persisted = Object.values(fake.table()).find((s) => s.tabIds.includes(b));
		assert.deepEqual(persisted.tabIds, whole ? [b] : [a, b]);
		if (whole) assert.equal(persisted.currentTabId, undefined);
		assert.equal((await call("tabs.context")).error?.code, "interrupted");
		blocked = false;
		assert.deepEqual((await call("tabs.context")).result.tabs.map((tab) => tab.tabId), whole ? [b] : [a, b]);
		assert.equal((await call(method, params)).error, undefined);
		assert.equal(fake.hasTab(b), false);
		assert.equal(fake.hasTab(a), !whole);
		assert.deepEqual(attempts, whole ? [a, b, b] : [b, b]);
	});
}
