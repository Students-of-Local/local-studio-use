import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { imageDimensions } from "../src/browser/screenshot.ts";

test("imageDimensions reads PNG IHDR and JPEG SOF headers without decoding pixels", () => {
	// Minimal 24-byte PNG signature + IHDR chunk: 1280 x 800
	const png = new Uint8Array(24);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	const view = new DataView(png.buffer);
	view.setUint32(16, 1280, false);
	view.setUint32(20, 800, false);
	assert.deepEqual(imageDimensions(png, "image/png"), { width: 1280, height: 800 });

	// Minimal JPEG SOI + APP0 + SOF0: 640 x 480
	const jpeg = new Uint8Array([
		0xff, 0xd8, // SOI
		0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 (len 4)
		0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0, len 11, precision 8
		0x01, 0xe0, // height = 480
		0x02, 0x80, // width = 640
		0x03, 0x01, 0x11, 0x00,
	]);
	assert.deepEqual(imageDimensions(jpeg, "image/jpeg"), { width: 640, height: 480 });

	// Truncated or unrecognized bytes return undefined (falls back to ImageBitmap)
	assert.equal(imageDimensions(new Uint8Array([0x00, 0x01]), "image/png"), undefined);
	assert.equal(imageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg"), undefined);
});

test("guardedHosts caches unchanged config files and refreshes on update", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ls-guarded-cache-"));
	const prev = process.env.LOCAL_STUDIO_BROWSER_DIR;
	process.env.LOCAL_STUDIO_BROWSER_DIR = dir;
	try {
		const { guardedHosts } = await import("../cli/src/guarded-hosts.ts");
		const first = guardedHosts();
		const second = guardedHosts();
		assert.equal(first, second, "unchanged config dir should return cached array");

		writeFileSync(join(dir, "remote.json"), JSON.stringify({ publicUrl: "https://desk.example.test", port: 9999 }));
		const third = guardedHosts();
		assert.notEqual(third, second, "writing remote.json should invalidate cache");
		assert.ok(third.includes("desk.example.test"));
		assert.ok(third.includes("127.0.0.1:9999"));
	} finally {
		if (prev === undefined) delete process.env.LOCAL_STUDIO_BROWSER_DIR;
		else process.env.LOCAL_STUDIO_BROWSER_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});
