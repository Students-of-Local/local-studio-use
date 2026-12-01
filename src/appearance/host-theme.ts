/**
 * A host's theme (docs/host-contract.md, rules 7, 8, 11 and 12): the colors and mode the Local Studio app or another
 * host sets for the panel. Pure: `local-studio-browser theme host` checks and repairs a theme with it before saving,
 * and the panel reads the saved file through the same checks. A theme is data only (D10): two palettes and a mode, no
 * code, URLs or selectors, so any field this file doesn't name is refused.
 */

import {
	accentInk,
	contrast,
	DEFAULT_PRESET,
	isAccent,
	mix,
	type Palette,
	type Preset,
	resolveTheme,
	type ThemeChoice,
	textOn,
} from "./palettes.js";
import { paletteVariables, SHAPE_PAIRS, TEXT_PAIRS } from "./tokens.js";

export type HostMode = "system" | "light" | "dark";

export interface HostTheme {
	host: string;
	label: string;
	mode: HostMode;
	light: Palette;
	dark: Palette;
}

/** One host's entry in host-theme.json: its theme and when it was set (ISO 8601). */
export interface HostThemeEntry extends HostTheme {
	setAt: string;
}

/** A color the check changed so the palette reaches the presets' contrast: `field` is `light.text` and the like. */
export interface HostThemeRepair {
	field: string;
	from: string;
	to: string;
	reason: string;
}

/** A field that is missing, malformed or not part of a theme. `field` names it (`light.accent`). */
export class HostThemeError extends Error {
	constructor(
		readonly field: string,
		message: string,
	) {
		super(`${field}: ${message}`);
		this.name = "HostThemeError";
	}
}

export const HOST_ID = /^[a-z0-9-]{1,40}$/;
export const LABEL_MAX = 60;
const MODES: readonly HostMode[] = ["system", "light", "dark"];
const TOP_FIELDS = ["host", "label", "mode", "light", "dark"];
type Color = keyof Palette;
const REQUIRED: readonly Color[] = ["bg", "panel", "text", "muted", "border", "accent", "accentText", "danger"];
const OPTIONAL: readonly Color[] = ["soft", "hover"];
const AA = 4.5;

export const isHostId = (value: unknown): value is string => typeof value === "string" && HOST_ID.test(value);

/** The label as the panel shows it ("Following Local Studio"), or undefined when it is empty, too long or holds control characters. */
export function cleanLabel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const label = value.trim();
	if (!label || label.length > LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) return undefined;
	return label;
}

function parsePalette(raw: unknown, mode: "light" | "dark"): Palette {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new HostThemeError(mode, "give an object of #rrggbb colors");
	const value = raw as Record<string, unknown>;
	for (const key of Object.keys(value)) {
		if (!REQUIRED.includes(key as Color) && !OPTIONAL.includes(key as Color))
			throw new HostThemeError(`${mode}.${key}`, "is not a palette color; a theme holds only colors and a mode");
	}
	const palette: Partial<Palette> = {};
	for (const key of [...REQUIRED, ...OPTIONAL]) {
		const color = value[key];
		if (color === undefined) {
			if (REQUIRED.includes(key)) throw new HostThemeError(`${mode}.${key}`, "is required");
			continue;
		}
		if (!isAccent(color)) throw new HostThemeError(`${mode}.${key}`, "give the color as #rrggbb");
		palette[key] = color.toLowerCase();
	}
	return palette as Palette;
}

const passes = (color: string, surfaces: string[], target: number) =>
	surfaces.every((s) => contrast(color, s) >= target);

/** The quiet fill and the hover fill the panel draws with this text color (tokens.ts computes the same when absent). */
const fills = (p: Palette) => [p.soft ?? mix(p.panel, p.text, 0.05), p.hover ?? mix(p.panel, p.text, 0.1)];

