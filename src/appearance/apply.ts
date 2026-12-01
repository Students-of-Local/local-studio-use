/**
 * Puts the theme on the side panel: sets mini-lit's tokens as inline custom properties on <html>, which win over the
 * stylesheet's, and follows the Light / Dark / System switch (the `dark` class) and the system setting. The theme is
 * the person's pick, else the host theme, else the default (drawnTheme, docs/host-contract.md rule 9). Applies at
 * once, also when the native host sends a new host theme (rule 10); nothing reloads.
 */

import { connectStatus } from "../connect/client.js";
import { type DrawnTheme, drawnTheme, HOST_THEME_KEY, type HostTheme } from "./host-theme.js";
import { type Mode, mirrorMode, setFallbackMode } from "./mode.js";
import type { ThemeChoice } from "./palettes.js";
import { APPEARANCE_KEY, paletteVariables, parseChoice } from "./tokens.js";

/** The person's own pick in Appearance: what extension storage holds, if anything. */
let pick: ThemeChoice | undefined;
/** The pages' theme (`local-studio-browser theme`), drawn when there is no pick and no host theme. Never saved: it is not a pick. */
let seeded: ThemeChoice | undefined;
/** The pages' mode: the last fallback before dark, under the host theme's (rule 9). Never saved either (spec-standards-F1). */
let seedMode: Mode | undefined;
let host: HostTheme | undefined;
/** The person chose Light, Dark or Match system in Appearance, saved as `modePicked` with the choice (rule 9). */
let modePicked = false;
let applied: string[] = [];
const listeners = new Set<(choice: ThemeChoice) => void>();

/** What the panel draws now and why: the person's pick, the host theme or the default. */
export function drawnAppearance(): DrawnTheme {
	return drawnTheme(pick, host, seeded, modePicked);
}

function paint(): void {
	const root = document.documentElement;
	for (const name of applied) root.style.removeProperty(name);
	const drawn = drawnAppearance();
	setFallbackMode(drawn.mode ?? seedMode);
	const vars = paletteVariables(drawn.palettes[root.classList.contains("dark") ? "dark" : "light"]);
	for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
	applied = Object.keys(vars);
	// For static/theme-loader.js, which runs before the stored theme can be read.
	try {
		localStorage.setItem(root.classList.contains("dark") ? "tk-paint-dark" : "tk-paint-light", JSON.stringify(vars));
	} catch {
		// Storage is full or blocked: the first frame uses the stylesheet's colors.
	}
}

export function currentAppearance(): ThemeChoice {
	return pick ?? seeded ?? { preset: "standard" };
}

/** Paint, and tell Appearance the choice changed. The light/dark switch only paints. */
function changed(): void {
	paint();
	for (const listener of listeners) listener(currentAppearance());
}

/**
 * Paint this choice now without saving it: the color box fires this while a person drags. Undefined drops the person's
 * pick, so the host theme or the default applies again (Appearance's way back to the host theme).
 */
export function previewAppearance(choice: ThemeChoice | undefined): void {
	pick = choice;
	changed();
}

/**
 * Use this pick now (undefined: none, so the host theme applies again) and keep it in extension storage, with
 * `modePicked` once the person has chosen a mode (`mode` true). Stored without a preset, there is no color pick.
 */
export function saveChoice(choice: ThemeChoice | undefined, mode?: boolean): Promise<void> {
	modePicked ||= mode === true;
	previewAppearance(choice);
	return chrome.storage.local.set({ [APPEARANCE_KEY]: { ...pick, ...(modePicked && { modePicked }) } });
}

export function onAppearance(listener: (choice: ThemeChoice) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * A panel with no saved choice starts from the one `local-studio-browser theme` saved on this computer, so the first
 * click on Light or Dark (or any later change) starts from what the pages already show. It is kept in memory, not
 * saved, mode included, so a host theme still applies over it (docs/host-contract.md, rule 9). Quiet when the helper is absent; it
 * tries again next load.
 */
async function seedFromHelper(): Promise<void> {
	const { theme } = await connectStatus();
	// A pick made meanwhile wins anyway (drawnTheme); its mode isn't changed either.
	if (pick) return;
	seeded = parseChoice(theme);
	seedMode = theme.mode;
	changed();
}

/** Read the saved choice, apply it, and keep it applied when the light/dark switch or the system setting changes. */
export async function startAppearance(): Promise<void> {
	try {
		const stored = await chrome.storage.local.get([APPEARANCE_KEY, HOST_THEME_KEY]);
		const raw = stored[APPEARANCE_KEY] as { preset?: unknown; modePicked?: unknown } | undefined;
		// A choice saved before contract 1 always has a preset, so it counts as a pick.
		if (raw?.preset) pick = parseChoice(raw);
		modePicked = !!raw?.modePicked;
		// Only the service worker writes it, after checkedHostTheme (src/bridge/native.ts).
		host = stored[HOST_THEME_KEY] as HostTheme | undefined;
	} catch {
		// Storage can't be read: the default draws.
	}
	paint();
	mirrorMode();
	if (!pick) void seedFromHelper().catch(() => {});
	// The native host writes a new host theme here as host-theme.json changes (src/bridge/native.ts).
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area !== "local" || !(HOST_THEME_KEY in changes)) return;
		host = changes[HOST_THEME_KEY].newValue as HostTheme | undefined;
		changed();
	});
	new MutationObserver(paint).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
}
