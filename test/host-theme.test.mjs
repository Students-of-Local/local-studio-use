// Which theme the panel draws (docs/host-contract.md, rule 9): the person's pick in Appearance, then the host theme,
// then the default. Cases 1 to 3 of the contract, on the pure functions apply.ts, the service worker and the
// Appearance tab use.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hostNote } from "../src/appearance/host-note.ts";
import { checkedHostTheme, drawnTheme } from "../src/appearance/host-theme.ts";
import { PRESETS } from "../src/appearance/palettes.ts";
import { currentMode, setFallbackMode, setMode } from "../src/appearance/mode.ts";
import { appearanceVariables, paletteVariables } from "../src/appearance/tokens.ts";

const HOST = {
	host: "local-studio-app",
	label: "Local Studio",
	mode: "system",
	light: { bg: "#ffffff", panel: "#f7f7f8", text: "#1d1d1f", muted: "#5f5f66", border: "#dcdce0", accent: "#3a6df0", accentText: "#ffffff", danger: "#c42b1c" },
	dark: { bg: "#1e1e20", panel: "#26262a", text: "#f2f2f4", muted: "#a1a1aa", border: "#3a3a40", accent: "#7aa2ff", accentText: "#0b1020", danger: "#ff6b5e" },
};
/** What the native host sends: the entry from host-theme.json, with the time it was set. */
const SENT = { ...HOST, setAt: "2026-12-01T10:00:00.000Z" };

test("case 1: no host theme and no pick draws the default preset, and in dark mode its dark palette", () => {
	const drawn = drawnTheme(undefined, undefined);
	assert.equal(drawn.from, "default");
	assert.deepEqual(drawn.palettes, PRESETS.standard);
	assert.deepEqual(paletteVariables(drawn.palettes.dark), appearanceVariables({ preset: "standard" }, true));
	assert.equal(hostNote(drawn), undefined, "Appearance says nothing about a host");
});

test("case 2: a valid host theme and no pick draws the host palette, and Appearance says Following Local Studio", () => {
	const host = checkedHostTheme(SENT);
	assert.deepEqual(host, SENT, "the service worker stores what the native host sent, checked again");
	const drawn = drawnTheme(undefined, host);
	assert.equal(drawn.from, "host");
	assert.deepEqual({ light: drawn.palettes.light, dark: drawn.palettes.dark }, { light: HOST.light, dark: HOST.dark });
	assert.equal(paletteVariables(drawn.palettes.dark)["--background"], HOST.dark.bg);
	assert.deepEqual(hostNote(drawn), { following: "Following Local Studio" });
	// The pages' theme the panel started from is not a pick: the host theme still wins over it.
	assert.equal(drawnTheme(undefined, host, { preset: "forest" }).from, "host");
});

test("case 3: a valid host theme and a picked preset draws the person's preset, and Appearance offers the host theme", () => {
	const drawn = drawnTheme({ preset: "forest" }, checkedHostTheme(SENT));
	assert.equal(drawn.from, "person");
	assert.deepEqual(drawn.palettes, PRESETS.forest);
	assert.deepEqual(hostNote(drawn), { offer: "Use Local Studio's colors" });
	// With no host theme, the pages' theme is the default the panel draws.
	assert.deepEqual(drawnTheme(undefined, undefined, { preset: "rose" }).palettes, PRESETS.rose);
});

test("a host theme that fails the checks is never stored, and a stored value without palettes is none: the default draws (rule 13)", () => {
	for (const bad of [null, "x", { ...SENT, light: { ...HOST.light, accent: "red" } }, { ...SENT, css: "body{}" }, { ...SENT, host: "Bad Id" }, { ...HOST }]) {
		assert.equal(checkedHostTheme(bad), undefined, JSON.stringify(bad));
	}
	assert.equal(drawnTheme(undefined, {}).from, "default");
	assert.equal(drawnTheme(undefined, { host: "x", label: "X" }).from, "default");
});