/**
 * The palette with every pair the presets pass brought up to it: text 4.5:1 on the page, the card and the fills;
 * muted text and the danger color 4.5:1 on the page and the card; button text 4.5:1 on the accent. The focus ring
 * and control edges are computed from these (`accentInk`, `controlEdge`) and reach 3:1 once the text does.
 */
function repairPalette(input: Palette, mode: "light" | "dark", repairs: HostThemeRepair[]): Palette {
	const p: Palette = { ...input };
	const fix = (field: Color, to: string, reason: string) => {
		const from = p[field];
		if (from === undefined || from === to) return;
		repairs.push({ field: `${mode}.${field}`, from, to, reason });
		p[field] = to;
	};
	if (!passes(p.text, [p.bg, p.panel, ...fills(p)], AA))
		fix("text", textOn(p.bg), "text below 4.5:1 on bg, panel or a fill");
	if (p.soft && contrast(p.text, p.soft) < AA) fix("soft", mix(p.panel, p.text, 0.05), "text below 4.5:1 on soft");
	if (p.hover && contrast(p.text, p.hover) < AA) fix("hover", mix(p.panel, p.text, 0.1), "text below 4.5:1 on hover");
	const secondary = fills(p)[0];
	if (!passes(p.muted, [p.bg, p.panel, secondary], AA))
		fix("muted", accentInk(p.muted, [p.bg, p.panel, secondary], p.text), "muted below 4.5:1 on bg, panel or soft");
	if (contrast(p.accentText, p.accent) < AA) fix("accentText", textOn(p.accent), "accentText below 4.5:1 on accent");
	if (!passes(p.danger, [p.bg, p.panel], AA))
		fix("danger", accentInk(p.danger, [p.bg, p.panel], p.text), "danger below 4.5:1 on bg or panel");
	return p;
}

/** Every pair the presets are tested for (test/appearance.test.mjs), on this palette. Throws naming the first that falls short. */
function assertReadable(p: Palette, mode: "light" | "dark"): void {
	const vars = paletteVariables(p);
	for (const [pairs, target] of [
		[TEXT_PAIRS, AA],
		[SHAPE_PAIRS, 3],
	] as const) {
		for (const [fg, bg] of pairs) {
			const ratio = contrast(vars[fg], vars[bg]);
			if (ratio < target)
				throw new HostThemeError(
					mode,
					`${fg} on ${bg} reaches ${ratio.toFixed(2)}:1 after repair, below ${target}:1; give a page and card both light or both dark`,
				);
		}
	}
}

/**
 * Check one host's theme and repair its contrast. `ids` are the host id and label from the command line; the input may
 * repeat them, and a different value there is refused. Throws HostThemeError naming the field.
 */
export function checkHostTheme(
	raw: unknown,
	ids: { host: unknown; label: unknown },
): { theme: HostTheme; repairs: HostThemeRepair[] } {
	if (!isHostId(ids.host))
		throw new HostThemeError("host", "give an id of 1 to 40 lowercase letters, digits or dashes");
	const label = cleanLabel(ids.label);
	if (!label) throw new HostThemeError("label", `give 1 to ${LABEL_MAX} characters of plain text`);
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new HostThemeError("theme", "give a JSON object with mode, light and dark");
	const value = raw as Record<string, unknown>;
	for (const key of Object.keys(value)) {
		if (!TOP_FIELDS.includes(key))
			throw new HostThemeError(key, "is not part of a host theme; a theme holds only colors and a mode");
	}
	if (value.host !== undefined && value.host !== ids.host)
		throw new HostThemeError("host", `the file says ${JSON.stringify(value.host)}, the command ${ids.host}`);
	if (value.label !== undefined && cleanLabel(value.label) !== label)
		throw new HostThemeError("label", "the file's label differs from the command's");
	if (!MODES.includes(value.mode as HostMode)) throw new HostThemeError("mode", "give system, light or dark");
	const repairs: HostThemeRepair[] = [];
	const light = repairPalette(parsePalette(value.light, "light"), "light", repairs);
	const dark = repairPalette(parsePalette(value.dark, "dark"), "dark", repairs);
	assertReadable(light, "light");
	assertReadable(dark, "dark");
	return { theme: { host: ids.host, label, mode: value.mode as HostMode, light, dark }, repairs };
}

