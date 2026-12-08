/**
 * BrowserSession: the set of tabs an agent owns.
 *
 * Every agent (a sidepanel chat session or an external harness connected through
 * the bridge) gets one session. The session owns a Chrome tab group in one window,
 * creates its tabs inactive, tracks which tab tools act on, and never touches tabs
 * outside the group. Nothing here changes window focus or the active tab; that is
 * reserved for the explicit `show()` call.
 *
 * State lives in chrome.storage.local so it survives sidepanel reloads, service worker
 * restarts and extension reloads (Chrome's tab groups do too). Tab and group ids that no
 * longer exist are dropped on reconcile, which is what happens after a browser restart.
 *
 * Two extension contexts write the table: the side panel and the service worker (bridge,
 * foreground guard, prune). Storage is the source of truth. Every write runs under one Web
 * Lock shared by all extension contexts, re-reads the table and changes only the stored
 * entry it means to change. A BrowserSession's `state` is a read cache of its entry; it
 * never writes that cache back whole.
 */

import { detachTab, ensureAttached, isRestrictedUrl, releaseAgentViewport, restrictedReason } from "./cdp.js";

/** The session table: a change to it can change who owns a tab (dialog-guard.ts looks again). */
export const SESSIONS_KEY = "browser_sessions";
export const GROUP_PREFIX = "Local Studio";
const GROUP_COLORS: `${chrome.tabGroups.Color}`[] = [
	"blue",
	"cyan",
	"green",
	"orange",
	"red",
	"pink",
	"purple",
	"yellow",
];

export interface TabInfo {
	id: number;
	url: string;
	title: string;
	current: boolean;
	favicon?: string;
	/** False when the tab sits outside the session's group (dragged out, or grouping failed). */
	inGroup: boolean;
}

interface PersistedSession {
	id: string;
	label: string;
	color: `${chrome.tabGroups.Color}`;
	windowId: number;
	groupId?: number;
	tabIds: number[];
	currentTabId?: number;
	/** The tab the panel that owns this session was opened on (Claude-style per-tab binding). */
	homeTabId?: number;
	/** Last time a tool touched the session (ms since epoch); drives cleanup of abandoned sessions. */
	lastUsedAt?: number;
	/**
	 * Tabs handed back to the user (tab id -> ms since epoch). Reconcile's group scan must not
	 * re-adopt one that is still in the group while release ungroups it.
	 */
	released?: Record<number, number>;
	/** When the session was first stored (ms since epoch). Absent on records from before 1.2. */
	createdAt?: number;
	/** Bridge sessions: the harness ("claude", "codex"), the project it works in, and its name. */
	agent?: string;
	project?: string;
	name?: string;
	/** A label the agent chose for its group (session_info), shown after the agent's name. */
	agentLabel?: string;
	/**
	 * Tabs seen inside the session's group at least once. A tab on this list that is now outside
	 * the group was moved by the user (dragged out, ungrouped) and is theirs; a tab not on it is
	 * still being grouped and goes (back) in.
	 */
	grouped?: number[];
	/**
	 * Tabs the user gave the agent from their own tab strip (the tab the panel opened on, the tab
	 * in front when they sent, an `@` reference). The agent may use them, but they stay where the
	 * user keeps them: never moved into the agent's group. Only tabs the agent opens are grouped.
	 */
	loose?: number[];
}

/** Who and what a bridge session serves, for its group title and `local-studio-browser sessions`. */
export interface SessionMeta {
	agent?: string;
	project?: string;
	name?: string;
}

/** The most tabs one agent session may hold; tabs_create past it fails with what to do. */
export const MAX_SESSION_TABS = 15;

export class TabLimitError extends Error {
	constructor() {
		super(
			`Your tab group already has ${MAX_SESSION_TABS} tabs, the most a session may hold. Close tabs you're done with (tabs_close; tabs_context lists them), then try again.`,
		);
	}
}

/** Sessions an agent drives through the bridge, as opposed to side panel chats. */
export function isAgentSession(id: string): boolean {
	return id.startsWith("bridge-");
}

const activeTouch = new Map<number, number>();
const touching = new Map<number, number>();
const bump = (m: Map<number, number>, ids: number[], d: number): void => {
	for (const id of ids) {
		const n = (m.get(id) ?? 0) + d;
		if (n > 0) m.set(id, n);
		else m.delete(id);
	}
};

export const isAgentTouching = (id: number): boolean => (touching.get(id) ?? 0) > 0;

function touchTabs(ids: number[], ms = 2000): () => void {
	bump(activeTouch, ids, 1);
	bump(touching, ids, 1);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		bump(activeTouch, ids, -1);
		const t = setTimeout(() => bump(touching, ids, -1), ms);
		(t as { unref?: () => void }).unref?.();
	};
}

export const touchTab = (id: number, ms = 2000): (() => void) => touchTabs([id], ms);

const NOTICES_KEY = "browser_session_notices";
const MAX_NOTICES = 10;

/** Something the agent should hear on its next tabs_context or session_info (the user moved a tab, ...). */
export async function addNotice(sessionId: string, text: string): Promise<void> {
	await withTableLock(async () => {
		const d = await chrome.storage.local.get(NOTICES_KEY);
		const all = (d[NOTICES_KEY] as Record<string, Array<{ at: number; text: string }>> | undefined) ?? {};
		all[sessionId] = [...(all[sessionId] ?? []), { at: Date.now(), text }].slice(-MAX_NOTICES);
		await chrome.storage.local.set({ [NOTICES_KEY]: all });
	});
}

/** Take back a notice not read yet. True when it was still waiting. */
export function dropNotice(sessionId: string, text: string): Promise<boolean> {
	return withTableLock(async () => {
		const d = await chrome.storage.local.get(NOTICES_KEY);
		const all = (d[NOTICES_KEY] as Record<string, Array<{ at: number; text: string }>> | undefined) ?? {};
		const mine = all[sessionId] ?? [];
		const i = mine.findIndex((n) => n.text === text);
		if (i < 0) return false;
		all[sessionId] = mine.filter((_, j) => j !== i);
		await chrome.storage.local.set({ [NOTICES_KEY]: all });
		return true;
	});
}

