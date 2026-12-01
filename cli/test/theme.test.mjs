// Themed pages: every preset's text/background and accent/button-text pairs reach WCAG AA (4.5:1)
// in light and dark, a custom accent gets readable button text, and the consent page follows the theme.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cli, machine, tempRoot, rmSync } from "./helpers/hub-fixture.mjs";
import { loadTs } from "./helpers/bundle-ts.mjs";

const { pageCss } = await loadTs('export { pageCss } from "@src/theme.ts";');

const root = tempRoot("local-studio-theme-");
after(() => rmSync(root, { recursive: true, force: true }));

const channel = (v) => {
	const x = v / 255;
	return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};
function luminance(hex) {
	const n = Number.parseInt(hex.slice(1), 16);
	return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}
function contrast(a, b) {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

/** The pairs a page draws: body text on the page and the card, muted text, the error color, button text on the accent. */
const PAIRS = [
	["text", "bg"],
	["text", "panel"],
	["muted", "panel"],
	["muted", "bg"],
	["danger", "panel"],
	["accentText", "accent"],
];

test("every preset reaches WCAG AA (4.5:1) for text and for button text, in light and dark", () => {
	const m = machine(root, "presets");
	const { presets, palettes } = m.json(["theme", "list", "--json"]);
	assert.deepEqual(presets, ["standard", "slate", "forest", "rose", "midnight"]);
	for (const name of presets) {
		for (const mode of ["light", "dark"]) {
			const palette = palettes[name][mode];
			for (const [fg, bg] of PAIRS) {
				const ratio = contrast(palette[fg], palette[bg]);
				assert.ok(ratio >= 4.5, `${name} ${mode}: ${fg} ${palette[fg]} on ${bg} ${palette[bg]} is ${ratio.toFixed(2)}:1, below 4.5:1`);
			}
		}
	}
});

test("a custom accent gets button text that reaches 4.5:1 in both modes, for any color", () => {
	const m = machine(root, "accent");
	// Dark, light, saturated and mid-range colors: mid-range is where neither black nor white is obvious.
	for (const hex of ["#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff", "#777777", "#808080", "#3b82f6", "#e3a93b", "#767676", "#ff6600", "#6a0dad"]) {
		const out = m.json(["theme", "accent", hex, "--json"]);
		assert.equal(out.accent, hex);
		for (const mode of ["light", "dark"]) {
			const { accent, accentText } = out.resolved[mode];
			assert.equal(accent, hex);
			const ratio = contrast(accentText, accent);
			assert.ok(ratio >= 4.5, `${hex} ${mode}: button text ${accentText} is ${ratio.toFixed(2)}:1`);
		}
	}
	assert.equal(m.run(["theme", "accent", "blue"]).code, 2, "an accent must be #rrggbb");
	assert.equal(m.run(["theme", "accent", "#12345"]).code, 2);
});

test("theme set, list and reset keep theme.json private and valid", () => {
	const m = machine(root, "set");
	assert.equal(m.json(["theme", "list", "--json"]).preset, "standard");
	assert.equal(m.run(["theme", "set", "nope"]).code, 2);
	assert.equal(m.json(["theme", "set", "forest", "--json"]).preset, "forest");
	assert.deepEqual(JSON.parse(JSON.stringify(m.json(["theme", "list", "--json"]).preset)), "forest");
	m.json(["theme", "accent", "#112233", "--json"]);
	const saved = JSON.parse(readTheme(m));
	assert.deepEqual(saved, { preset: "forest", accent: "#112233" });
	assert.equal(m.json(["theme", "reset", "--json"]).preset, "standard");
});

function readTheme(m) {
	const mode = statSync(m.file("theme.json")).mode & 0o777;
	assert.equal(mode, 0o600, "theme.json is private");
	return readFileSync(m.file("theme.json"), "utf8");
}

/** The variables of one pinned mode, read from the CSS a page gets. */
function pageVars(choice, mode) {
	const css = pageCss({ ...choice, mode });
	const block = /^:root\{color-scheme:[a-z]+;([^}]*)\}/.exec(css)?.[1] ?? "";
	return { css, vars: Object.fromEntries(block.split(";").map((d) => d.split(":"))) };
}