/**
 * The entries of a parsed host-theme.json, each checked again as `set` checks it: a file edited by hand never draws an
 * unchecked color. An entry that fails is left out and named in `problems`.
 */
export function parseHostThemeFile(raw: unknown): { entries: HostThemeEntry[]; problems: string[] } {
	const hosts = (raw as { hosts?: unknown } | null)?.hosts;
	if (!Array.isArray(hosts)) return { entries: [], problems: ["it has no hosts list"] };
	const entries: HostThemeEntry[] = [];
	const problems: string[] = [];
	for (const [i, item] of hosts.entries()) {
		const { setAt, ...rest } = (item ?? {}) as Record<string, unknown>;
		if (typeof setAt !== "string" || Number.isNaN(Date.parse(setAt))) {
			problems.push(`hosts[${i}].setAt: not a time`);
			continue;
		}
		try {
			const { theme } = checkHostTheme(rest, { host: rest.host, label: rest.label });
			if (entries.some((e) => e.host === theme.host)) problems.push(`hosts[${i}]: ${theme.host} appears twice`);
			else entries.push({ ...theme, setAt });
		} catch (err) {
			problems.push(`hosts[${i}].${err instanceof HostThemeError ? err.message : String(err)}`);
		}
	}
	return { entries, problems };
}

/** Rule 11: the newest `set` applies. Ties go to the later entry, the one written last. */
export function newestHostTheme(entries: readonly HostThemeEntry[]): HostThemeEntry | undefined {
	let newest: HostThemeEntry | undefined;
	for (const entry of entries) if (!newest || Date.parse(entry.setAt) >= Date.parse(newest.setAt)) newest = entry;
	return newest;
}

/** Where the extension keeps the host theme the native host last sent (`{"type": "host-theme"}`, rule 10). */
export const HOST_THEME_KEY = "local-studio.host-theme";

/**
 * The theme the native host sent, checked again as `set` checks it, for the extension to store; undefined for anything
 * that isn't one (rule 13). The panel reads only what passed this, so it loads none of the checks.
 */
export function checkedHostTheme(raw: unknown): HostThemeEntry | undefined {
	const { setAt, ...rest } = (raw ?? {}) as Record<string, unknown>;
	try {
		const { theme } = checkHostTheme(rest, { host: rest.host, label: rest.label });
		return typeof setAt === "string" ? { ...theme, setAt } : undefined;
	} catch {
		return undefined;
	}
}

/** What the panel draws and why. */
export interface DrawnTheme {
	from: "person" | "host" | "default";
	palettes: Preset;
	/** The host theme when there is one: drawn, or offered in Appearance after a pick. */
	host?: HostTheme;
	/** The host theme's mode, while it applies. */
	mode?: HostMode;
}

/**
 * Rule 9, first match wins: the person's own pick in Appearance, then the host theme, then the default (the pages' theme
 * the panel started from, else the default preset). `mode` is the host theme's mode while it applies: the person has
 * never chosen Light, Dark or Match system (`modePicked`), so an explicit Match system is never mistaken for no choice.
 */
export function drawnTheme(
	pick: ThemeChoice | undefined,
	host: HostTheme | undefined,
	fallback?: ThemeChoice,
	modePicked?: boolean,
): DrawnTheme {
	// A stored value without palettes is no host theme: the panel always draws (rule 13).
	if (pick || !host?.dark)
		return {
			from: pick ? "person" : "default",
			palettes: resolveTheme(pick ?? fallback ?? { preset: DEFAULT_PRESET }),
			host,
		};
	return { from: "host", palettes: host, host, mode: modePicked ? undefined : host.mode };
}