/** The session's notices, oldest first, removed as they are read. */
export function takeNotices(sessionId: string): Promise<string[]> {
	return withTableLock(async () => {
		const d = await chrome.storage.local.get(NOTICES_KEY);
		const all = (d[NOTICES_KEY] as Record<string, Array<{ at: number; text: string }>> | undefined) ?? {};
		const mine = all[sessionId] ?? [];
		if (!mine.length) return [];
		delete all[sessionId];
		await chrome.storage.local.set({ [NOTICES_KEY]: all });
		return mine.map((n) => n.text);
	});
}

/** A tab's title for a notice: quoted, one line, short. */
function tabName(tab: chrome.tabs.Tab | undefined, tabId: number): string {
	const title = (tab?.title || tab?.url || "").replace(/\s+/g, " ").slice(0, 60);
	return title ? `tab ${tabId} (${JSON.stringify(title)})` : `tab ${tabId}`;
}

type SessionTable = Record<string, PersistedSession>;
/** Old id -> new id for sessions renamed on first save, so a context holding the old id follows. */
type RenameTable = Record<string, { to: string; at: number }>;

const RENAMES_KEY = "browser_session_renames";
/** Bumped by every locked write, so a late storage.onChanged can't roll a cache back. */
const REV_KEY = "browser_sessions_rev";
const RENAME_TTL_MS = 60 * 60 * 1000;
const RELEASED_TTL_MS = 10 * 60 * 1000;
/** One lock for the table across the side panel and the service worker (same origin). */
const LOCK_NAME = "local-studio-browser-sessions";

function readStorage() {
	return chrome.storage.local.get([SESSIONS_KEY, RENAMES_KEY, REV_KEY]).then((d) => ({
		table: (d[SESSIONS_KEY] as SessionTable | undefined) ?? {},
		renames: (d[RENAMES_KEY] as RenameTable | undefined) ?? {},
		rev: (d[REV_KEY] as number | undefined) ?? 0,
	}));
}

const readTable = (): Promise<SessionTable> =>
	chrome.storage.local.get(SESSIONS_KEY).then((d) => (d[SESSIONS_KEY] as SessionTable | undefined) ?? {});

let fallbackChain: Promise<unknown> = Promise.resolve();

/** Run `fn` holding the table lock. Not reentrant: never call it from inside `fn`. */
function withTableLock<T>(fn: () => Promise<T>): Promise<T> {
	const locks = globalThis.navigator?.locks;
	if (locks) return locks.request(LOCK_NAME, fn) as unknown as Promise<T>;
	const run = fallbackChain.then(fn, fn);
	fallbackChain = run.catch(() => undefined);
	return run;
}

interface TableTx {
	table: SessionTable;
	renames: RenameTable;
}

/**
 * Read-modify-write the table under the lock. `fn` changes `tx` in place and must not take
 * the lock itself. Every instance in this context is refreshed from what was written.
 */
function mutateTable<T>(fn: (tx: TableTx) => T | Promise<T>): Promise<T> {
	return withTableLock(async () => {
		const tx = await readStorage();
		const rev = Math.max(tx.rev + 1, Date.now() * 1000);
		const before = JSON.stringify(tx.renames);
		const result = await fn(tx);
		const write: Record<string, unknown> = { [SESSIONS_KEY]: tx.table, [REV_KEY]: rev };
		if (JSON.stringify(tx.renames) !== before) write[RENAMES_KEY] = tx.renames;
		await chrome.storage.local.set(write);
		refreshInstances(tx.table, rev);
		return result;
	});
}

/** Read the table under the lock (no write): a decision that must not race a writer. */
function readTableLocked<T>(fn: (table: SessionTable) => T): Promise<T> {
	return withTableLock(async () => fn(await readTable()));
}

/** Newest table revision this context's caches reflect. */
let appliedRev = 0;

function refreshInstances(table: SessionTable, rev: number | undefined): void {
	if (rev !== undefined) {
		if (rev <= appliedRev) return;
		appliedRev = rev;
	}
	for (const inst of live) {
		const stored = table[inst.id];
		if (stored) inst.adoptState(structuredClone(stored));
	}
}

/** Keep this context's caches current when the other context writes. */
if (typeof chrome !== "undefined")
	chrome.storage?.onChanged?.addListener((changes, area) => {
		if (area !== "local" || !(SESSIONS_KEY in changes)) return;
		const table = changes[SESSIONS_KEY].newValue as SessionTable | undefined;
		if (table) refreshInstances(table, changes[REV_KEY]?.newValue as number | undefined);
	});

function ownedElsewhere(table: SessionTable, selfId: string, tabId: number): boolean {
	return Object.values(table).some((s) => s.id !== selfId && s.tabIds.includes(tabId));
}

function markLoose(s: PersistedSession, tabId: number, loose: boolean): void {
	const rest = (s.loose ?? []).filter((id) => id !== tabId);
	if (loose) {
		rest.push(tabId);
		s.grouped = (s.grouped ?? []).filter((id) => id !== tabId);
	}
	if (rest.length) s.loose = rest;
	else delete s.loose;
}

function stripTab(s: PersistedSession, tabId: number): void {
	s.tabIds = s.tabIds.filter((id) => id !== tabId);
	s.grouped = (s.grouped ?? []).filter((id) => id !== tabId);
	markLoose(s, tabId, false);
}

function fixCurrent(s: PersistedSession): void {
	if (s.currentTabId !== undefined && !s.tabIds.includes(s.currentTabId))
		s.currentTabId = s.tabIds[s.tabIds.length - 1];
}

const RETRY_MS = [40, 80, 160, 320, 500];

