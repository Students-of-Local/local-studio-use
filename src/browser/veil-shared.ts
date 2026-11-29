/**
 * What the in-use veil shares between extension contexts: its on/off setting (Settings > Agents)
 * and, per tab, the tag name of the element it draws in. The page readers (get_page_html,
 * inspect_page) leave that element out of what they return. The tag is random per document,
 * so a page cannot find the veil by a fixed name, and it lives in session storage, so the side
 * panel and a restarted worker know it too.
 */

export const VEIL_ENABLED_KEY = "veil_enabled";
/** The pointer character that shows where the agent acts (Settings > Agents); off keeps the glow and label. */
export const POINTER_ENABLED_KEY = "veil_pointer";
/** The side panel's Light / Dark / System switch, mirrored where the worker can read it (appearance/mode.ts). */
export const MODE_MIRROR_KEY = "local-studio.mode";
const TAGS_KEY = "veil_tags";

/** An on/off setting in local storage: on unless turned off. */
const flag = (key: string) =>
	[
		async () => (await chrome.storage.local.get(key))[key] !== false,
		async (on: boolean) => chrome.storage.local.set({ [key]: on }),
	] as const;

export const [isVeilEnabled, setVeilEnabled] = flag(VEIL_ENABLED_KEY);
export const [isPointerEnabled, setPointerEnabled] = flag(POINTER_ENABLED_KEY);

/** A fresh tag name: two runs of lowercase letters joined by a hyphen (a valid custom element name). */
export function newVeilTag(random: () => number = Math.random): string {
	const letters = (n: number) =>
		Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
	return `${letters(5)}-${letters(6)}`;
}

/** Whether a string is a tag `newVeilTag` makes; anything else is never put into page code. */
export function isVeilTag(tag: unknown): tag is string {
	return typeof tag === "string" && /^[a-z]{5}-[a-z]{6}$/.test(tag);
}

const cache = new Map<number, string>();
/** In-flight local writes per tabId so onChanged echoes and cross-context events never clobber local state. */
const pending = new Map<number, { count: number; tag: string | undefined }>();
let loaded: Promise<void> | undefined;
let watchedOn: unknown;

async function readTags(): Promise<Record<string, string>> {
	try {
		return ((await chrome.storage.session.get(TAGS_KEY))[TAGS_KEY] as Record<string, string> | undefined) ?? {};
	} catch {
		return {};
	}
}

function applyPending(): void {
	for (const [id, entry] of pending) {
		if (entry.tag) cache.set(id, entry.tag);
		else cache.delete(id);
	}
}

function watchTags(): void {
	if (watchedOn === chrome.storage) return;
	watchedOn = chrome.storage;
	cache.clear();
	pending.clear();
	loaded = undefined;
	chrome.storage?.onChanged?.addListener((changes, area) => {
		if (area !== "session" || !(TAGS_KEY in changes)) return;
		const next = (changes[TAGS_KEY]?.newValue as Record<string, string> | undefined) ?? {};
		cache.clear();
		for (const [id, tag] of Object.entries(next)) if (isVeilTag(tag)) cache.set(Number(id), tag);
		applyPending();
		loaded = Promise.resolve();
	});
}

async function ensureTagsLoaded(): Promise<void> {
	watchTags();
	if (!loaded) {
		const load = chrome.storage.session
			.get(TAGS_KEY)
			.then((data) => {
				if (loaded !== load) return;
				const tags = (data[TAGS_KEY] as Record<string, string> | undefined) ?? {};
				for (const [id, tag] of Object.entries(tags)) {
					const num = Number(id);
					if (isVeilTag(tag) && !pending.has(num)) cache.set(num, tag);
				}
			})
			.catch(() => {
				if (loaded === load) loaded = undefined;
			});
		loaded = load;
	}
	await loaded;
}

/** The veil tag in use on a tab, or undefined when no veil is drawn there. */
export async function veilTag(tabId: number): Promise<string | undefined> {
	watchTags();
	const known = cache.get(tabId);
	if (known) return known;
	await ensureTagsLoaded();
	const tag = cache.get(tabId);
	return isVeilTag(tag) ? tag : undefined;
}

let writes: Promise<unknown> = Promise.resolve();

/** Record (or with undefined, forget) a tab's veil tag. Writes go one at a time. */
export function rememberVeilTag(tabId: number, tag: string | undefined): Promise<void> {
	watchTags();
	const prev = pending.get(tabId);
	pending.set(tabId, { count: (prev?.count ?? 0) + 1, tag });
	if (tag) cache.set(tabId, tag);
	else cache.delete(tabId);
	const write = writes.then(async () => {
		try {
			const tags = await readTags();
			const existing = tags[tabId];
			if ((existing ?? undefined) === tag) return;
			if (tag) tags[tabId] = tag;
			else delete tags[tabId];
			await chrome.storage.session.set({ [TAGS_KEY]: tags }).catch(() => undefined);
		} finally {
			const cur = pending.get(tabId);
			if (cur) {
				if (cur.count <= 1) pending.delete(tabId);
				else cur.count--;
			}
		}
	});
	writes = write.catch(() => undefined);
	return write;
}

/** Every tab a veil tag is stored for: what a restarted worker clears. */
export async function storedVeilTags(): Promise<Array<[number, string]>> {
	return Object.entries(await readTags())
		.filter(([, tag]) => isVeilTag(tag))
		.map(([id, tag]) => [Number(id), tag]);
}
