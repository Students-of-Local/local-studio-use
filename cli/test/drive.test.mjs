import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadTs } from "./helpers/bundle-ts.mjs";

const execFileAsync = promisify(execFile);

const { parseTarget, parseTabId, parsePositiveInt, encodeFrame, FrameParser } = await loadTs(`
export { parseTarget, parseTabId, parsePositiveInt } from "@src/drive.ts";
export { encodeFrame, FrameParser } from "@src/framing.ts";
`);

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "index.js");
const scratch = mkdtempSync(join(tmpdir(), "local-studio-drive-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function run(args, extraEnv = {}) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("LOCAL_STUDIO_BROWSER_") && !k.startsWith("LOCAL_STUDIO_COMPUTER_")));
	Object.assign(env, { HOME: scratch, USERPROFILE: scratch, NO_COLOR: "1", ...extraEnv });
	const r = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 15000 });
	return { code: r.status, out: r.stdout, err: r.stderr };
}

test("parseTarget normalizes @eN and frame refs, passes CSS selectors through", () => {
	assert.deepEqual(parseTarget("e12"), { ref: "e12" });
	assert.deepEqual(parseTarget("@e12"), { ref: "e12" });
	assert.deepEqual(parseTarget("f1_e3"), { ref: "f1_e3" });
	assert.deepEqual(parseTarget("@f1_e3"), { ref: "f1_e3" });
	assert.deepEqual(parseTarget("#submit"), { selector: "#submit" });
	assert.deepEqual(parseTarget("button.primary"), { selector: "button.primary" });
	assert.throws(() => parseTarget("   "));
});

test("parseTabId and parsePositiveInt reject invalid numbers", () => {
	assert.equal(parseTabId("42"), 42);
	assert.equal(parseTabId(undefined), undefined);
	assert.throws(() => parseTabId("0"));
	assert.throws(() => parseTabId("abc"));
	assert.equal(parsePositiveInt("0", "--max-text"), 0);
	assert.equal(parsePositiveInt("100", "--max-nodes"), 100);
	assert.throws(() => parsePositiveInt("-1", "--repeat"));
});

test("drive and computer commands reject missing arguments and unknown options with exit 2", () => {
	for (const args of [
		["open"],
		["click"],
		["fill", "e1"],
		["type"],
		["press"],
		["find"],
		["eval"],
		["click", "e1", "--bogus"],
		["read", "--tab", "nope"],
		["computer", "bogus"],
		["computer", "call"],
		["computer", "call", "windows", "not-json"],
	]) {
		const r = run(args, { LOCAL_STUDIO_BROWSER_SOCKET_DIR: scratch, LOCAL_STUDIO_COMPUTER_BIN: "", PATH: dirname(process.execPath) });
		assert.equal(r.code, 2, `expected exit 2 for ${args.join(" ")}, got ${r.code}: ${r.out}${r.err}`);
	}
});

test("computer status, windows, and call work against a hands MCP helper and save returned PNGs", { skip: process.platform === "win32" }, () => {
	const fakeHelper = join(scratch, "fake-hands");
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	writeFileSync(
		fakeHelper,
		`#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "local-studio-computer", version: "1.0.0" } } }) + "\\n");
  } else if (m.method === "hands/grants") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { grants: [{ name: "Windows", ok: true, text: "ok" }] } }) + "\\n");
  } else if (m.method === "tools/call") {
    const name = m.params.name;
    if (name === "windows") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "win-1: Terminal" }] } }) + "\\n");
    } else if (name === "shot") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "image", data: "${pngBytes.toString("base64")}", mimeType: "image/png" }] } }) + "\\n");
    }
  }
});
`,
	);
	chmodSync(fakeHelper, 0o755);

	const st = run(["computer", "status", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHelper });
	assert.equal(st.code, 0, st.err);
	const stJson = JSON.parse(st.out);
	assert.equal(stJson.answered, true);

	const wins = run(["computer", "windows"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHelper });
	assert.equal(wins.code, 0, wins.err);
	assert.match(wins.out, /win-1: Terminal/);

	const outPng = join(scratch, "desktop.png");
	const shot = run(["computer", "call", "shot", '{"window":"win-1"}', "--out", outPng], { LOCAL_STUDIO_COMPUTER_BIN: fakeHelper });
	assert.equal(shot.code, 0, shot.err);
	assert.equal(shot.out.trim(), outPng);
	assert.deepEqual(readFileSync(outPng), pngBytes);
});