test("the pages' focus ring and control edges reach 3:1 on the page and the card: every preset, both modes, custom accents including #000000 and #ffffff", () => {
	for (const preset of ["standard", "slate", "forest", "rose", "midnight"]) {
		for (const accent of [undefined, "#e3a93b", "#000000", "#ffffff", "#777777", "#3b82f6"]) {
			for (const mode of ["light", "dark"]) {
				const { css, vars } = pageVars({ preset, ...(accent ? { accent } : {}) }, mode);
				for (const shape of ["--ring", "--edge"]) {
					for (const surface of ["--bg", "--panel"]) {
						const ratio = contrast(vars[shape], vars[surface]);
						assert.ok(ratio >= 3, `${preset} ${accent ?? "preset"} ${mode}: ${shape} ${vars[shape]} on ${surface} ${vars[surface]} is ${ratio.toFixed(2)}:1`);
					}
				}
				assert.match(css, /focus-visible[^}]*outline:3px solid var\(--ring\)/);
				assert.match(css, /input\.secret\{[^}]*border:1px solid var\(--edge\)/);
				assert.match(css, /button\{[^}]*border:1px solid var\(--edge\)/);
			}
		}
	}
});

// ---------- theme host: a host app's theme for the side panel (docs/host-contract.md, rules 7, 8, 11 to 13) ----------

const { paletteVariables, TEXT_PAIRS, SHAPE_PAIRS } = await loadTs('export { paletteVariables, TEXT_PAIRS, SHAPE_PAIRS } from "@src/../../src/appearance/tokens.ts";');

/** The theme the contract shows: readable as given, so nothing is repaired. */
const APP_THEME = {
	host: "local-studio-app",
	label: "Local Studio",
	mode: "system",
	light: { bg: "#ffffff", panel: "#f7f7f8", text: "#1d1d1f", muted: "#5f5f66", border: "#dcdce0", accent: "#3a6df0", accentText: "#ffffff", danger: "#c42b1c" },
	dark: { bg: "#1e1e20", panel: "#26262a", text: "#f2f2f4", muted: "#a1a1aa", border: "#3a3a40", accent: "#7aa2ff", accentText: "#0b1020", danger: "#ff6b5e" },
};

function hostSet(m, theme, host, label, extra = []) {
	const file = join(m.config, "..", `${host}-theme.json`);
	writeFileSync(file, JSON.stringify(theme));
	return m.run(["theme", "host", "set", "--host", host, "--label", label, "--file", file, "--json", ...extra]);
}

/** Every pair the panel promises (tokens.ts) on one saved palette, as the presets are tested in test/appearance.test.mjs. */
function assertPanelReadable(palette, label) {
	const vars = paletteVariables(palette);
	for (const [fg, bg] of TEXT_PAIRS) assert.ok(contrast(vars[fg], vars[bg]) >= 4.5, `${label}: ${fg} ${vars[fg]} on ${bg} ${vars[bg]} is ${contrast(vars[fg], vars[bg]).toFixed(2)}:1`);
	for (const [fg, bg] of SHAPE_PAIRS) assert.ok(contrast(vars[fg], vars[bg]) >= 3, `${label}: ${fg} ${vars[fg]} on ${bg} ${vars[bg]} is ${contrast(vars[fg], vars[bg]).toFixed(2)}:1`);
}

test("theme host set saves the contract's example as given, private, with the time it was set, and theme host --json reads it back", () => {
	const m = machine(root, "host-example");
	const r = hostSet(m, APP_THEME, "local-studio-app", "Local Studio");
	assert.equal(r.code, 0, r.out);
	const out = JSON.parse(r.stdout);
	assert.deepEqual(out.repairs, []);
	assert.equal(out.active, "local-studio-app");
	assert.deepEqual(out.saved.light, APP_THEME.light);
	assert.equal(statSync(m.file("host-theme.json")).mode & 0o777, 0o600, "host-theme.json is private");
	const read = m.json(["theme", "host", "--json"]);
	assert.equal(read.active, "local-studio-app");
	assert.equal(read.hosts.length, 1);
	assert.ok(!Number.isNaN(Date.parse(read.hosts[0].setAt)));
	assert.equal(read.problem, undefined);
	for (const mode of ["light", "dark"]) assertPanelReadable(read.hosts[0][mode], mode);
});

