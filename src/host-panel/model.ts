/**
 * A host's own panel sections and Settings layout (docs/host-contract.md, rules 14 to 19). Shared by the CLI, which
 * refuses a bad `panel host set` with exit 2, and the side panel, which draws only the parts of a hand-edited file
 * that pass the same checks. Pure data checks: no file or browser API, so both import it.
 *
 * A host ships no code into the extension (Manifest V3 loads none, D77): a section is either a page the host serves on
 * loopback, drawn in a sandboxed frame, or text cards whose actions only open links. D10's limit holds: a host can hide,
 * order and rename Settings sections, but never hide Agents, Sites or Privacy.
 */

/** The Settings sections a host can name, in the panel's own order. */
export const SETTINGS_SECTION_IDS = [
	"providers",
	"agents",
	"connections",
	"skills",
	"sites",
	"dictation",
	"privacy",
	"appearance",
	"costs",
	"about",
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

/** They hold the safety controls: a `hide` naming one is ignored (rule 15). */
export const UNHIDEABLE_SECTION_IDS: readonly SettingsSectionId[] = ["agents", "sites", "privacy"];

export const isSettingsSectionId = (value: unknown): value is SettingsSectionId =>
	typeof value === "string" && (SETTINGS_SECTION_IDS as readonly string[]).includes(value);

/** A host id, and a section id inside one host. */
export const isHostId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-z0-9-]{1,40}$/.test(value);

export const MAX_SECTIONS = 8;
export const MAX_CARDS = 10;
export const MAX_ACTIONS = 3;
const MAX_NAME = 40;
const MAX_TITLE = 80;
const MAX_BODY = 1000;

/** `http` on 127.0.0.1, [::1] or localhost, any port, no user name or password (rule 16). */
export function isLoopbackUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return (
		url.protocol === "http:" &&
		(url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") &&
		url.username === "" &&
		url.password === ""
	);
}

/**
 * Whether the panel draws a `localstudio:` link as a button. The CLI passes one built on src/links/parse.ts that also
 * refuses `localstudio://shortcut/...`, because a card's action runs no commands (rule 18).
 */
export type DrawsLink = (open: string) => boolean;

/** What a card's action may open: a loopback page or a `localstudio:` link (rule 18) that `drawsLink` accepts. */
export function isActionTarget(value: unknown, drawsLink?: DrawsLink): value is string {
	if (isLoopbackUrl(value)) return true;
	if (typeof value !== "string" || !/^localstudio:/i.test(value)) return false;
	if (drawsLink) return drawsLink(value);
	try {
		return new URL(value).protocol === "localstudio:";
	} catch {
		return false;
	}
}

export interface HostAction {
	label: string;
	open: string;
}

export interface HostCard {
	title: string;
	body: string;
	actions: HostAction[];
}

export type HostSection =
	| { id: string; title: string; kind: "frame"; url: string }
	| { id: string; title: string; kind: "cards"; cards: HostCard[] };

export interface HostSettingsLayout {
	hide: string[];
	order: string[];
	rename: Record<string, string>;
}

/** One host's entry in `host-panel.json`. Unknown and unhideable ids stay in `settings` so `doctor` can name them. */
export interface HostPanelEntry {
	host: string;
	label?: string;
	settings: HostSettingsLayout;
	sections: HostSection[];
	/** When the host last ran `panel host set` (ISO 8601). */
	setAt?: string;
}

/** A field and what is wrong with it: `sections[0].url` is not loopback http. */
export interface PanelIssue {
	field: string;
	message: string;
}