async function runAsync(args, extraEnv = {}) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("LOCAL_STUDIO_BROWSER_") && !k.startsWith("LOCAL_STUDIO_COMPUTER_")));
	Object.assign(env, { HOME: scratch, USERPROFILE: scratch, NO_COLOR: "1", ...extraEnv });
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 15000 });
		return { code: 0, out: stdout, err: stderr };
	} catch (e) {
		return { code: e.code ?? 1, out: e.stdout ?? "", err: e.stderr ?? "" };
	}
}

test("open, read, click @eN, fill @eN, eval, and shot talk to the bridge socket end to end", { skip: process.platform === "win32" }, async () => {
	const sockDir = mkdtempSync("/tmp/ls-drive-sock-");
	chmodSync(sockDir, 0o700);
	const sockPath = join(sockDir, `${process.pid}.sock`);
	const seen = [];
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const server = createServer((conn) => {
		const parser = new FrameParser();
		conn.on("data", (chunk) => {
			for (const msg of parser.push(chunk).messages) {
				if (msg.type === "hello") {
					conn.write(encodeFrame({ type: "welcome", clientId: "c1", extensionConnected: true, browserId: "b1", browserName: "Chromium" }));
				} else if (msg.type === "request") {
					seen.push({ method: msg.method, params: msg.params });
					let result = {};
					if (msg.method === "navigate") result = { tabId: 7, url: msg.params.url, title: "Example" };
					else if (msg.method === "snapshot") result = { url: "https://example.com", title: "Example", viewport: { width: 1280, height: 800 }, nodes: [{ ref: "e1", role: "button", name: "Go" }], text: "Hello world" };
					else if (msg.method === "click") result = { clicked: true, changes: 'Added: e2 heading "Done"' };
					else if (msg.method === "fill") result = { filled: true, effect: "value set" };
					else if (msg.method === "evaluate") result = { value: "Example" };
					else if (msg.method === "screenshot") result = { data: pngBytes.toString("base64"), width: 100, height: 50 };
					conn.write(encodeFrame({ type: "response", id: msg.id, result }));
				}
			}
		});
	});
	await new Promise((r) => server.listen(sockPath, r));
	chmodSync(sockPath, 0o600);
	const env = { LOCAL_STUDIO_BROWSER_SOCKET_DIR: sockDir };
	try {
		const nav = await runAsync(["open", "https://example.com"], env);
		assert.equal(nav.code, 0, nav.err);
		assert.match(nav.out, /tab 7: Example \(https:\/\/example\.com\)/);

		const snap = await runAsync(["read", "--interactive"], env);
		assert.equal(snap.code, 0, snap.err);
		assert.match(snap.out, /e1 button "Go"/);

		const clk = await runAsync(["click", "@e1"], env);
		assert.equal(clk.code, 0, clk.err);
		assert.match(clk.out, /Added: e2 heading "Done"/);
		assert.deepEqual(seen.find((s) => s.method === "click").params, { ref: "e1" });

		const fl = await runAsync(["fill", "@e2", "Ada"], env);
		assert.equal(fl.code, 0, fl.err);
		assert.deepEqual(seen.find((s) => s.method === "fill").params, { ref: "e2", value: "Ada" });

		const ev = await runAsync(["eval", "document.title"], env);
		assert.equal(ev.code, 0, ev.err);
		assert.equal(ev.out.trim(), "Example");

		const outShot = join(scratch, "tab.png");
		const sh = await runAsync(["shot", outShot], env);
		assert.equal(sh.code, 0, sh.err);
		assert.equal(sh.out.trim(), outShot);
		assert.ok(existsSync(outShot));
		assert.deepEqual(readFileSync(outShot), pngBytes);
	} finally {
		server.close();
		rmSync(sockDir, { recursive: true, force: true });
	}
});