test("case 4: host text #777777 on bg #888888 is saved repaired to 4.5:1, and --json lists light.text", () => {
	const m = machine(root, "host-repair");
	const theme = { ...APP_THEME, light: { ...APP_THEME.light, bg: "#888888", panel: "#8a8a8a", text: "#777777", muted: "#111111", accent: "#1d3a8a", danger: "#4a0000" } };
	const r = hostSet(m, theme, "local-studio-app", "Local Studio");
	assert.equal(r.code, 0, r.out);
	const { saved, repairs } = JSON.parse(r.stdout);
	const fix = repairs.find((x) => x.field === "light.text");
	assert.ok(fix, `light.text is listed: ${JSON.stringify(repairs)}`);
	assert.equal(fix.from, "#777777");
	assert.equal(fix.to, saved.light.text);
	assert.ok(contrast(saved.light.text, "#888888") >= 4.5, `repaired text ${saved.light.text} reaches 4.5:1 on #888888`);
	assert.deepEqual(m.json(["theme", "host", "--json"]).hosts[0].light, saved.light, "the repaired palette is what was saved");
	assertPanelReadable(saved.light, "repaired light");
	// The dark palette needed nothing, so nothing in it is listed.
	assert.ok(repairs.every((x) => x.field.startsWith("light.")), JSON.stringify(repairs));
});

test("case 5: host accent red makes theme host set exit 2 naming light.accent, and nothing is saved", () => {
	const m = machine(root, "host-refuse");
	const bad = { ...APP_THEME, light: { ...APP_THEME.light, accent: "red" } };
	const r = hostSet(m, bad, "local-studio-app", "Local Studio");
	assert.equal(r.code, 2, r.out);
	assert.equal(JSON.parse(r.stdout).field, "light.accent");
	assert.match(r.out, /light\.accent/);
	assert.ok(!existsSync(m.file("host-theme.json")), "no file written");
	// With a theme already saved, a refused set leaves the file byte for byte as it was.
	assert.equal(hostSet(m, APP_THEME, "local-studio-app", "Local Studio").code, 0);
	const before = readFileSync(m.file("host-theme.json"), "utf8");
	const again = hostSet(m, bad, "local-studio-app", "Local Studio");
	assert.equal(again.code, 2);
	assert.equal(readFileSync(m.file("host-theme.json"), "utf8"), before);
});

test("theme host set refuses what a theme can't hold (D10) and a malformed host, mode or required color, each by field", () => {
	const m = machine(root, "host-fields");
	const cases = [
		[{ ...APP_THEME, css: "body{}" }, "local-studio-app", "css"],
		[{ ...APP_THEME, light: { ...APP_THEME.light, url: "https://example.com" } }, "local-studio-app", "light.url"],
		[{ ...APP_THEME, mode: "auto" }, "local-studio-app", "mode"],
		[{ ...APP_THEME, dark: { ...APP_THEME.dark, danger: undefined } }, "local-studio-app", "dark.danger"],
		[{ ...APP_THEME, light: { ...APP_THEME.light, bg: "#fff" } }, "local-studio-app", "light.bg"],
		[APP_THEME, "Local_Studio", "host"],
		[APP_THEME, "other-host", "host"],
	];
	for (const [theme, host, field] of cases) {
		const r = hostSet(m, theme, host, "Local Studio");
		assert.equal(r.code, 2, `${field}: ${r.out}`);
		assert.equal(JSON.parse(r.stdout).field, field, r.out);
	}
	assert.ok(!existsSync(m.file("host-theme.json")), "nothing saved");
});

test("theme host set --stdin reads the theme from standard input", () => {
	const m = machine(root, "host-stdin");
	const r = spawnSync(process.execPath, [cli, "theme", "host", "set", "--host", "localstudio", "--label", "T3 Code", "--stdin", "--json"], {
		env: m.env,
		input: JSON.stringify({ mode: "dark", light: APP_THEME.light, dark: APP_THEME.dark }),
		encoding: "utf8",
	});
	assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
	assert.equal(JSON.parse(r.stdout).saved.label, "T3 Code");
	assert.equal(m.json(["theme", "host", "--json"]).active, "localstudio");
});