/** Chromium refuses tab edits while a tab is being dragged or animated; retry with fast backoff. */
async function withGroupRetry<T>(fn: () => Promise<T>): Promise<T> {
	let err: unknown;
	for (let i = 0; i <= RETRY_MS.length; i++) {
		try {
			return await fn();
		} catch (e) {
			err = e;
			if (/no (?:group|tab) with id/i.test(String(e)) || i === RETRY_MS.length) break;
			await new Promise((r) => setTimeout(r, RETRY_MS[i]));
		}
	}
	throw err;
}

/** Tab ids owned by any session. Used by the foreground guard in the service worker. */
export async function allOwnedTabIds(): Promise<Set<number>> {
	const table = await readTable();
	const ids = new Set<number>();
	for (const s of Object.values(table)) for (const id of s.tabIds) ids.add(id);
	return ids;
}

/** Summaries of all sessions, for UI. */
export async function listSessions(): Promise<PersistedSession[]> {
	return Object.values(await readTable());
}

/** Find the session that owns a tab, if any. */
export async function sessionOwningTab(tabId: number): Promise<PersistedSession | undefined> {
	return (await listSessions()).find((s) => s.tabIds.includes(tabId));
}

/** The id of the session whose home tab is `tabId`, if any. */
export async function sessionIdForTab(tabId: number): Promise<string | undefined> {
	return (await listSessions()).find((s) => s.homeTabId === tabId)?.id;
}

/**
 * Ungroup tabs sitting in "Local Studio · ..." groups that no live session owns (left behind
 * by an extension reload, which clears session storage but not the browser's groups).
 */
export async function cleanupOrphanGroups(): Promise<number> {
	const table = await readTable();
	const liveGroups = new Set<number>();
	for (const s of Object.values(table)) if (s.groupId !== undefined) liveGroups.add(s.groupId);
	const groups = await chrome.tabGroups.query({}).catch(() => []);
	let released = 0;
	for (const g of groups) {
		if (!g.title?.startsWith(`${GROUP_PREFIX} ·`) || liveGroups.has(g.id)) continue;
		const tabs = await chrome.tabs.query({ groupId: g.id }).catch(() => []);
		for (const t of tabs) {
			if (t.id === undefined) continue;
			await chrome.tabs.ungroup(t.id).catch(() => undefined);
			released++;
		}
	}
	return released;
}