test("the panel paints from drawnTheme, follows the stored host theme as it changes, and Appearance shows the host row", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
	const apply = readFileSync(join(root, "appearance", "apply.ts"), "utf8");
	assert.match(apply, /paletteVariables\(drawn\.palettes\[/);
	assert.match(apply, /storage\.onChanged\.addListener[\s\S]{0,200}HOST_THEME_KEY[\s\S]{0,200}changed\(\)/);
	// The pages' theme the panel starts from is kept in memory: saved, it would count as a pick and hide the host theme.
	assert.doesNotMatch(apply, /seeded[\s\S]{0,80}storage\.local\.set/);
	const tab = readFileSync(join(root, "dialogs", "AppearanceTab.ts"), "utf8");
	assert.match(tab, /hostNote\(drawn\)/);
	assert.match(tab, /await saveChoice\(undefined\)/);
	// Light, Dark and Match system save modePicked with the choice (rule 9).
	assert.match(tab, /setMode\(value\);\s*void saveChoice\([^;]*, true\)/);
	assert.match(apply, /\.\.\.\(modePicked && \{ modePicked \}\)/);
	// A choice saved before contract 1 has a preset and counts as a pick; one with only modePicked is no color pick.
	assert.match(apply, /if \(raw\?\.preset\) pick = parseChoice\(raw\);/);
	const native = readFileSync(join(root, "bridge", "native.ts"), "utf8");
	assert.match(native, /case "host-theme":[\s\S]{0,300}checkedHostTheme\(message\.theme\)[\s\S]{0,200}HOST_THEME_KEY/);
});

/** mode.ts against a stand-in browser: localStorage, the system setting and the <html> class. Returns whether it is dark. */
function browser(systemDark, store = new Map()) {
	const classes = new Set();
	globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
	globalThis.window = { matchMedia: () => ({ matches: systemDark }) };
	globalThis.document = { documentElement: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } } };
	return () => classes.has("dark");
}

test("case 23: the person chose Match system, the host theme's mode is dark and the browser light: the panel is light", () => {
	const host = { ...HOST, mode: "dark" };
	try {
		const dark = browser(false);
		// The person never chose a mode: the host theme's dark applies.
		setFallbackMode(drawnTheme(undefined, host, undefined, false).mode);
		assert.equal(currentMode(), "dark");
		assert.equal(dark(), true);
		// Match system, saved with modePicked: the host theme's mode no longer applies, and the light browser wins.
		setMode("system");
		const drawn = drawnTheme(undefined, host, undefined, true);
		assert.equal(drawn.from, "host", "the host's colors still apply; only its mode doesn't");
		assert.equal(drawn.mode, undefined);
		setFallbackMode(drawn.mode);
		assert.equal(currentMode(), "system");
		assert.equal(dark(), false);
	} finally {
		setFallbackMode(undefined);
		for (const name of ["localStorage", "window", "document"]) delete globalThis[name];
	}
});

/** The helper's answer to the panel's status request: the pages' theme the panel seeds from. */
let pagesTheme;
let loads = 0;
/** apply.ts's extension storage listener, so a test can send it a new host theme. */
let storageChanged;

/**
 * Open the panel: run apply.ts's startAppearance against a stand-in browser and extension, with `stored` in extension
 * storage and the helper answering `pages` for the pages' theme. Resolves once the seed has applied.
 */
