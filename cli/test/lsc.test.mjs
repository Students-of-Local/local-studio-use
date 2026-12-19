import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const cliBin = join(here, "..", "dist", "index.js");
const fakeHands = join(here, "helpers", "fake-hands.mjs");

function runCli(args, env = {}) {
	return execFileAsync(process.execPath, [cliBin, ...args], {
		env: { ...process.env, ...env },
		timeout: 30_000,
	});
}

test("lsc --version and --help print Local Studio Computer info", async () => {
	const v = await runCli(["--version"]);
	assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+/);
	const h = await runCli(["--help"]);
	assert.match(h.stdout, /Local Studio Computer/);
	assert.match(h.stdout, /lsc repl/);
	assert.match(h.stdout, /lsc grant/);
	assert.match(h.stdout, /Zero browser extensions/);
});

test("lsc repl runs computer use calls and hands/stop against helper", async () => {
	const { stdout } = await runCli(
		[
			"repl",
			"--json",
			"-e",
			`const w = await windows(); const s = await stop(); return { access: w.data.access, stopped: s.stopped };`,
		],
		{ LOCAL_STUDIO_COMPUTER_BIN: fakeHands },
	);
	const parsed = JSON.parse(stdout);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.result.access, "full");
	assert.equal(parsed.result.stopped, true);
});

test("lsc mcp lists computer_* and browse_* tools and answers computer_stop", async () => {
	const child = spawn(process.execPath, [cliBin, "mcp"], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, LOCAL_STUDIO_COMPUTER_BIN: fakeHands },
	});
	const lines = [];
	const waiters = [];
	createInterface({ input: child.stdout }).on("line", (line) => {
		lines.push(line);
		for (const w of waiters.splice(0)) w();
	});

	const nextMsg = async (id) => {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const idx = lines.findIndex((l) => {
				try {
					return JSON.parse(l).id === id;
				} catch {
					return false;
				}
			});
			if (idx >= 0) return JSON.parse(lines.splice(idx, 1)[0]);
			if (Date.now() > deadline) throw new Error(`timeout waiting for id ${id}`);
			await new Promise((r) => {
				const t = setTimeout(r, 200);
				waiters.push(() => {
					clearTimeout(t);
					r();
				});
			});
		}
	};

	const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
	try {
		send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
		});
		const init = await nextMsg(1);
		assert.equal(init.result.serverInfo.name, "local-studio-computer");

		send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		const listed = await nextMsg(2);
		const names = listed.result.tools.map((t) => t.name);
		assert.ok(names.includes("computer_status"), "includes computer_status");
		assert.ok(names.includes("computer_stop"), "includes computer_stop");
		assert.ok(names.includes("computer_windows"), "includes computer_windows");
		assert.ok(names.includes("computer_wait_for"), "includes computer_wait_for");
		assert.ok(names.includes("browse_open"), "includes browse_open");
		assert.ok(names.includes("browse_snapshot"), "includes browse_snapshot");
		assert.ok(names.includes("browse_shot"), "includes browse_shot");

		send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "computer_stop", arguments: {} } });
		const stopped = await nextMsg(3);
		assert.equal(JSON.parse(stopped.result.content[0].text).stopped, true);
	} finally {
		child.stdin.end();
		child.kill();
	}
});

test("lsc repl drives zero-extension background browser against local HTTP fixture", async (t) => {
	// Check whether any local Chromium binary is available on this runner.
	const doc = await runCli(["doctor", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands }).catch((e) => e);
	const report = JSON.parse(doc.stdout || "{}");
	if (!report.browsers?.length) {
		t.skip("No Chromium binary installed on this host");
		return;
	}

	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html>
<html>
<head><title>LSC Fixture</title></head>
<body>
  <main>
    <h1>Local Studio Computer</h1>
    <label for="q">Query</label>
    <input id="q" type="text" placeholder="Type here" />
    <button id="go" onclick="document.getElementById('out').textContent = 'Result: ' + document.getElementById('q').value">Run</button>
    <p id="out">Idle</p>
  </main>
</body>
</html>`);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	const url = `http://127.0.0.1:${addr.port}/`;

	try {
		const { stdout } = await runCli([
			"repl",
			"--json",
			"-e",
			`
			const page = await openTab(${JSON.stringify(url)});
			const s1 = await page.snapshot();
			await page.fill("Query", "Skydive");
			await page.click("Run");
			const text = await page.read();
			const shot = await page.screenshot({ annotate: true });
			const batch = await readUrls([${JSON.stringify(url)}]);
			return {
				title: s1.title,
				refs: s1.refs.length,
				hasResult: text.includes("Result: Skydive"),
				pngBytes: shot.base64.length,
				marks: shot.marks,
				batchCount: batch.length,
			};
			`,
		]);
		const parsed = JSON.parse(stdout);
		assert.equal(parsed.ok, true, JSON.stringify(parsed));
		assert.equal(parsed.result.title, "LSC Fixture");
		assert.ok(parsed.result.refs >= 2);
		assert.equal(parsed.result.hasResult, true);
		assert.ok(parsed.result.pngBytes > 500);
		assert.ok(parsed.result.marks >= 2);
		assert.equal(parsed.result.batchCount, 1);
	} finally {
		server.close();
	}
});