const NEW_TAB_RE =
	/^(?:(?:chrome|brave|edge|vivaldi):\/\/new(?:-tab-page|tab)|opera:\/\/startpage|about:newtab)(?:[/?#]|$)/i;

/** True for built-in browser New Tab pages (Cmd+T / "+"); explicitly false for "about:blank". */
export function isBrowserNewTabUrl(url: string | undefined): boolean {
	return Boolean(url && NEW_TAB_RE.test(url));
}

function isBlankUrl(url: string | undefined): boolean {
	return !url || url === "about:blank" || isBrowserNewTabUrl(url);
}

/**
 * Tidy the session table. Dead tab ids are dropped everywhere. Bridge sessions whose
 * client is gone (`liveIds` lacks them) lose their blank tabs, are forgotten once they
 * own nothing, and have their group collapsed after `idleMs` so finished agent work
 * stops cluttering the tab strip (one click on the group closes it). Side-panel sessions
 * are left alone apart from dead ids: their tabs are the user's.
 *
 * Works from the stored entries, never this context's cached copies, and only removes ids
 * it saw dead: a tab another context adds while this runs is kept.
 */
export async function pruneSessions(
	liveIds: Set<string>,
	idleMs = 30 * 60 * 1000,
): Promise<{
	dropped: number;
	closedTabs: number;
}> {
	// Read the table before listing tabs: any id stored by then that the listing lacks is dead.
	const snapshot = await readTable();
	let allTabs: chrome.tabs.Tab[];
	try {
		allTabs = await chrome.tabs.query({});
	} catch {
		// Without a tab list every id would look dead; prune nothing this time.
		return { dropped: 0, closedTabs: 0 };
	}
	const liveTabs = new Map<number, chrome.tabs.Tab>();
	for (const t of allTabs) if (t.id !== undefined) liveTabs.set(t.id, t);
	const dead = new Set<number>();
	for (const s of Object.values(snapshot)) {
		for (const id of s.tabIds) if (!liveTabs.has(id)) dead.add(id);
		if (s.homeTabId !== undefined && !liveTabs.has(s.homeTabId)) dead.add(s.homeTabId);
	}
	// Blank tabs of abandoned bridge sessions get closed (outside the lock: tab calls are slow).
	let closedTabs = 0;
	for (const s of Object.values(snapshot)) {
		if (!s.id.startsWith("bridge-") || liveIds.has(s.id)) continue;
		for (const id of s.tabIds) {
			const tab = liveTabs.get(id);
			if (!tab || !isBlankUrl(tab.url ?? tab.pendingUrl) || tab.active) continue;
			// Local Studio's own cleanup, not the user closing the group.
			const done = touchTab(id);
			await chrome.tabs.remove(id).catch(() => undefined);
			done();
			dead.add(id);
			closedTabs++;
		}
	}
	const now = Date.now();
	const toCollapse: number[] = [];
	const droppedIds: string[] = [];
	await mutateTable(({ table }) => {
		for (const s of Object.values(table)) {
			s.tabIds = s.tabIds.filter((id) => !dead.has(id));
			fixCurrent(s);
			if (s.homeTabId !== undefined && dead.has(s.homeTabId)) s.homeTabId = undefined;
			const isBridge = s.id.startsWith("bridge-");
			if (isBridge && !liveIds.has(s.id)) {
				if (s.tabIds.length === 0) {
					delete table[s.id];
					droppedIds.push(s.id);
					continue;
				}
				const userLooking = s.tabIds.some((id) => liveTabs.get(id)?.active);
				if (s.groupId !== undefined && !userLooking && now - (s.lastUsedAt ?? 0) > idleMs)
					toCollapse.push(s.groupId);
			} else if (!isBridge && s.tabIds.length === 0 && s.homeTabId === undefined) {
				delete table[s.id];
				droppedIds.push(s.id);
			}
		}
	});
	// Instances stay: a client may hold one, and its next write recreates the entry.
	for (const groupId of toCollapse) {
		await chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
	}
	return { dropped: droppedIds.length, closedTabs };
}

/** "omp", then "omp 2", "omp 3" ...: two agents must not share a group title. */
function uniqueLabel(table: SessionTable, label: string, selfId?: string): string {
	const taken = new Set(
		Object.values(table)
			.filter((s) => s.id !== selfId)
			.map((s) => s.label),
	);
	if (!taken.has(label)) return label;
	for (let n = 2; ; n++) if (!taken.has(`${label} ${n}`)) return `${label} ${n}`;
}

function pickColor(table: SessionTable): `${chrome.tabGroups.Color}` {
	const used = new Set(Object.values(table).map((s) => s.color));
	return GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[Object.keys(table).length % GROUP_COLORS.length];
}

const tabExists = (id: number): Promise<chrome.tabs.Tab | undefined> => chrome.tabs.get(id).catch(() => undefined);
const groupTabsOf = (groupId: number): Promise<chrome.tabs.Tab[]> => chrome.tabs.query({ groupId }).catch(() => []);
const updateGroup = (id: number, p: chrome.tabGroups.UpdateProperties): Promise<unknown> =>
	chrome.tabGroups.update(id, p).catch(() => undefined);
const safeUngroup = (ids: number | [number, ...number[]]): Promise<unknown> =>
	chrome.tabs.ungroup(ids).catch(() => undefined);

/**
 * A label as plain text: no control, format or bidi characters, single spaces, at most 32
 * characters, and never the "Local Studio ·" prefix, so an agent can't pose as another group.
 */
export function sanitizeLabel(label: string): string {
	return label
		.normalize("NFKC")
		.replace(/[\t\n\r\v\f\u2028\u2029]/g, " ")
		.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, "")
		.replace(/\s+/g, " ")
		.replace(/^(local studio\s*[·:|-]\s*)+/i, "")
		.trim()
		.slice(0, 32)
		.trim();
}

export class NoTabError extends Error {
	constructor() {
		super(
			"You have no current tab. navigate with a URL opens one in your group; if you had tabs, tabs_context lists them (and says if the user took or closed one) and tabs_select picks one.",
		);
	}
}

/** One live instance per session id in this context, so concurrent clients share state. */
const instances = new Map<string, BrowserSession>();
/**
 * Every instance not yet closed, including one a rename left outside `instances` (another
 * instance already had the new id). All of them are refreshed on each write.
 */
const live = new Set<BrowserSession>();
/** Per-session FIFO queue for grouping operations so concurrent creates/adopts never create duplicate groups. */
const groupQueues = new Map<string, Promise<unknown>>();

export class BrowserSession {
	/** Read cache of the stored entry. Writes go through `update`, never by saving this whole. */
	private state: PersistedSession;

	private constructor(state: PersistedSession) {
		this.state = state;
	}

	/** @internal Replace the cache with a stored copy (see refreshInstances). */
	adoptState(state: PersistedSession): void {
		this.state = state;
	}

	get id(): string {
		return this.state.id;
	}

	get label(): string {
		return this.state.label;
	}

	get windowId(): number {
		return this.state.windowId;
	}

	/** Whether a tab is one of the user's own tabs the agent may use (kept out of the group). */
	isLoose(tabId: number): boolean {
		return this.state.loose?.includes(tabId) ?? false;
	}

	get tabIds(): number[] {
		return [...this.state.tabIds];
	}

	get currentTabId(): number | undefined {
		return this.state.currentTabId;
	}

	get homeTabId(): number | undefined {
		return this.state.homeTabId;
	}

	get groupId(): number | undefined {
		return this.state.groupId;
	}

	/** A copy of the stored record, for session_info and `local-studio-browser sessions`. */
	get record(): Readonly<PersistedSession> {
		return structuredClone(this.state);
	}

	/** True once the session was ended (by the user, the CLI or the agent); a client opens a fresh one. */
	ended = false;

	/** The tab group title this session uses ("Local Studio · claude"), whether or not it exists yet. */
	get groupName(): string {
		return `${GROUP_PREFIX} · ${this.state.label}${this.state.agentLabel ? ` · ${this.state.agentLabel}` : ""}`;
	}

	private followRename(table: SessionTable, renames: RenameTable): string {
		const cur = this.state.id;
		let id = cur;
		for (let hops = 0; !table[id] && renames[id] && hops < 8; hops++) id = renames[id].to;
		if (id !== cur) {
			if (instances.get(cur) === this) instances.delete(cur);
			if (!instances.has(id)) instances.set(id, this);
		}
		return id;
	}

	private static instanceFor(state: PersistedSession): BrowserSession {
		let session = instances.get(state.id);
		if (session) session.state = state;
		else {
			session = new BrowserSession(state);
			instances.set(state.id, session);
		}
		live.add(session);
		return session;
	}

	private async update(fn: (s: PersistedSession, table: SessionTable) => unknown): Promise<void> {
		await mutateTable(({ table, renames }) => {
			if (this.ended) return;
			const id = this.followRename(table, renames);
			let s = table[id];
			if (!s) {
				s = table[id] = structuredClone({ ...this.state, id });
				s.tabIds = s.tabIds.filter((t) => !ownedElsewhere(table, id, t));
				fixCurrent(s);
			}
			if (fn(s, table) !== false) s.lastUsedAt = Date.now();
			this.state = structuredClone(s);
		});
	}

	/** Re-read this session's stored entry into the cache. */
	private async refresh(): Promise<void> {
		const { table, renames, rev } = await readStorage();
		if (rev < appliedRev) return;
		const stored = table[this.followRename(table, renames)];
		if (stored) this.state = stored;
	}

	async setHomeTab(tabId: number): Promise<void> {
		await this.update((s, table) => {
			for (const o of Object.values(table)) if (o.id !== s.id && o.homeTabId === tabId) o.homeTabId = undefined;
			s.homeTabId = tabId;
		});
	}

	private static async openState(state: PersistedSession): Promise<BrowserSession> {
		const session = BrowserSession.instanceFor(state);
		await session.reconcile();
		return session;
	}

	/**
	 * Open (or re-adopt) a session. `windowId` is where new tabs go; for the sidepanel
	 * that is its own window, for the bridge the last focused normal window.
	 */
	static async open(id: string, label: string, windowId?: number, meta?: SessionMeta): Promise<BrowserSession> {
		const ex = instances.get(id);
		const fb = windowId === undefined && !ex && !(await readTable())[id] ? await lastFocusedWindowId() : undefined;
		return BrowserSession.openState(
			await mutateTable(({ table, renames }) => {
				let s = table[id];
				if (!s) {
					delete renames[id];
					s = table[id] = {
						id,
						label: uniqueLabel(table, ex?.label ?? label),
						color: ex?.state.color ?? pickColor(table),
						windowId: windowId ?? fb ?? ex?.windowId ?? 0,
						tabIds: [],
						createdAt: Date.now(),
						...meta,
					};
				} else {
					if (meta) Object.assign(s, meta);
					if (!ex && s.label !== label && !s.label.startsWith(`${label} `))
						s.label = uniqueLabel(table, label, id);
					if (windowId !== undefined) s.windowId = windowId;
				}
				return structuredClone(s);
			}),
		);
	}

	/**
	 * Open the session that owns `tabId` right now, decided under the lock, so an id read
	 * earlier can't recreate a session that was renamed or forgotten meanwhile.
	 */
	static async openOwnerOf(tabId: number): Promise<BrowserSession | undefined> {
		const state = await readTableLocked((table) => Object.values(table).find((s) => s.tabIds.includes(tabId)));
		return state ? BrowserSession.openState(state) : undefined;
	}

	/**
	 * Forget a session only if its stored entry owns no tabs, decided under the lock. Leaves
	 * any instance alone: a client may hold it, and its next write recreates the entry.
	 */
	static async dropIfEmpty(id: string): Promise<boolean> {
		return mutateTable(({ table }) => {
			const stored = table[id];
			if (!stored || stored.tabIds.length > 0) return false;
			delete table[id];
			return true;
		});
	}

	/** Chrome replaced a tab (prerender/instant pages commit into a new tab): follow it everywhere. */
	static async replaceTab(oldId: number, newId: number): Promise<void> {
		const owned = await mutateTable(({ table }) => {
			let hit = false;
			for (const s of Object.values(table)) {
				if (s.tabIds.includes(oldId)) {
					s.tabIds = s.tabIds.map((id) => (id === oldId ? newId : id));
					hit = true;
				}
				if (s.currentTabId === oldId) s.currentTabId = newId;
				if (s.homeTabId === oldId) s.homeTabId = newId;
			}
			return hit;
		});
		if (owned) await (await BrowserSession.openOwnerOf(newId))?.adopt(newId, false);
	}

	/**
	 * Rename a session in place (a sidepanel session gets its real id on first save). The
	 * in-memory id changes inside the same locked write, so an update queued on this instance
	 * lands on the new entry; other contexts follow the recorded rename.
	 */
	static async rename(oldId: string, newId: string): Promise<void> {
		await mutateTable(({ table, renames }) => {
			const now = Date.now();
			for (const [from, r] of Object.entries(renames)) if (now - r.at > RENAME_TTL_MS) delete renames[from];
			const state = table[oldId];
			if (!state) return;
			delete table[oldId];
			state.id = newId;
			table[newId] = state;
			renames[oldId] = { to: newId, at: now };
			const inst = instances.get(oldId);
			if (inst) {
				instances.delete(oldId);
				inst.state = structuredClone(state);
				instances.set(newId, inst);
			}
		});
	}

	/** Drop tabs that no longer exist and re-find the group if the id went stale. */
	async reconcile(): Promise<void> {
		await this.refresh();
		const seen = this.state;
		const dead = new Set<number>();
		const tabs = new Map<number, chrome.tabs.Tab>();
		await Promise.all(
			seen.tabIds.map(async (id) => {
				const t = await tabExists(id);
				if (t) tabs.set(id, t);
				else dead.add(id);
			}),
		);
		const home = seen.homeTabId;
		const hd = home !== undefined && !(await tabExists(home));
		const sg = seen.groupId;
		const claimed =
			sg !== undefined && Object.values(await readTable()).some((s) => s.id !== seen.id && s.groupId === sg);
		const g = claimed ? undefined : await this.liveGroup();
		const lost = sg !== undefined && !g ? sg : undefined;
		const found: number[] = [];
		const stray: number[] = [];
		const inG = new Set<number>();
		if (g) {
			for (const t of await groupTabsOf(g.id)) {
				if (t.id === undefined) continue;
				inG.add(t.id);
				tabs.set(t.id, t);
				if (!seen.tabIds.includes(t.id)) (isBrowserNewTabUrl(t.pendingUrl ?? t.url) ? stray : found).push(t.id);
			}
		}
		const ungroup: number[] = [];
		await this.update((s, stored) => {
			if (isAgentSession(s.id) && s.currentTabId !== undefined && dead.has(s.currentTabId))
				s.currentTabId = undefined;
			const alive = (id: number) => !dead.has(id);
			const free = (id: number) => !s.tabIds.includes(id) && !ownedElsewhere(stored, s.id, id);
			const mark = (id: number) => {
				s.grouped = [...(s.grouped ?? []), id];
			};
			s.tabIds = s.tabIds.filter(alive);
			if (s.loose) s.loose = s.loose.filter(alive);
			for (const id of g && s.loose ? s.loose.filter((id) => inG.has(id)) : []) {
				markLoose(s, id, false);
				mark(id);
			}
			for (const id of found) {
				if (free(id) && !s.released?.[id]) {
					s.tabIds.push(id);
					mark(id);
				}
			}
			for (const id of stray) if (free(id) && !isAgentTouching(id)) ungroup.push(id);
			fixCurrent(s);
			if (hd && s.homeTabId === home) s.homeTabId = undefined;
			if (lost !== undefined && s.groupId === lost) s.groupId = undefined;
		});
		if (ungroup.length) {
			const done = touchTabs(ungroup, 500);
			await safeUngroup(ungroup as [number, ...number[]]);
			done();
		}
		const cur = this.state;
		const toGroup: number[] = [];
		for (const id of cur.tabIds) {
			if (cur.loose?.includes(id)) continue;
			const t = tabs.get(id) ?? (await tabExists(id));
			if (
				!t ||
				(cur.groupId !== undefined && t.groupId === cur.groupId) ||
				(lost !== undefined && t.groupId === lost)
			)
				continue;
			if (cur.grouped?.includes(id) && !(activeTouch.get(id) ?? 0)) {
				if (isAgentSession(cur.id)) await this.userTook(id, t);
				else await this.update((s) => markLoose(s, id, true));
				continue;
			}
			toGroup.push(id);
		}
		if (toGroup.length) await this.groupTabs(toGroup);
	}

	/** The user moved one of this agent's tabs out of its group: hand it over and tell the agent. */
	async userTook(tabId: number, tab?: chrome.tabs.Tab): Promise<void> {
		await this.refresh();
		if (!this.state.tabIds.includes(tabId)) return;
		await this.update((s) => {
			stripTab(s, tabId);
			if (s.currentTabId === tabId) s.currentTabId = undefined;
			s.released = { ...(s.released ?? {}), [tabId]: Date.now() };
		});
		await detachTab(tabId, true);
		await addNotice(
			this.state.id,
			`The user took ${tabName(tab, tabId)} out of your group; it's theirs now and you can't use it.`,
		);
	}

	/**
	 * The user put one of their tabs into this agent's group, or gave it from the tab's menu ("Give this tab to ..."):
	 * it's the agent's now, in its group.
	 */
	async userGave(tabId: number, tab?: chrome.tabs.Tab, how: "moved" | "menu" = "moved"): Promise<void> {
		await this.refresh();
		if (this.state.tabIds.includes(tabId)) return;
		await this.adopt(tabId, false);
		await addNotice(
			this.state.id,
			how === "menu"
				? `The user gave you ${tabName(tab, tabId)} from the tab's menu; it is in your group now and you can use it.`
				: `The user gave you ${tabName(tab, tabId)} by moving it into your group; you can use it now.`,
		);
	}

	/** Record who and what the session serves (agent, project, name). */
	async setMeta(meta: SessionMeta): Promise<void> {
		await this.update((s) => {
			Object.assign(s, meta);
			return false;
		});
	}

	private syncGroupTitle(): Promise<unknown> {
		return this.state.groupId === undefined
			? Promise.resolve()
			: updateGroup(this.state.groupId, { title: this.groupName });
	}

	/** Name the group from the agent's side (session_info label); "" clears it. Sanitized as text. */
	async setAgentLabel(label: string): Promise<string> {
		const clean = sanitizeLabel(label);
		await this.update((s) => {
			s.agentLabel = clean || undefined;
		});
		await this.syncGroupTitle();
		return this.groupName;
	}

	/** Change the label; updates the tab group title. */
	async setLabel(label: string): Promise<void> {
		await this.update((s) => {
			s.label = label;
		});
		await this.syncGroupTitle();
	}

	/** The session's group if it still exists. */
	private liveGroup(): Promise<chrome.tabGroups.TabGroup | undefined> {
		return this.state.groupId === undefined
			? Promise.resolve(undefined)
			: chrome.tabGroups.get(this.state.groupId).catch(() => undefined);
	}

	/** Live normal window for this session (group, session window, or last focused), without creating one. */
	async normalWindowId(): Promise<number | undefined> {
		const g = await this.liveGroup();
		if (g) return g.windowId;
		const W = chrome.windows;
		if ((await W.get(this.state.windowId).catch(() => undefined))?.type === "normal") return this.state.windowId;
		const f = await W.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
		return f?.type === "normal" ? f.id : undefined;
	}

	private groupTabs(tabIds: number[]): Promise<void> {
		const unique = [...new Set(tabIds)];
		if (!unique.length) return Promise.resolve();
		const key = this.state.id;
		const next = () => this.groupTabsNow(unique);
		const run = (groupQueues.get(key) ?? Promise.resolve()).then(next, next);
		const tail = run.finally(() => {
			if (groupQueues.get(key) === tail) groupQueues.delete(key);
		});
		groupQueues.set(key, tail);
		return run;
	}

	private async groupTabsNow(tabIds: number[]): Promise<void> {
		const T = chrome.tabs;
		const G = chrome.tabGroups;
		const done = touchTabs(tabIds, 500);
		const toIds = (ts: chrome.tabs.Tab[]) => ts.map((t) => t.id!);
		const mv = (m: number[], wid: number) =>
			m.length ? withGroupRetry(() => T.move(m, { windowId: wid, index: -1 })) : undefined;
		const join = async (ids: number[], gid: number, col?: boolean) => {
			await withGroupRetry(() => T.group({ tabIds: ids as [number, ...number[]], groupId: gid }));
			if (col) await updateGroup(gid, { collapsed: true });
			await this.markGrouped(ids);
		};
		try {
			await this.refresh();
			const g = await this.liveGroup();
			const seen = this.state.groupId;
			const ok: number[] = [];
			const pending: chrome.tabs.Tab[] = [];
			for (const t of await Promise.all(tabIds.map(tabExists))) {
				if (!t || t.pinned) continue;
				if (g && t.groupId === g.id) ok.push(t.id!);
				else pending.push(t);
			}
			if (ok.length) await this.markGrouped(ok);
			if (!pending.length) return;
			const ids = toIds(pending);
			const moveDiff = (wid: number) => mv(toIds(pending.filter((t) => t.windowId !== wid)), wid);

			if (g) {
				try {
					await moveDiff(g.windowId);
					await join(ids, g.id, g.collapsed);
					return;
				} catch (err) {
					if (await this.liveGroup())
						return console.warn("[BrowserSession] joining group failed, will retry:", err);
				}
			}

			let wid: number | undefined;
			for (const w of new Set(pending.map((t) => t.windowId))) {
				const win = await chrome.windows.get(w).catch(() => undefined);
				if (!win || win.type === "normal") {
					wid = w;
					if (w === this.state.windowId) break;
				}
			}
			wid ??= await this.normalWindowId();
			if (wid === undefined) return;
			await moveDiff(wid);
			const other = toIds(pending.filter((t) => (t.groupId ?? -1) !== -1 && t.windowId === wid));
			if (other.length) await safeUngroup(other as [number, ...number[]]);
			const gid = await withGroupRetry(() =>
				T.group({ tabIds: ids as [number, ...number[]], createProperties: { windowId: wid } }),
			);
			let theirs: number | undefined;
			const setG = (s: PersistedSession) => {
				s.groupId = gid;
				s.windowId = wid;
			};
			await this.update((s) => {
				if (s.groupId !== undefined && s.groupId !== seen && s.groupId !== gid) {
					theirs = s.groupId;
					return false;
				}
				setG(s);
			});
			if (theirs !== undefined) {
				const t = theirs;
				try {
					const tg = await G.get(t);
					if (tg.windowId !== wid) await mv(ids, tg.windowId);
					return await join(ids, t, tg.collapsed);
				} catch {
					await this.update((s) => {
						if (s.groupId === t) setG(s);
					});
				}
			}
			await G.update(gid, { title: this.groupName, color: this.state.color });
			await this.markGrouped(ids);
		} catch (err) {
			console.warn("[BrowserSession] group failed:", err);
		} finally {
			done();
		}
	}

	private async markGrouped(ids: number[]): Promise<void> {
		const add = ids.filter((id) => !this.state.grouped?.includes(id));
		if (!add.length) return;
		await this.update((s) => {
			const own = add.filter((id) => s.tabIds.includes(id));
			if (!own.length) return false;
			s.grouped = [...new Set([...(s.grouped ?? []).filter((id) => s.tabIds.includes(id)), ...own])];
			return false;
		});
	}

	async createTab(url?: string, options: { capped?: boolean } = {}): Promise<chrome.tabs.Tab> {
		if (!options.capped) return this.openTab(url);
		await this.refresh();
		if (this.state.tabIds.length + this.opening >= MAX_SESSION_TABS) throw new TabLimitError();
		this.opening++;
		return this.openTab(url).finally(() => {
			this.opening--;
		});
	}

	private opening = 0;

	private async openTab(url?: string): Promise<chrome.tabs.Tab> {
		const g = await this.liveGroup();
		const windowId = g?.windowId ?? (await this.normalWindowId()) ?? (await lastFocusedWindowId());
		if (windowId !== this.state.windowId) {
			await this.update((s) => {
				s.windowId = windowId;
				return false;
			});
		}
		const max = g
			? (await groupTabsOf(g.id)).reduce((m, t) => (typeof t.index === "number" && t.index > m ? t.index : m), -1)
			: -1;
		const tab = await chrome.tabs.create({
			url: url ?? "about:blank",
			windowId,
			active: false,
			...(max >= 0 ? { index: max + 1 } : {}),
		});
		if (tab.id === undefined) throw new Error("Failed to create tab");
		const done = touchTab(tab.id, 500);
		await this.adopt(tab.id).finally(done);
		return tab;
	}

	private async claim(
		tabId: number,
		makeCurrent: boolean,
		options: { group?: boolean },
		ifFree: boolean,
	): Promise<{ id: string; label: string } | undefined> {
		const group = options.group !== false;
		let owner: { id: string; label: string } | undefined;
		await this.update((s, table) => {
			for (const other of Object.values(table)) {
				if (other.id === s.id || !other.tabIds.includes(tabId)) continue;
				if (ifFree) {
					owner = { id: other.id, label: other.label };
					return false;
				}
				stripTab(other, tabId);
				fixCurrent(other);
			}
			if (!s.tabIds.includes(tabId)) {
				s.tabIds.push(tabId);
				markLoose(s, tabId, !group);
			}
			if (makeCurrent) s.currentTabId = tabId;
			if (s.released) delete s.released[tabId];
		});
		if (!owner && group && (!ifFree || !this.state.loose?.includes(tabId))) await this.groupTabs([tabId]);
		return owner;
	}

	/** Take ownership of an existing tab (user handed it over, or a popup opened from an owned tab). */
	async adopt(tabId: number, makeCurrent = true, options: { group?: boolean } = {}): Promise<void> {
		await this.claim(tabId, makeCurrent, options, false);
	}

	/**
	 * Take a tab the user handed over by reference, unless another session owns it: the check
	 * and the claim happen under one lock, so an agent that takes the tab meanwhile keeps it.
	 * Returns that other session when it owns the tab (nothing changes then).
	 */
	adoptIfFree(
		tabId: number,
		makeCurrent = true,
		options: { group?: boolean } = {},
	): Promise<{ id: string; label: string } | undefined> {
		return this.claim(tabId, makeCurrent, options, true);
	}

	/** Release a tab without closing it. */
	async release(tabId: number, options: { clearCurrent?: boolean } = {}): Promise<void> {
		const done = touchTab(tabId);
		let loose = false;
		await this.update((s) => {
			loose = s.loose?.includes(tabId) ?? false;
			stripTab(s, tabId);
			if (options.clearCurrent && s.currentTabId === tabId) s.currentTabId = undefined;
			fixCurrent(s);
			const now = Date.now();
			const rel: Record<number, number> = { [tabId]: now };
			for (const [id, at] of Object.entries(s.released ?? {})) if (now - at < RELEASED_TTL_MS) rel[Number(id)] = at;
			s.released = rel;
		});
		await detachTab(tabId, true);
		await this.ungroup(tabId, loose);
		done();
	}

	/** Take a tab out of the session's group. A `loose` one leaves no other: the group it is in is the user's own. */
	private async ungroup(tabId: number, loose: boolean): Promise<void> {
		if (loose && (await tabExists(tabId))?.groupId !== this.state.groupId) return;
		await safeUngroup(tabId);
	}

	private requireOwned(tabId: number): void {
		if (!this.state.tabIds.includes(tabId)) throw new Error(`Tab ${tabId} is not owned by this session`);
	}

	async closeTab(tabId: number): Promise<void> {
		await this.refresh();
		this.requireOwned(tabId);
		const done = touchTab(tabId);
		await this.release(tabId);
		await chrome.tabs.remove(tabId).catch(() => undefined);
		done();
	}

	async end(options: { close?: boolean; notice?: string } = {}): Promise<{ tabs: number[]; closed: boolean }> {
		await this.refresh();
		const s = this.state;
		const tabs = [...s.tabIds];
		for (const id of tabs) {
			const done = touchTab(id);
			await detachTab(id, true);
			const loose = this.isLoose(id);
			if (options.close && !loose) await chrome.tabs.remove(id).catch(() => undefined);
			else await this.ungroup(id, loose);
			done();
		}
		await mutateTable(({ table }) => {
			delete table[s.id];
			this.ended = true;
		});
		this.forget();
		if (options.notice) await addNotice(s.id, options.notice);
		return { tabs, closed: Boolean(options.close) };
	}

	/** The stored session with this id, without creating one; undefined when there is none. */
	static async existing(id: string): Promise<BrowserSession | undefined> {
		const state = await readTableLocked((table) => table[id]);
		return state ? BrowserSession.instanceFor(state) : undefined;
	}

	/** Every instance in this context for `id`, so a rename or end reaches whoever holds one. */
	static instance(id: string): BrowserSession | undefined {
		return instances.get(id);
	}

	/** Make an owned tab the one tools act on. Does not focus anything. */
	async setCurrent(tabId: number): Promise<chrome.tabs.Tab> {
		await this.refresh();
		this.requireOwned(tabId);
		const tab = await tabExists(tabId);
		if (!tab) {
			await this.reconcile();
			throw new Error(`Tab ${tabId} no longer exists`);
		}
		await this.update((s) => {
			if (s.tabIds.includes(tabId)) s.currentTabId = tabId;
		});
		return tab;
	}

	/** The tab tools act on, or undefined when the session has no tabs yet. */
	async currentTab(): Promise<chrome.tabs.Tab | undefined> {
		await this.refresh();
		const id = this.state.currentTabId;
		if (id === undefined) return undefined;
		const tab = await tabExists(id);
		if (tab) return tab;
		await this.reconcile();
		return this.state.currentTabId === undefined ? undefined : tabExists(this.state.currentTabId);
	}

	async requireCurrentTab(): Promise<chrome.tabs.Tab> {
		const tab = await this.currentTab();
		if (tab) return tab;
		throw new NoTabError();
	}

	/** Current tab with the debugger attached, for CDP-based tools. */
	async attachedCurrentTab(): Promise<chrome.tabs.Tab> {
		const tab = await this.requireCurrentTab();
		if (tab.id === undefined) throw new Error("Tab has no id");
		if (tab.url && isRestrictedUrl(tab.url)) {
			throw new Error(`Cannot control ${tab.url}: ${restrictedReason(tab.url)}. Navigate to a website first.`);
		}
		await ensureAttached(tab.id);
		return tab;
	}

	async tabs(): Promise<TabInfo[]> {
		await this.reconcile();
		const s = this.state;
		return (await Promise.all(s.tabIds.map(tabExists)))
			.filter((t): t is chrome.tabs.Tab => t?.id !== undefined)
			.map((t) => ({
				id: t.id!,
				url: t.url ?? t.pendingUrl ?? "",
				title: t.title ?? "",
				current: t.id === s.currentTabId,
				favicon: t.favIconUrl,
				inGroup: s.groupId !== undefined && t.groupId === s.groupId,
			}));
	}

	async show(tabId?: number): Promise<void> {
		await this.refresh();
		const id = tabId ?? this.state.currentTabId;
		if (id === undefined) return;
		this.requireOwned(id);
		const t = await tabExists(id);
		if (!t) return;
		await releaseAgentViewport(id);
		await chrome.tabs.update(id, { active: true });
		await chrome.windows.update(t.windowId, { focused: true });
	}

	/** Detach debuggers but keep the record, so a reconnecting client re-adopts its tabs. */
	async suspend(): Promise<void> {
		for (const id of this.state.tabIds) await detachTab(id);
	}

	/** Detach debuggers and forget the session; tabs stay open for the user. */
	async close(): Promise<void> {
		for (const id of this.state.tabIds) await detachTab(id, true);
		await mutateTable(({ table }) => {
			delete table[this.state.id];
		});
		this.forget();
	}

	/**
	 * Forget the session only if its stored entry owns no tabs, decided under the lock (a
	 * client or the foreground guard may have just added one). True when it was forgotten.
	 */
	async closeIfEmpty(): Promise<boolean> {
		const closed = await BrowserSession.dropIfEmpty(this.state.id);
		if (closed) this.forget();
		return closed;
	}

	private forget(): void {
		if (instances.get(this.state.id) === this) instances.delete(this.state.id);
		live.delete(this);
	}
}

async function lastFocusedWindowId(): Promise<number> {
	const f = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
	if (f?.id !== undefined) return f.id;
	const win = await chrome.windows.create({ url: "about:blank", focused: false, type: "normal" });
	if (win?.id === undefined) throw new Error("Failed to create a window");
	return win.id;
}