async function openPanel(stored, pages, systemDark = false, store = new Map()) {
	const dark = browser(systemDark, store);
	pagesTheme = pages;
	Object.assign(globalThis.document.documentElement, {
		classList: Object.assign(globalThis.document.documentElement.classList, { contains: () => dark() }),
		style: { setProperty() {}, removeProperty() {} },
	});
	globalThis.MutationObserver = class {
		observe() {}
	};
	globalThis.chrome = {
		storage: { local: { get: async () => ({ ...stored }), set: async () => {} }, onChanged: { addListener: (f) => (storageChanged = f) } },
		runtime: {
			// The connect client keeps its first port, so every answer reads pagesTheme when it is sent.
			connect: () => {
				let reply;
				return {
					postMessage: (m) => setTimeout(() => reply({ id: m.id, result: { route: "none", theme: pagesTheme } })),
					onMessage: { addListener: (f) => (reply = f) },
					onDisconnect: { addListener() {} },
				};
			},
		},
	};
	const { startAppearance } = await import(`../src/appearance/apply.ts?open=${++loads}`);
	await startAppearance();
	await new Promise((r) => setTimeout(r, 20));
	return dark;
}

function closePanel() {
	setFallbackMode(undefined);
	for (const name of ["localStorage", "window", "document", "MutationObserver", "chrome"]) delete globalThis[name];
}

test("spec-standards-F1: a host theme's mode wins over the pages' mode, and the pages' mode is never saved", async () => {
	try {
		const dark = await openPanel({ "local-studio.host-theme": { ...HOST, mode: "light" } }, { preset: "standard", mode: "dark" });
		assert.equal(localStorage.getItem("theme"), null, "the seed's mode is not the person's: nothing is saved");
		assert.equal(currentMode(), "light");
		assert.equal(dark(), false);
	} finally {
		closePanel();
	}
});

test("spec-standards-F1: with no host theme and no saved mode, the pages' mode applies, as before host themes", async () => {
	try {
		const dark = await openPanel({}, { preset: "standard", mode: "light" });
		assert.equal(localStorage.getItem("theme"), null);
		assert.equal(currentMode(), "light", "the pages' light, not the default dark");
		assert.equal(dark(), false);
	} finally {
		closePanel();
	}
});

const LOADER = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "static", "theme-loader.js"), "utf8");

/** The first frame of an open: static/theme-loader.js against this localStorage. Returns whether it is dark. */
function firstFrame(store, systemDark = false) {
	const classes = new Set();
	const documentElement = { classList: { add: (c) => classes.add(c), contains: (c) => classes.has(c) }, style: { setProperty() {} } };
	const storage = { getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k) };
	new Function("localStorage", "window", "document", LOADER)(storage, { matchMedia: () => ({ matches: systemDark }) }, { documentElement });
	return classes.has("dark");
}

test("light pages, no host theme, nothing saved: the second open's first frame is light, and no mode is saved as chosen", async () => {
	const store = new Map();
	assert.equal(firstFrame(store), true, "the very first open has nothing to go on: dark");
	let left;
	try {
		const dark = await openPanel({}, { preset: "standard", mode: "light" }, false, store);
		assert.equal(dark(), false);
		// What localStorage holds as the panel closes (closePanel's reset is the test's, not the panel's).
		left = new Map(store);
	} finally {
		closePanel();
	}
	assert.equal(firstFrame(left), false, "the second open starts light");
	assert.equal(left.get("theme"), undefined, "theme-drawn is a cache, not the person's pick");
	assert.equal(left.get("theme-drawn"), "light");
});

test("a cached dark first frame never outranks a light host theme that arrives", async () => {
	const store = new Map([["theme-drawn", "dark"]]);
	assert.equal(firstFrame(store), true, "the first frame follows the cache");
	try {
		const dark = await openPanel({}, { preset: "standard" }, false, store);
		storageChanged({ "local-studio.host-theme": { newValue: { ...HOST, mode: "light" } } }, "local");
		assert.equal(currentMode(), "light");
		assert.equal(dark(), false);
		assert.equal(store.get("theme"), undefined);
		assert.equal(store.get("theme-drawn"), "light");
	} finally {
		closePanel();
	}
	// Nothing reads the cache as a pick: only the loader reads it.
	const mode = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "appearance", "mode.ts"), "utf8");
	assert.doesNotMatch(mode, /getItem\("theme-drawn"\)/);
});
