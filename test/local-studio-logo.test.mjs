// The extension's logo is Local Studio's own mark: the code matches docs/brand, each manifest icon is a real PNG of its
// size, and no color of an earlier theme is left.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SVG } from "../media/brand/build.mjs";
import { LOCAL_STUDIO_MARK, LOCAL_STUDIO_MARK_MONO } from "../src/components/local-studio-svg.ts";
import { createOverlayScript } from "../src/tools/repl/overlay-content.ts";
import { uniqueSvgIds } from "../src/components/svg-ids.ts";
import { contrast, mix } from "../src/appearance/palettes.ts";
import { appearanceVariables } from "../src/appearance/tokens.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Multiline template strings use LF even when Git checked out the SVG and module with CRLF.
const lf = (text) => text.replaceAll("\r\n", "\n");
const read = (file) => lf(readFileSync(join(root, file), "utf8"));

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("the logo in the code is the one in docs/brand", () => {
	// build.mjs reads docs/brand; importing it renders nothing.
	assert.equal(LOCAL_STUDIO_MARK, lf(SVG.mark));
	assert.equal(LOCAL_STUDIO_MARK_MONO, lf(SVG.mono));
	// The public Local Studio site's favicon path, independent of either copy in this repository.
	const cloud = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 525 525">\s*<path fill="#346BF1" fill-rule="evenodd" d="([^"]+)"\s*\/>\s*<\/svg>$/;
	const d = cloud.exec(LOCAL_STUDIO_MARK)?.[1];
	assert.ok(d, "one blue cloud with transparent cutouts and no background");
	assert.equal(sha256(d), "759c476c064f239be31465326ae0cf5ed41de974142330de26c0f087b9b96e37");
	assert.equal(LOCAL_STUDIO_MARK_MONO, LOCAL_STUDIO_MARK.replace("#346BF1", "currentColor"));
});

test("the script bar embeds the full color mark", () => {
	const script = createOverlayScript("Read this page");
	assert.ok(script.includes(JSON.stringify(LOCAL_STUDIO_MARK)));
	assert.ok(!script.includes(JSON.stringify(LOCAL_STUDIO_MARK_MONO)));
});

test("the default colors are Local Studio's cream, ink and amber, and none of an earlier theme's", () => {
	const css = read("src/app.css");
	for (const name of ["background", "card", "border", "primary"]) {
		for (const dark of [false, true]) {
			const block = dark ? css.slice(css.indexOf("\n.dark {")) : css.slice(css.indexOf("\n:root {"));
			const value = new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(block)?.[1];
			assert.equal(value, appearanceVariables({ preset: "standard" }, dark)[`--${name}`], `app.css ${dark ? "dark" : "light"} --${name} is the preset's`);
		}
	}
	for (const file of ["src/app.css", "src/appearance/palettes.ts", "src/components/local-studio-svg.ts", "src/tools/repl/overlay-content.ts", "src/attention/badge.ts"]) {
		const body = file === "src/components/local-studio-svg.ts" ? read(file).replace(LOCAL_STUDIO_MARK, "") : read(file);
		assert.doesNotMatch(body, /#(?:1b4ed8|5b84ff|346bf1|7c9cff|2a3fe0|e3a93b|0f1b24|59693f|b8642e)\b/i, file);
	}
});

test("each manifest icon is the reviewed cloud PNG at its declared size", () => {
	// Compare the checked-in bytes. Regenerate and inspect the icons before updating these hashes.
	const expected = {
		16: "459dc9bfbfffff8c60e268cc0730f7110ec8f478c71e8ac76838a89543c4dfa5",
		32: "4be94a794d36dcd496ba42fb085f418712c9881965aff0576269b15e8903ff52",
		48: "7733b256e41efe672404eabde883f15515659111e327b73280917751287732e6",
		128: "f2489da9ae4417b413074f3be70d500888f0909b15dc3d58a8511296b5229eaf",
	};
	const manifest = JSON.parse(read("static/manifest.chrome.json"));
	assert.deepEqual(Object.keys(manifest.icons).sort((a, b) => a - b), ["16", "32", "48", "128"]);
	for (const [size, file] of Object.entries(manifest.icons)) {
		const png = readFileSync(join(root, "static", file));
		assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${file} is a PNG`);
		assert.equal(png.toString("latin1", 12, 16), "IHDR", file);
		assert.equal(png.readUInt32BE(16), Number(size), `${file} width`);
		assert.equal(png.readUInt32BE(20), Number(size), `${file} height`);
		assert.equal(sha256(png), expected[size], file);
	}
});

test("a flat logo needs no ids and copies of a gradient SVG keep independent ids", () => {
	assert.equal(uniqueSvgIds(LOCAL_STUDIO_MARK), LOCAL_STUDIO_MARK);
	const sample = '<svg><defs><linearGradient id="ink"/></defs><path fill="url(#ink)"/></svg>';
	const a = uniqueSvgIds(sample);
	const b = uniqueSvgIds(sample);
	const ids = (svg) => [...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
	const refs = (svg) => [...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
	assert.ok(ids(a).length > 0, "the fixture defines its gradient");
	assert.notDeepEqual(ids(a), ids(b));
	for (const svg of [a, b]) for (const ref of refs(svg)) assert.ok(ids(svg).includes(ref), `url(#${ref}) points into its own copy`);
	assert.equal(uniqueSvgIds(LOCAL_STUDIO_MARK_MONO), LOCAL_STUDIO_MARK_MONO, "an SVG without ids is left as it is");
	assert.match(read("src/components/LocalStudioMark.ts"), /uniqueSvgIds\(LOCAL_STUDIO_MARK\)/);
});

test("the ask chip's text reaches 4.5:1 on its own tinted fill, in light and dark", () => {
	const css = read("src/app.css");
	assert.match(css, /\n\.tk-ask-chip \{[^}]*color: var\(--tk-accent-text\)/, "chip text uses the lifted accent text");
	for (const dark of [false, true]) {
		const v = appearanceVariables({ preset: "standard" }, dark);
		const text = v["--tk-accent-text"];
		const fill = mix(v["--card"], v["--tk-accent"], 0.14);
		assert.ok(contrast(text, fill) >= 4.5, `${dark ? "dark" : "light"}: ${text} on ${fill} is ${contrast(text, fill).toFixed(2)}:1`);
	}
	// app.css's own values, used before Appearance applies a preset.
	const own = (block, name) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(block)?.[1];
	const light = css.slice(css.indexOf("\n:root {"), css.indexOf("\n.dark {"));
	const night = css.slice(css.indexOf("\n.dark {"));
	assert.ok(contrast(own(night, "tk-accent-text"), mix(own(night, "card"), own(night, "tk-accent"), 0.14)) >= 4.5);
	for (const name of ["background", "card", "secondary"]) assert.ok(contrast(own(light, "tk-accent-text"), own(light, name)) >= 4.5, name);
});