test("case 6: a host-theme.json that is not JSON is no host theme, and doctor names the file", () => {
	const m = machine(root, "host-broken");
	mkdirSync(m.config, { recursive: true });
	writeFileSync(m.file("host-theme.json"), "{ not json");
	const read = m.json(["theme", "host", "--json"]);
	assert.equal(read.active, null);
	assert.deepEqual(read.hosts, []);
	assert.ok(read.problem.includes(m.file("host-theme.json")), read.problem);
	const doctor = JSON.parse(m.run(["doctor", "--json"]).stdout);
	const row = doctor.checks.find((c) => c.id === "host-theme");
	assert.ok(row, "doctor has a host-theme row");
	assert.equal(row.status, "warn", "a broken host theme never fails doctor: the panel still draws");
	assert.ok(row.detail.includes(m.file("host-theme.json")), row.detail);
});

test("case 8: the app sets a theme, then the plugin; the app clears its own, and the plugin's applies throughout", () => {
	const m = machine(root, "host-several");
	assert.equal(hostSet(m, APP_THEME, "local-studio-app", "Local Studio").code, 0);
	assert.equal(m.json(["theme", "host", "--json"]).active, "local-studio-app");
	const plugin = { ...APP_THEME, host: undefined, label: undefined, light: { ...APP_THEME.light, accent: "#1f6a3a" } };
	assert.equal(hostSet(m, plugin, "localstudio", "T3 Code").code, 0);
	const both = m.json(["theme", "host", "--json"]);
	assert.equal(both.active, "localstudio");
	assert.deepEqual(both.hosts.map((e) => e.host).sort(), ["local-studio-app", "localstudio"]);
	const cleared = m.json(["theme", "host", "clear", "--host", "local-studio-app", "--json"]);
	assert.deepEqual(cleared, { cleared: true, active: "localstudio" });
	const after = m.json(["theme", "host", "--json"]);
	assert.equal(after.active, "localstudio");
	assert.deepEqual(after.hosts.map((e) => e.host), ["localstudio"]);
	assert.equal(after.hosts[0].light.accent, "#1f6a3a");
	// Clearing the last one removes the file; clearing again changes nothing.
	assert.deepEqual(m.json(["theme", "host", "clear", "--host", "localstudio", "--json"]), { cleared: true, active: null });
	assert.ok(!existsSync(m.file("host-theme.json")));
	assert.deepEqual(m.json(["theme", "host", "clear", "--host", "localstudio", "--json"]), { cleared: false, active: null });
});

test("case 7: the native host's watch sends the extension the new host theme within a second of a set, and null after the clear", async () => {
	const m = machine(root, "host-watch");
	const saved = process.env.LOCAL_STUDIO_BROWSER_DIR;
	process.env.LOCAL_STUDIO_BROWSER_DIR = m.config;
	const { watchHostTheme, hostThemeMessage } = await loadTs('export { watchHostTheme, hostThemeMessage } from "@src/host-theme.ts";');
	const sent = [];
	let wake;
	const stop = watchHostTheme((message) => {
		sent.push(message);
		wake?.();
	});
	const next = async (count) => {
		const started = Date.now();
		while (sent.length < count && Date.now() - started < 1000) await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 50); });
		return Date.now() - started;
	};
	try {
		assert.deepEqual(hostThemeMessage(), { type: "host-theme", theme: null }, "what the extension gets at connect with no host theme");
		assert.equal(hostSet(m, APP_THEME, "local-studio-app", "Local Studio").code, 0);
		const setMs = await next(1);
		assert.equal(sent.length, 1, `one message within a second of the set (waited ${setMs} ms)`);
		assert.equal(sent[0].type, "host-theme");
		assert.equal(sent[0].theme.host, "local-studio-app");
		assert.deepEqual(sent[0].theme.dark, APP_THEME.dark);
		assert.equal(m.run(["theme", "host", "clear", "--host", "local-studio-app"]).code, 0);
		const clearMs = await next(2);
		assert.equal(sent.length, 2, `one message within a second of the clear (waited ${clearMs} ms)`);
		assert.deepEqual(sent[1], { type: "host-theme", theme: null });
	} finally {
		stop();
		if (saved === undefined) delete process.env.LOCAL_STUDIO_BROWSER_DIR;
		else process.env.LOCAL_STUDIO_BROWSER_DIR = saved;
	}
});