export interface PanelCheck {
	/** The parts that passed. A refused section is left out; the rest of the entry still draws. */
	entry: HostPanelEntry;
	/** Malformed fields: `panel host set` saves nothing when there is one. */
	refused: PanelIssue[];
	/** Well-formed but ignored: an unknown Settings id, or a `hide` of agents, sites or privacy. `doctor` warns. */
	ignored: PanelIssue[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Plain text of 1 to `max` characters with no control characters (a body may hold line breaks). */
function isText(value: unknown, max: number, lines = false): value is string {
	if (typeof value !== "string" || value.trim() === "" || value.length > max) return false;
	return !(lines ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value);
}

function checkSettings(raw: unknown, refused: PanelIssue[], ignored: PanelIssue[]): HostSettingsLayout {
	const layout: HostSettingsLayout = { hide: [], order: [], rename: {} };
	if (raw === undefined) return layout;
	if (!isObject(raw)) {
		refused.push({ field: "settings", message: "must be an object" });
		return layout;
	}
	const known = (field: string, id: string) => {
		if (isSettingsSectionId(id)) return true;
		ignored.push({ field, message: `"${id}" is not a Settings section (${SETTINGS_SECTION_IDS.join(", ")})` });
		return false;
	};
	for (const key of ["hide", "order"] as const) {
		const list = raw[key];
		if (list === undefined) continue;
		if (!Array.isArray(list) || !list.every((id) => typeof id === "string" && id.length <= MAX_NAME)) {
			refused.push({ field: `settings.${key}`, message: "must be a list of section ids" });
			continue;
		}
		for (const id of new Set(list as string[])) {
			layout[key].push(id);
			if (!known(`settings.${key}`, id)) continue;
			if (key === "hide" && UNHIDEABLE_SECTION_IDS.includes(id as SettingsSectionId))
				ignored.push({ field: "settings.hide", message: `"${id}" holds safety controls and cannot be hidden` });
		}
	}
	const rename = raw.rename;
	if (rename !== undefined) {
		if (!isObject(rename)) refused.push({ field: "settings.rename", message: "must be an object of id to name" });
		else
			for (const [id, name] of Object.entries(rename)) {
				if (!isText(name, MAX_NAME)) {
					refused.push({
						field: `settings.rename.${id}`,
						message: `must be plain text of 1 to ${MAX_NAME} characters`,
					});
					continue;
				}
				layout.rename[id] = name;
				if (known("settings.rename", id) && UNHIDEABLE_SECTION_IDS.includes(id as SettingsSectionId))
					ignored.push({
						field: "settings.rename",
						message: `"${id}" holds safety controls and cannot be renamed`,
					});
			}
	}
	return layout;
}

function checkCard(raw: unknown, field: string, refused: PanelIssue[], drawsLink?: DrawsLink): HostCard | undefined {
	if (!isObject(raw)) return void refused.push({ field, message: "must be an object" });
	const before = refused.length;
	if (!isText(raw.title, MAX_TITLE))
		refused.push({ field: `${field}.title`, message: `must be plain text of 1 to ${MAX_TITLE} characters` });
	if (!isText(raw.body, MAX_BODY, true))
		refused.push({ field: `${field}.body`, message: `must be plain text of 1 to ${MAX_BODY} characters` });
	const actions: HostAction[] = [];
	if (raw.actions !== undefined && (!Array.isArray(raw.actions) || raw.actions.length > MAX_ACTIONS))
		refused.push({ field: `${field}.actions`, message: `must be a list of at most ${MAX_ACTIONS} actions` });
	else
		for (const [i, action] of ((raw.actions as unknown[] | undefined) ?? []).entries()) {
			const at = `${field}.actions[${i}]`;
			if (!isObject(action)) refused.push({ field: at, message: "must be an object" });
			else if (!isText(action.label, MAX_NAME))
				refused.push({ field: `${at}.label`, message: `must be plain text of 1 to ${MAX_NAME} characters` });
			else if (!isActionTarget(action.open, drawsLink))
				refused.push({
					field: `${at}.open`,
					message: drawsLink
						? "must be a loopback http URL or a localstudio: link the panel draws as a button (no shortcut links)"
						: "must be a loopback http URL or a localstudio: link",
				});
			else actions.push({ label: action.label, open: action.open });
		}
	if (refused.length > before) return undefined;
	return { title: raw.title as string, body: raw.body as string, actions };
}

function checkSection(
	raw: unknown,
	field: string,
	refused: PanelIssue[],
	drawsLink?: DrawsLink,
): HostSection | undefined {
	if (!isObject(raw)) return void refused.push({ field, message: "must be an object" });
	const before = refused.length;
	if (!isHostId(raw.id)) refused.push({ field: `${field}.id`, message: "must match [a-z0-9-]{1,40}" });
	if (!isText(raw.title, MAX_NAME))
		refused.push({ field: `${field}.title`, message: `must be plain text of 1 to ${MAX_NAME} characters` });
	const id = raw.id as string;
	const title = raw.title as string;
	if (raw.kind === "frame") {
		if (!isLoopbackUrl(raw.url))
			refused.push({ field: `${field}.url`, message: "must be http on 127.0.0.1, [::1] or localhost" });
		return refused.length > before ? undefined : { id, title, kind: "frame", url: raw.url as string };
	}
	if (raw.kind === "cards") {
		const cards: HostCard[] = [];
		if (!Array.isArray(raw.cards) || raw.cards.length === 0 || raw.cards.length > MAX_CARDS)
			refused.push({ field: `${field}.cards`, message: `must be a list of 1 to ${MAX_CARDS} cards` });
		else
			for (const [i, card] of raw.cards.entries()) {
				const checked = checkCard(card, `${field}.cards[${i}]`, refused, drawsLink);
				if (checked) cards.push(checked);
			}
		return refused.length > before ? undefined : { id, title, kind: "cards", cards };
	}
	refused.push({ field: `${field}.kind`, message: 'must be "frame" or "cards"' });
	return undefined;
}

/**
 * Check one host's panel input (`panel host set`) or saved entry (the panel and `doctor` reading `host-panel.json`).
 * `host` is the id the host gave with `--host`, or the saved entry's own; an input that names another host is refused.
 * Unknown top-level fields are dropped, so a newer host's extra field never breaks an older helper. `drawsLink`, when
 * given, narrows which `localstudio:` links a card's action may open.
 */
export function checkHostPanel(raw: unknown, host: string, drawsLink?: DrawsLink): PanelCheck {
	const refused: PanelIssue[] = [];
	const ignored: PanelIssue[] = [];
	const entry: HostPanelEntry = { host, settings: { hide: [], order: [], rename: {} }, sections: [] };
	if (!isHostId(host)) refused.push({ field: "host", message: "must match [a-z0-9-]{1,40}" });
	if (!isObject(raw)) {
		refused.push({ field: "(input)", message: "must be a JSON object" });
		return { entry, refused, ignored };
	}
	if (raw.host !== undefined && raw.host !== host)
		refused.push({ field: "host", message: `names "${String(raw.host)}", not --host ${host}` });
	if (raw.label !== undefined) {
		if (isText(raw.label, MAX_NAME)) entry.label = raw.label;
		else refused.push({ field: "label", message: `must be plain text of 1 to ${MAX_NAME} characters` });
	}
	entry.settings = checkSettings(raw.settings, refused, ignored);
	if (raw.sections !== undefined) {
		if (!Array.isArray(raw.sections) || raw.sections.length > MAX_SECTIONS)
			refused.push({ field: "sections", message: `must be a list of at most ${MAX_SECTIONS} sections` });
		else
			for (const [i, section] of raw.sections.entries()) {
				const checked = checkSection(section, `sections[${i}]`, refused, drawsLink);
				if (!checked) continue;
				if (entry.sections.some((s) => s.id === checked.id))
					refused.push({ field: `sections[${i}].id`, message: `"${checked.id}" is used twice` });
				else entry.sections.push(checked);
			}
	}
	if (typeof raw.setAt === "string" && !Number.isNaN(Date.parse(raw.setAt))) entry.setAt = raw.setAt;
	return { entry, refused, ignored };
}

/** Every host's entry in a saved `host-panel.json` (`{"hosts": [...]}`), each checked; a refused part draws nothing. */
export function checkSavedPanels(hosts: unknown): HostPanelEntry[] {
	const seen = new Set<string>();
	const entries: HostPanelEntry[] = [];
	for (const raw of Array.isArray(hosts) ? hosts : []) {
		const host = isObject(raw) ? raw.host : undefined;
		if (!isHostId(host) || seen.has(host)) continue;
		seen.add(host);
		entries.push(checkHostPanel(raw, host).entry);
	}
	return entries;
}

/** Settings as the panel draws it with no host: three groups (src/dialogs/settings-sections.ts). */
export const DEFAULT_SETTINGS_GROUPS: readonly (readonly SettingsSectionId[])[] = [
	["providers", "agents", "connections"],
	["skills", "sites", "dictation"],
	["privacy", "appearance", "costs", "about"],
];

/** The layout that applies: the newest `set` among the hosts (an entry without a time counts as oldest). */
export function activeLayout(entries: readonly HostPanelEntry[]): HostSettingsLayout | undefined {
	const time = (e: HostPanelEntry) => (e.setAt ? Date.parse(e.setAt) : 0);
	return [...entries].sort((a, b) => time(b) - time(a))[0]?.settings;
}

/**
 * Settings' groups after a host's layout (rule 15). Sections named in `order` come first, as one group in that order;
 * the rest keep their own groups and order. A hidden section is left out, except agents, sites and privacy, which
 * always draw. `title` is the host's name for the section; agents, sites and privacy keep their own names, and unknown
 * ids are ignored.
 */
export function settingsLayout(layout?: HostSettingsLayout): Array<Array<{ id: SettingsSectionId; title?: string }>> {
	const hidden = new Set(
		(layout?.hide ?? []).filter((id) => isSettingsSectionId(id) && !UNHIDEABLE_SECTION_IDS.includes(id)),
	);
	const first = [...new Set((layout?.order ?? []).filter(isSettingsSectionId))].filter((id) => !hidden.has(id));
	const groups = [
		first,
		...DEFAULT_SETTINGS_GROUPS.map((g) => g.filter((id) => !hidden.has(id) && !first.includes(id))),
	];
	const rename = layout?.rename ?? {};
	return groups
		.filter((g) => g.length > 0)
		.map((g) =>
			g.map((id) =>
				Object.hasOwn(rename, id) && isText(rename[id], MAX_NAME) && !UNHIDEABLE_SECTION_IDS.includes(id)
					? { id, title: rename[id] }
					: { id },
			),
		);
}

/** The panel menu's host groups (rule 19): each host with sections, under its label (its id when it gave none). */
export function hostMenu(
	entries: readonly HostPanelEntry[],
): Array<{ host: string; label: string; sections: HostSection[] }> {
	return entries
		.filter((e) => e.sections.length > 0)
		.map((e) => ({ host: e.host, label: e.label ?? e.host, sections: e.sections }));
}

/** What a frame gets on load and on every theme change (rule 17): the variables the panel itself paints. */
export interface ThemeMessage {
	type: "local-studio-theme";
	mode: "light" | "dark";
	variables: Record<string, string>;
}

export const themeMessage = (dark: boolean, variables: Record<string, string>): ThemeMessage => ({
	type: "local-studio-theme",
	mode: dark ? "dark" : "light",
	variables: { ...variables },
});
