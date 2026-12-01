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
	assert.match(tab, /previewAppearance\(undefined\);\s*await chrome\.storage\.local\.remove\(APPEARANCE_KEY\)/);
	const native = readFileSync(join(root, "bridge", "native.ts"), "utf8");
	assert.match(native, /case "host-theme":[\s\S]{0,300}checkedHostTheme\(message\.theme\)[\s\S]{0,200}HOST_THEME_KEY/);
});
