import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Linux doctor and one live MCP session agree on each desktop capability and recovery", { skip: process.platform !== "linux" }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-grants-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
	const helper = join(dir, "helper.mjs");
	const fake = readFileSync(new URL("../../cli/test/helpers/fake-hands.mjs", import.meta.url), "utf8");
	writeFileSync(helper, 'import {readFileSync,appendFileSync} from "node:fs";\n' + fake.replace(/^#!.*/, "").replace(
		'return reply(m.id, { result: { grants: [], missing: [] } });',
		'appendFileSync(new URL("calls",import.meta.url),"x"); return reply(m.id, JSON.parse(readFileSync(new URL("state",import.meta.url))));',
	));
	const env = { HOME: dir, PATH: dir, LSU_HELPER_BIN: helper };
	for (const [path, expected] of [["missing.mjs", /not installed/], ["offline.mjs", /did not answer/]]) {
		const bin = join(dir, path);
		if (path === "offline.mjs") writeFileSync(bin, "process.exit(1)");
		const doc = spawnSync(process.execPath, [cli, "doctor", "--json"], { env: { ...env, LSU_HELPER_BIN: bin }, encoding: "utf8", timeout: 5000 });
		assert.equal(doc.status, 1);
		assert.match(JSON.parse(doc.stdout).readiness.message, expected);
	}
	const client = new Client({ name: "desktop-check", version: "1" });
	t.after(() => client.close());
	await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "--tools", "computer"], env }));
	const apps = { name: "Apps", ok: true, text: "AT-SPI" }, windows = { name: "Windows", ok: true, text: "hyprland" }, shot = { name: "Screenshots", ok: true, text: "export" };
	const all = [apps, windows, shot];
	const failed = { ...windows, ok: false };
	let calls = 0;
	for (const [grants, missing, state, hint, screenshots] of [
		[null, [], "unknown", /unverified/i],
		[all, null, "unknown", /unverified/i],
		[[{ ...apps, text: undefined }, windows], [], "unknown", /unverified/i],
		[[{ ...apps, text: 1 }, windows], [], "unknown", /unverified/i],
		[[{ ...apps, ok: false, text: "no session bus" }], null, "blocked", /logged-in desktop/i],
		[[windows], [], "unknown", /unverified/i],
		[[...all, { ...apps, ok: false }], [], "unknown", /unverified/i],
		[[{ ...apps, reason: "unknown" }, windows], [], "unknown", /unverified/i],
		[[{ ...apps, ok: "true" }, windows], [], "unknown", /unverified/i],
		[[{ ...apps, ok: false, text: "no session bus (offline)" }], [], "blocked", /logged-in desktop/i],
		[all, [{ grant: "accessibility", message: "no accessibility bus" }], "blocked", /at-spi2-core/i],
		[[{ ...apps, ok: false, text: "org.a11y.Bus didn't answer" }], [], "blocked", /at-spi2-core/i],
		[all, ["unknown"], "unknown", /unverified/i],
		[[apps], [], "degraded", /window access unverified/i, "unverified"],
		[[apps, failed, { ...shot, ok: false }], [], "degraded", /window access unverified/i, "unavailable"],
		[[apps, { ...failed, reason: "ipc_unavailable" }, { ...shot, text: "" }], [], "degraded", /manager IPC.*lsu doctor/i, "unverified"],
		[[apps, { ...failed, reason: "hyprland_unavailable" }, shot], [], "degraded", /Hyprland.*IPC.*lsu doctor/i, "available"],
		[all, [{ grant: "Windows" }], "degraded", /window access unverified/i, "available"],
		[all, ["Windows", "Screenshots"], "degraded", /window access unverified/i, "unavailable"],
		[[apps, { ...failed, reason: "accessibility_only" }], [], "accessibility_only", /accessibility.only/i, "unverified"],
		[[apps, windows], [], "ready", /screenshots.*optional/i, "unverified"],
		[[apps, windows, { ...shot, ok: false }], [], "ready", /screenshots.*optional/i, "unavailable"],
		[all, [{ grant: "Screenshots" }], "ready", /screenshots.*optional/i, "unavailable"],
		[all, [], "ready", /screenshots available/i, "available"],
	]) {
		writeFileSync(join(dir, "state"), JSON.stringify(grants ? { result: { grants, missing, program: { name: "Fixture", path: "/opt/fixture" } } } : { error: { code: -32601, message: "unsupported" } }));
		const run = args => spawnSync(process.execPath, [cli, "doctor", ...args], { env, encoding: "utf8", timeout: 5000 });
		const json = run(["--json"]), text = run([]);
		const report = JSON.parse(json.stdout);
		const ok = state === "ready" || state === "accessibility_only";
		assert.equal(report.ok, ok);
		if (grants) assert.deepEqual(report.computer.program, { name: "Fixture", path: "/opt/fixture" });
		assert.equal(json.status, ok ? 0 : 1);
		assert.equal(text.status, json.status);
		assert.equal(report.readiness.state, state);
		assert.match(report.readiness.message, hint);
		if (screenshots) assert.ok(report.readiness.message.includes(`Screenshots ${screenshots}`), report.readiness.message);
		assert.equal(report.readiness.screenshots, screenshots);
		assert.ok(text.stdout.includes(report.readiness.message));
		const status = await client.callTool({ name: "computer_status", arguments: {} });
		assert.equal(status.content[0].text, report.readiness.message);
		assert.doesNotMatch(status.content[0].text, /grant --apply/);
		if (state !== "ready") assert.doesNotMatch(status.content[0].text, /background mode active|is ready/i);
		calls += 3;
		assert.equal(readFileSync(join(dir, "calls"), "utf8").length, calls);
	}
});
