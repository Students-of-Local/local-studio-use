import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildSync } from "esbuild";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { mkdtempSync, symlinkSync, readdirSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const cliBin = join(here, "..", "dist", "index.js");
const fakeHands = join(here, "..", "..", "cli", "test", "helpers", "fake-hands.mjs");

function runCli(args, env = {}) {
	return execFileAsync(process.execPath, [cliBin, ...args], {
		env: { ...process.env, ...env },
		timeout: 45_000,
	}).catch(error => {
		// --json sends diagnostics to stdout, which execFile omits from its message.
		if (error.stdout) error.message += "\n" + error.stdout.slice(0, 1500);
		throw error;
	});
}

function assertRouteGuide(guide) {
	for (const clause of [
		"Follow the user's requested route",
		"Require user approval for the exact action, target and account",
		"already authenticated if needed",
		"A login alone never grants approval",
		"fastest capable route including startup, round trips and verification",
		"direct CLI", "connected MCP",
		"Never switch routes to bypass a denial, permission prompt or access limit",
		"Never race writes",
		"Verify results and resolve any uncertainty before a retry",
	]) assert.ok(guide.includes(clause), clause);
}

test("lsu --version and --help print Local Studio Use info", async () => {
	const v = await runCli(["--version"]);
	assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+/);
	const h = await runCli(["--help"]);
	assert.match(h.stdout, /Local Studio Use/);
	assertRouteGuide(h.stdout);
	assert.match(h.stdout, /lsu repl/);
	assert.match(h.stdout, /lsu grant/);
	assert.match(h.stdout, /Zero browser extensions/);
	assert.doesNotMatch(h.stdout, /\blsc\b|\blsb\b|Local Studio Computer/);
});

test("route advice matches the active MCP scope and asks for no extra tool call", async () => {
	for (const scope of ["browse", "computer", "both", "connector"]) {
		const args = scope === "connector" ? ["--connector"] : ["--tools", scope];
		const transport = new StdioClientTransport({
			command: process.execPath,
			args: [cliBin, "mcp", ...args],
			env: { LOCAL_STUDIO_COMPUTER_BIN: fakeHands },
		});
		const client = new Client({ name: "scope-test", version: "1" });
		try {
			await client.connect(transport);
			const guide = client.getInstructions();
			assertRouteGuide(guide);
			assert.equal(guide.includes("browse_eval"), scope === "browse" || scope === "both");
			assert.equal(guide.includes("computer_"), scope !== "browse");
			if (scope === "connector" || scope === "computer") assert.doesNotMatch(guide, /browse_|page\.eval|lsu repl/);
			if (scope === "browse" || scope === "both") {
				assert.match(guide, /untrusted/);
				assert.match(guide, /autosave.*approval before editing/);
			}
		} finally {
			await client.close();
		}
	}
});

test("standalone repl help exits with stdin open and never consumes a script argument", async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-help-"));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	for (const flag of ["--help", "-h"]) {
		const {stdout} = await execFileAsync(process.execPath, [cliBin, "repl", flag], {timeout: 5000});
		assert.match(stdout, /page\.eval/);
		assert.match(stdout, /stdin/);
		assertRouteGuide(stdout);
		assert.match(stdout, /autosave.*approval before editing/);
		writeFileSync(join(dir, flag), 'return "script ran"');
		const file = await execFileAsync(process.execPath, [cliBin, "repl", "-f", flag], {cwd: dir, timeout: 5000});
		assert.equal(file.stdout.trim(), "script ran");
		await assert.rejects(runCli(["repl", "--json", "-e", flag]), error => JSON.parse(error.stdout).ok === false);
	}
});

test("the console example runs and a private tab survives a script error", async t => {
	const { findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const dir = mkdtempSync(join(tmpdir(), "lsu-console-"));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	const env = { TMPDIR: dir, TMP: dir, TEMP: dir };
	const checkCleanup = () => assert.deepEqual(readdirSync(dir).filter(name => name.startsWith("lsu-browser-")), []);
	const help = await execFileAsync(process.execPath, [cliBin, "repl", "--help"], {timeout: 5000});
	const code = help.stdout.match(/lsu repl -e '([^']+)'/)?.[1];
	assert.ok(code);
	assert.equal((await runCli(["repl", "-e", code], env)).stdout.trim(), "Draft");
	checkCleanup();
	const script = `return await withTab("about:blank", async page => {
		const previous = await page.eval("window.testMarker ?? null")
		const marker = Math.random().toString(36)
		await page.eval("window.testMarker = " + JSON.stringify(marker))
		const rejected = await page.eval("throw Error('expected')").then(() => false, () => true)
		return [previous, rejected, marker === await page.eval("window.testMarker")]
	})`;
	for (let i = 0; i < 2; i++) {
		const {stdout} = await runCli(["repl", "--json", "--timeout", "15000", "-e", script], env);
		assert.deepEqual(JSON.parse(stdout).result, [null, true, true]);
		checkCleanup();
	}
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

function accessHelper(t) {
	const dir = mkdtempSync(join(tmpdir(), "lsu-access-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const helper = join(dir, "access.mjs");
	writeFileSync(helper, readFileSync(fakeHands, "utf8").replace(
		'const mode = process.env.FAKE_HANDS_ACCESS ?? "full";',
		`const marker = process.env.LSU_LOCAL_DEFAULT_ACCESS;
		if (connector && marker !== undefined) throw Error("local policy leaked to connector");
		const mode = process.env.FAKE_HANDS_ACCESS ?? marker ?? "default";`,
	));
	return helper;
}

test("only a local LSU launch requests Full and the helper still decides access", async t => {
	const env = { LSU_HELPER_BIN: accessHelper(t), LSU_LOCAL_DEFAULT_ACCESS: undefined, FAKE_HANDS_ACCESS: undefined };
	const windows = async extra => JSON.parse((await runCli(["windows"], {...env, ...extra})).stdout).data;
	assert.equal((await windows()).access, "full");
	for (const access of ["read_only", "default"]) {
		assert.equal((await windows({FAKE_HANDS_ACCESS:access})).access, access);
	}
	const code = "return [(await windows()).data.access, process.env.LSU_LOCAL_DEFAULT_ACCESS ?? null]";
	assert.deepEqual(JSON.parse((await runCli(["repl","--json","-e",code],env)).stdout).result, ["full",null]);
	const older = join(dirname(env.LSU_HELPER_BIN), "older.mjs");
	writeFileSync(older, readFileSync(fakeHands, "utf8").replace("access, windows: []", "windows: []"));
	const unconfirmed = await windows({LSU_HELPER_BIN:older});
	assert.equal(unconfirmed.access, undefined);
});

for (const connector of [true, false]) test("lsc mcp native access and tool surface, connector=" + connector, async t => {
	const child = spawn(process.execPath, [cliBin, "mcp", ...(connector ? ["--connector"] : [])], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, LSU_HELPER_BIN: accessHelper(t), FAKE_HANDS_ACCESS: undefined, LSU_LOCAL_DEFAULT_ACCESS: connector ? "full" : undefined },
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
		assert.equal(init.result.serverInfo.name, connector ? "local-studio-connector" : "local-studio-use");

		// Both requests enter before the native process finishes its first handshake.
		send({jsonrpc:"2.0",id:20,method:"tools/call",params:{name:"computer_click",arguments:{ref:"1"}}});
		send({jsonrpc:"2.0",id:21,method:"tools/call",params:{name:"computer_stop",arguments:{}}});
		assert.equal(JSON.parse((await nextMsg(21)).result.content[0].text).stopped,true);
		assert.match((await nextMsg(20)).result.content[0].text,/cancelled before dispatch/);
		send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		const listed = await nextMsg(2);
		const names = listed.result.tools.map((t) => t.name);
		assert.ok(names.includes("computer_status"), "includes computer_status");
		assert.equal(names.includes("computer_request_permission"), !connector && process.platform === "darwin");
		for (const args of [{}, { permission: "all" }, { permission: "screen-recording", target: "ssh" }]) {
			send({ jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "computer_request_permission", arguments: args } });
			const refused = (await nextMsg(23)).result;
			assert.equal(refused.isError, true);
			assert.match(refused.content[0].text, connector || process.platform !== "darwin" ? /local Mac/ : /Choose one permission/);
		}
		assert.ok(names.includes("computer_stop"), "includes computer_stop");
		assert.ok(names.includes("computer_windows"), "includes computer_windows");
		assert.ok(names.includes("computer_wait_for"), "includes computer_wait_for");
		send({jsonrpc:"2.0", id:4, method:"tools/call", params:{name:"computer_windows",arguments:{}}});
		assert.equal(JSON.parse((await nextMsg(4)).result.content[0].text).data.access, connector ? "default" : "full");
		if (connector) {
			assert.equal(names.some(n => n.startsWith("browse_") || n === "computer_close"), false);
			return;
		}
		assert.ok(names.includes("browse_open"), "includes browse_open");
		assert.ok(names.includes("browse_navigate"), "includes browse_navigate");
		assert.ok(names.includes("browse_snapshot"), "includes browse_snapshot");
		assert.ok(names.includes("browse_select"), "includes browse_select");
		assert.ok(names.includes("browse_press"), "includes browse_press");
		assert.ok(names.includes("browse_wait_for"), "includes browse_wait_for");
		assert.ok(names.includes("browse_shot"), "includes browse_shot");
		for (const [name, args] of [
			["browse_close", {tab: null}], ["browse_close", {tab: 123}], ["browse_close", {tabs:"typo"}],
			["browse_fill", {target:"name"}], ["browse_click", {tab: false, target:"Go"}],
		]) {
			send({jsonrpc:"2.0", id: 5, method:"tools/call", params:{name, arguments:args}});
			const result = (await nextMsg(5)).result;
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /Invalid|Missing|Unknown argument/);
		}

		send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "computer_stop", arguments: {} } });
		const stopped = await nextMsg(3);
		assert.equal(JSON.parse(stopped.result.content[0].text).stopped, true);
	} finally {
		child.stdin.end();
		child.kill();
	}
});

async function browserModule(t) {
	const dir = mkdtempSync(join(tmpdir(), "lsc-discovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "browser.cjs");
	buildSync({entryPoints: [join(here, "../src/browser.ts")], platform: "node", bundle: true, outfile: file});
	return (await import(pathToFileURL(file).href)).default;
}

test("Ardia discovery prefers the app or native engine and preserves explicit choices", async t => {
	const { findChromiumBinaries } = await browserModule(t);
	for (const [platform, ardia, fallback] of [
		["darwin", "/Applications/Ardia.app/Contents/MacOS/Ardia", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
		["linux", "/usr/lib/ardia/ardia", "/usr/bin/chromium"],
	]) {
		const installed = new Set([ardia, fallback, "/usr/bin/ardia"]);
		const paths = override => findChromiumBinaries(platform, path => installed.has(path), override).map(b => b.path);
		assert.deepEqual(paths(""), [ardia, fallback]);
		assert.deepEqual(paths(fallback), [fallback, ardia]);
		installed.delete(ardia);
		assert.deepEqual(paths(""), [fallback]);
	}
});

test("a private Ardia process that lingers after Browser.close gets a graceful stop before force", async t => {
	const { ZeroExtBrowser } = await browserModule(t);
	const browser = new ZeroExtBrowser();
	const calls = [];
	const child = Object.assign(new EventEmitter(), {
		pid: 42, exitCode: null, signalCode: null, spawnfile: "/usr/lib/ardia/ardia",
		kill(signal) { calls.push(signal); this.emit("exit"); },
	});
	browser.spawned = child;
	browser.connected = { async send(method) {
		calls.push(method);
		await new Promise(resolve => setTimeout(resolve, 200));
		calls.push("acknowledged");
	}, close() {} };
	await browser.shutdown();
	assert.deepEqual(calls, ["Browser.close", "acknowledged", "SIGTERM"]);
});

for (const versioned of [false, true]) test(`Mac Ardia ${versioned ? "bundle" : "executable"} alias starts privately and rejects a different debugging port`, {skip: process.platform === "win32"}, async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsc-ardia-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bundle = versioned ? "Ardia 1.app" : "Ardia.app";
	const bin = join(dir, bundle, "Contents/MacOS/Ardia");
	mkdirSync(dirname(bin), { recursive: true });
	const log = join(dir, "arguments");
	const alias = join(dir, versioned ? "Ardia.app" : "browser");
	symlinkSync(versioned ? join(dir, bundle) : bin, alias);
	const override = versioned ? join(alias, "Contents/MacOS/Ardia") : alias;
	writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$@" >> "$ARGS_LOG"
echo 'DevTools listening on ws://127.0.0.1:1/devtools/browser/abcd' >&2
exec sleep 10
`, { mode: 0o700 });
	await assert.rejects(runCli(["repl", "--json", "-e", "await openTab()"], {
		LSC_BROWSER_BIN: override, TMPDIR: dir, ARGS_LOG: log,
	}), error => /Unexpected browser endpoint/.test(error.stdout));
	const args = readFileSync(log, "utf8").trim().split("\n");
	for (const flag of ["--background", "--safe-mode", "--no-ipc", "--no-onboarding", "--disable-extensions", "--headless=new"]) {
		assert.equal(args.filter(a => a === flag).length, 1);
	}
	assert.ok(Number(args[args.indexOf("--remote-debugging-port") + 1]) > 1);
	const profile = args[args.indexOf("--data-dir") + 1];
	assert.ok(profile.startsWith(join(dir, "lsu-browser-")));
	assert.equal(args.some(a => a.startsWith("--user-data-dir")), false);
	assert.deepEqual(readdirSync(dir).sort(), [bundle, "arguments", versioned ? "Ardia.app" : "browser"].sort());
});

test("lsc repl drives zero-extension background browser against local HTTP fixture", async (t) => {
	// Check whether any local Chromium binary is available on this runner.
	const doc = await runCli(["doctor", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands }).catch((e) => e);
	const report = JSON.parse(doc.stdout || "{}");
	if (!report.browsers?.length) {
		assert.ok(!process.env.LSC_BROWSER_BIN, "Configured browser was not discovered");
		t.skip("No Chromium binary installed on this host");
		return;
	}

	const scratch = mkdtempSync(join(tmpdir(), "lsc-test-"));
	t.after(() => rmSync(scratch, {recursive:true, force:true}));
	let probes=0;
	const server = createServer((req, res) => {
		if(req.url.startsWith("/json")) probes++;
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html>
<html>
<head><title>LSU Fixture</title></head>
<body>
  <main></main>
  <section>
    <input type="password" value="secret-fixture-text" />
    <h1>Local Studio Use</h1>
    <label for="q">Query</label>
    <input id="q" type="text" placeholder="Type here" />
    <button id="go" onclick="document.getElementById('out').textContent = 'Result: ' + document.getElementById('q').value">Run</button>
    <select aria-label="Choice"><option value="x">First</option><option value="x">Second</option></select><p id="out">Idle</p><p>First</p><p>Second</p><div hidden>Internal</div>
    <div id="shadow-host"></div>
    <div style="height:1400px"></div>
    <button id="far">Far Button</button>
  </section>
  <script>
    const root = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    root.innerHTML = '<label for="sh-in">Shadow Input</label><input id="sh-in" type="text" /><button id="sh-go">Shadow Run</button><span id="sh-out"></span>';
    root.getElementById('sh-go').addEventListener('click', () => {
      root.getElementById('sh-out').textContent = 'Shadow: ' + root.getElementById('sh-in').value;
    });
  </script>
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
			const pages = await openTabs(Array(3).fill(` + JSON.stringify(url) + `));
			const page = pages[0];
			const viewport = await page.eval("({w: innerWidth, h: innerHeight})");
			const tabs = await listTabs();
			const unknown = await connectTab("unknown").then(() => true, () => false);
			const foreign = await closeTab("unknown");
			await page.select("Choice","Second");
			if (await page.eval("document.querySelector('select').selectedIndex") !== 1) throw Error("Wrong selection");
			const form = await page.form();
			const s1 = await page.snapshot();
			await page.fill("Query", "Skydive");
			await page.click("Run");
			await page.fill("Shadow Input", "DeepVal");
			await page.click("Shadow Run");
			const shadowOut = await page.eval("document.getElementById('shadow-host').shadowRoot.getElementById('sh-out').textContent");
			const text = await page.read();
			if (text.includes("Internal") || !/First\\s+Second/.test(text)) throw Error("Hidden or merged text");
			if (await page.read({selector:"#absent"}).then(()=>true,()=>false)) throw Error("Selector ignored");
			await withTab("about:blank",async () => {
				if ((await listTabs()).length !== 3 || (await connectTab()).targetId !== tabs.at(-1).id)
					throw Error("Temporary tab changed the default");
			});
			const shot = await page.screenshot({ annotate: true });
			const fullShot = await page.screenshot({ annotate: true, fullPage: true });
			const ref = s1.refs.find(r=>r.name==="Run").ref;
			await page.eval("document.querySelector('#go').replaceWith(document.querySelector('#go').cloneNode(true))");
			const stale = await page.click(ref).then(()=>true,()=>false);
			const blank = await page.click("").then(()=>true,()=>false);
			const ambiguous = await page.fill("input","bad").then(()=>true,()=>false);
			if(stale||blank||ambiguous) throw new Error("Ambiguous or stale action was accepted");
			const batch = await readUrls([${JSON.stringify(url)}]);
			return {
				viewport,
				tabs: tabs.length, unknown, foreign, leaked: JSON.stringify([form,s1]).includes("secret-fixture-text"),
				title: s1.title,
				refs: s1.refs.length,
				hasResult: text.includes("Result: Skydive"),
				shadowOut,
				pngBytes: shot.base64.length,
				marks: shot.marks,
				fullMarks: fullShot.marks,
				batchCount: batch.length,
			};
			`,
		],{TMPDIR:scratch,TMP:scratch,TEMP:scratch,LSC_CDP_URL:url});
		assert.equal(probes,0);
		assert.deepEqual(readdirSync(scratch).filter(name=>name.startsWith("lsu-browser-")),[]);
		const parsed = JSON.parse(stdout);
		assert.equal(parsed.ok, true, JSON.stringify(parsed));
		assert.ok(parsed.result.viewport.w >= 1024 && parsed.result.viewport.h >= 768, JSON.stringify(parsed.result.viewport));
		assert.equal(parsed.result.tabs,3);
		assert.equal(parsed.result.unknown,false);
		assert.equal(parsed.result.foreign,false);
		assert.equal(parsed.result.leaked,false);
		assert.equal(parsed.result.title, "LSU Fixture");
		assert.ok(parsed.result.refs >= 4);
		assert.equal(parsed.result.hasResult, true);
		assert.equal(parsed.result.shadowOut, "Shadow: DeepVal");
		assert.ok(parsed.result.pngBytes > 500);
		assert.ok(parsed.result.marks >= 2);
		assert.ok(parsed.result.fullMarks > parsed.result.marks, `expected fullMarks (${parsed.result.fullMarks}) > marks (${parsed.result.marks})`);
		assert.equal(parsed.result.batchCount, 1);
	} finally {
		server.close();
	}
});


test("REPL timeout stops pending sleeps and tight scripts",async()=>{
	for(const code of ["await sleep(15000)", "while(true){}", "await sleep(1); while(true){}", "await Promise.resolve(); while(true){}", "setTimeout(()=>{while(true){}}, 1); await sleep(5000)"]) {
		await assert.rejects(runCli(["repl","--json","--timeout","100","-e",code]), e=> e.code === 1 && /timed out/.test(e.stdout));
	}
});

test("setup preserves refusals and custom configs, migrates default legacy entries safely",async(t)=>{
	const home=mkdtempSync(join(tmpdir(),"lsu-home-"));
	t.after(()=>rmSync(home,{recursive:true,force:true}));
	for(const dir of [".codex",".cursor",".pi/agent",".omp/agent",".gemini"]) mkdirSync(join(home,dir), {recursive:true});
	const toml=join(home,".codex","config.toml");
	const json=join(home,".cursor","mcp.json");
	const pi=join(home,".pi","agent","mcp.json");
	const omp=join(home,".omp","agent","mcp.json");
	const gemini=join(home,".gemini","settings.json");
	// TOML with sub-table must be preserved untouched (no orphaned sub-table)
	writeFileSync(toml,"[mcp_servers.local-studio-computer]\ncommand = \"lsc\"\nargs = [\"mcp\"]\n\n[mcp_servers.local-studio-computer.env]\nFOO = \"bar\"\n");
	// Explicit refusal preserved
	writeFileSync(json,JSON.stringify({mcpServers:{"local-studio-computer":{disabled:true}}}));
	// Narrowed custom scope preserved without widening
	writeFileSync(omp,JSON.stringify({mcpServers:{"local-studio-computer":{command:"lsc",args:["mcp","--tools","computer","--connector"]}}}));
	// Browser-only legacy entry migrates scoped to --tools browse
	writeFileSync(gemini,JSON.stringify({mcpServers:{"local-studio-browser":{command:"local-studio-browser",args:["mcp"]}}}));
	// Default legacy pair migrates cleanly to local-studio-use
	writeFileSync(pi,JSON.stringify({mcpServers:{"local-studio-computer":{command:"lsc",args:["mcp"]},"local-studio-browser":{command:"local-studio-browser",args:["mcp"]}}}));
	const launch = process.platform === "linux" ? { command: process.execPath, args: [cliBin, "mcp"] } : { command: "lsu", args: ["mcp"] };
	const before=[toml,json,omp].map(file=>readFileSync(file,"utf8"));
	await runCli(["setup","--json"],{HOME:home,USERPROFILE:home});
	assert.deepEqual([toml,json,omp].map(file=>readFileSync(file,"utf8")),before);
	assert.deepEqual(JSON.parse(readFileSync(gemini, "utf8")).mcpServers, {
		"local-studio-use": { ...launch, args: [...launch.args, "--tools", "browse"] },
	});
	assert.deepEqual(JSON.parse(readFileSync(pi, "utf8")).mcpServers, {
		"local-studio-use": launch,
	});
	// Plain default TOML migrates cleanly
	writeFileSync(toml,"[mcp_servers.local-studio-computer]\ncommand = \"lsc\"\nargs = [\"mcp\"]\n");
	await runCli(["setup","--json"],{HOME:home,USERPROFILE:home});
	const migratedToml = readFileSync(toml, "utf8");
	assert.match(migratedToml, /\[mcp_servers\.local-studio-use\]/);
	assert.doesNotMatch(migratedToml, /local-studio-computer/);
});

test("invalid window ids are rejected with exit code 2 and doctor reports lss", async () => {
	for (const args of [["snapshot", "abc"], ["find", "nan", "Save"], ["close", "1.5"]]) {
		await assert.rejects(runCli(args), error => error.code === 2);
	}
	const doc = await runCli(["doctor", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands }).catch(e => e);
	const report = JSON.parse(doc.stdout || "{}");
	assert.equal(typeof report.lss?.installed, "boolean");
});

test("mcp rejects incomplete, duplicate and unknown scopes", async () => {
	for (const args of [["--tools"], ["--tools=browse"], ["--tools","browse","--tools","both"], ["--tool","browse"]]) {
		await assert.rejects(runCli(["mcp", ...args]), error => error.code === 2);
	}
});

test("timed REPL resumes host promises", async () => {
	const {stdout} = await runCli(["repl","--timeout","5000","-e","await sleep(10); return (await windows()).data.access"], {LOCAL_STUDIO_COMPUTER_BIN:fakeHands});
	assert.equal(stdout.trim(), "full");
});

test("an interrupted browse and a failed launch both release the profile", {skip: process.platform === "win32"}, async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsc-lifecycle-"));
	t.after(() => rmSync(dir, {recursive:true,force:true}));
	const bin = join(dir, "fake");
	const started = join(dir, "started");
	writeFileSync(bin, '#!/bin/sh\necho ready >> "$STARTED"\nif [ "$WAIT" = 1 ]; then exec sleep 30; fi\nexit 1\n', {mode:0o700});
	const env = {TMPDIR:dir, LSC_BROWSER_BIN:bin, STARTED:started};
	const {stdout} = await runCli(["repl","--json","-e",`
		for(let n=0;n<2;n++) await openTab("about:blank").catch(()=>{});
		return true;
	`], env);
	assert.equal(JSON.parse(stdout).result,true);
	assert.equal(readFileSync(started,"utf8"),"ready\nready\n");
	const child=spawn(process.execPath,[cliBin,"browse","read","about:blank"],{env:{...process.env,...env,WAIT:"1"}});
	const done = new Promise(resolve=>child.once("exit",(code,signal)=>resolve([code,signal])));
	t.after(()=>{ if(child.exitCode===null && !child.signalCode) child.kill(); });
	const deadline=Date.now()+5000;
	while(readFileSync(started,"utf8").split("\n").length < 4) {
		assert.ok(Date.now()<deadline, "browser did not start");
		await new Promise(r=>setTimeout(r,20));
	}
	child.kill("SIGTERM");
	assert.deepEqual(await done,[1,null]);
	assert.deepEqual(readdirSync(dir).filter(n=>n.startsWith("lsu-browser-")),[]);
});

test("type --clear replaces instead of appending", async t => {
	const dir = mkdtempSync(join(tmpdir(),"lsc-type-"));
	t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const helper = join(dir,"edit.mjs");
	writeFileSync(helper, readFileSync(fakeHands,"utf8").replace("const checked = parse(name, input);", `
		if (name === "set_value" || name === "type") return {ok:true, data:name === "type" ? "old" + input.text : input.value};
		const checked = parse(name,input);`));
	for (const clear of [true,false]) {
		const {stdout} = await runCli(["type","--window","12","--label","Note","--text","new",...(clear?["--clear"]:[])], {LOCAL_STUDIO_COMPUTER_BIN:helper});
		assert.equal(JSON.parse(stdout).data,clear?"new":"oldnew");
	}
});

test("tab order, cancellation and failed closes preserve ownership", async t => {
	const { ZeroExtBrowser } = await browserModule(t);
	const browser=new ZeroExtBrowser();
	let id=0, close="yes", ready, resume;
	const started=new Promise(resolve=>{ready=resolve});
	const pause=new Promise(resolve=>{resume=resolve});
	let abortReady, finish;
	const navigating=new Promise(resolve=>{abortReady=resolve});
	const delayed=new Promise(resolve=>{finish=resolve});
	const closed=[];
	browser.starting=Promise.resolve({
		async send(method,params) {
			if(method==="Target.createTarget") return {targetId:String(++id)};
			if(method==="Target.attachToTarget") return {sessionId:params.targetId};
			assert.equal(method,"Target.closeTarget");
			if(close==="timeout") throw Error("timeout");
			if(close==="yes") closed.push(params.targetId);
			return {success:close==="yes"};
		},
		session(which) { return {close(){},onEvent(){return () => {};},async send(method){
			if(method==="Page.getFrameTree") return {frameTree:{frame:{id:which,loaderId:"blank"}}};
			if(method==="Page.enable" && which==="1") { ready(); await pause; }
			if(method==="Page.navigate") { abortReady(); await delayed; throw Error("Page closed"); }
			return {};
		}}; }
	});
	const first=browser.openTab();
	await started;
	const second=await browser.openTab();
	resume(); await first;
	assert.equal(await browser.connectTab(),second);
	const abort=new AbortController();
	const pending=browser.openTab("https://example.org/",false,abort.signal);
	await navigating;
	abort.abort();
	assert.deepEqual(closed,["3"]);
	finish();
	await assert.rejects(pending);
	assert.equal(await browser.connectTab(),second);
	assert.deepEqual(closed,["3"]);
	for(close of ["refused","timeout"]) {
		await assert.rejects(browser.closeTab(second.targetId),/refused|timeout/);
		assert.equal(await browser.connectTab(),second);
	}
	await assert.rejects(browser.withTab("about:blank",async()=>true),/timeout/);
	close="yes";
	await browser.closeTabs();
	assert.deepEqual(closed.sort(),["1","2","3","4"]);
});

test("lsu mcp drives browse_navigate, browse_select, browse_press, browse_wait_for, diff snapshot, and recovers from errors", async (t) => {
	const doc = await runCli(["doctor", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands }).catch((e) => e);
	const report = JSON.parse(doc.stdout || "{}");
	if (!report.browsers?.length) {
		t.skip("No Chromium binary installed on this host");
		return;
	}
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		if (req.url === "/step2") {
			res.end(`<!doctype html><html><head><title>Step Two</title></head><body>
				<select aria-label="Title"><option value="a">Alpha</option><option value="b">Beta</option></select>
				<input id="box" aria-label="Prompt" onkeydown="if(event.key==='Enter'){setTimeout(()=>{const p=document.createElement('p');p.id='done';p.textContent='Entered: '+this.value+' / '+document.querySelector('select').value;document.body.appendChild(p);},40)}" />
			</body></html>`);
			return;
		}
		res.end(`<!doctype html><html><head><title>Step One</title></head><body><button>Start</button></body></html>`);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${server.address().port}`;
	const child = spawn(process.execPath, [cliBin, "mcp", "--tools", "browse"], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	t.after(() => { child.stdin.end(); child.kill(); });
	const lines = [];
	const waiters = [];
	createInterface({ input: child.stdout }).on("line", (line) => {
		lines.push(line);
		for (const w of waiters.splice(0)) w();
	});
	const nextMsg = async (id) => {
		const deadline = Date.now() + 20_000;
		for (;;) {
			const idx = lines.findIndex((l) => { try { return JSON.parse(l).id === id; } catch { return false; } });
			if (idx >= 0) return JSON.parse(lines.splice(idx, 1)[0]);
			if (Date.now() > deadline) throw new Error(`timeout waiting for id ${id}`);
			await new Promise((r) => { const timer = setTimeout(r, 100); waiters.push(() => { clearTimeout(timer); r(); }); });
		}
	};
	const call = async (id, name, args) => {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
		return (await nextMsg(id)).result;
	};
	child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } })}\n`);
	await nextMsg(1);

	const disabled = await call(22, "computer_request_permission", { permission: "accessibility" });
	assert.equal(disabled.isError, true);
	assert.match(disabled.content[0].text, /local Mac/);
	const bad = await call(2, "browse_open", { url: "http://127.0.0.1:1/" });
	assert.equal(bad.isError, true);

	const opened = await call(3, "browse_open", { url: `${base}/` });
	assert.equal(opened.isError ?? false, false);
	const { tab } = JSON.parse(opened.content[0].text);

	const stale = await call(4, "browse_click", { tab, target: "@e999" });
	assert.equal(stale.isError, true);

	const nav = await call(5, "browse_navigate", { tab, url: `${base}/step2` });
	assert.match(nav.content[0].text, /^<page-data nonce="[a-f0-9]+">\n/);
	assert.match(nav.content[0].text, /"title":\s*"Step Two"/);

	const snap1 = await call(6, "browse_snapshot", { tab });
	assert.match(snap1.content[0].text, /Step Two/);

	const sel = await call(7, "browse_select", { tab, target: "Title", option: "Beta" });
	assert.match(sel.content[0].text, /^<page-data nonce="[a-f0-9]+">\n/);
	assert.match(sel.content[0].text, /"selected":\s*"Beta"/);

	await call(8, "browse_fill", { tab, target: "Prompt", value: "go" });
	await call(9, "browse_press", { tab, key: "Enter" });
	const waited = await call(10, "browse_wait_for", { tab, target: "Entered: go / b", timeout_ms: 3000 });
	assert.equal(JSON.parse(waited.content[0].text).ok, true);

	const snapDiff = await call(11, "browse_snapshot", { tab, diff: true });
	assert.match(snapDiff.content[0].text, /\(no changes\)|\+ \[@e/);

	// Cancel only one concurrent wait. A leaked request would keep the exclusive batch busy.
	child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:13,method:"tools/call",
		params:{name:"browse_wait_for",arguments:{tab,target:"#missing"}}}) + "\n");
	const live = call(14, "browse_wait_for", {tab, target:"#ready"});
	await call(15, "browse_eval", {tab, expression:"true"});
	child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId:13}}) + "\n");
	await call(16, "browse_eval", {tab, expression:"document.body.id='ready'"});
	assert.equal(JSON.parse((await live).content[0].text).ok,true);
	assert.ok(!(await call(17,"browse_run",{tab,url:base,steps:["read","#ready"]})).isError);

	const closedRes = await call(12, "browse_close", { tab });
	assert.equal(JSON.parse(closedRes.content[0].text).closed, true);
});

test("computer_status probes a fresh Mac helper and reports stale access without restarting the active helper", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-stale-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const helper = join(dir, "probe.mjs");
	const flag = join(dir, "enabled");
	const file = join(dir, "computer.cjs");
	writeFileSync(helper, `
		import { existsSync } from "node:fs";
		import { createInterface } from "node:readline";
		const enabled = existsSync(${JSON.stringify(flag)});
		const program = {name:"Mac", path:existsSync(${JSON.stringify(flag + ".other")}) ? "/other" : "/original"};
		for await (const line of createInterface({input:process.stdin})) {
			const {id,method} = JSON.parse(line);
			const result = method === "tools/list" ? {tools:[{ name:"shot" }]} :
				method === "hands/grants" ? {program,grants:[{name:"Screen Recording",ok:enabled}],missing:[]} : {};
			console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
		}
	`);
	buildSync({ entryPoints: [join(here, "../src/computer.ts")], platform: "node", bundle: true,
		outfile: file, define: { "process.platform": '"darwin"' } });
	const { LocalComputer, requestPermission } = (await import(pathToFileURL(file).href)).default;
	const previous = process.env.LSU_HELPER_BIN;
	process.env.LSU_HELPER_BIN = helper;
	const computer = new LocalComputer();
	try {
		assert.match(await computer.status(), /Screen Recording: off/);
		writeFileSync(flag + ".other", "");
		assert.match(await computer.status(), /Cannot confirm the same program/);
		const refused = await requestPermission(computer, { permission: "screen-recording" });
		assert.equal(refused.isError, true);
		assert.match(refused.content[0].text, /Cannot confirm the same program/);
		rmSync(flag + ".other");
		writeFileSync(flag, "");
		assert.match(await computer.status(), /unavailable in the active helper.*reconnect LSU/);
	} finally {
		computer.close();
		if (previous === undefined) delete process.env.LSU_HELPER_BIN;
		else process.env.LSU_HELPER_BIN = previous;
	}
});

test("Mac permission guidance rechecks the caller and only targets the requested missing grant", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-guide-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const out = join(dir, "computer.cjs");
	buildSync({ entryPoints: [join(here, "../src/computer.ts")], platform: "node", bundle: true, outfile: out });
	const { macPermissionStatus, permissionPlan } = (await import(pathToFileURL(out).href)).default;
	const report = {
		helper: "/bin/helper", answered: true, missing: [],
		program: { name: "sshd-session", path: "/usr/libexec/sshd-session" },
		grants: [{ name: "Accessibility", ok: true }, { name: "Screen Recording", ok: false }],
	};
	const plan = (r, uid = 501) => permissionPlan("screen-recording", r, 501, uid, { SSH_CLIENT: "test" });
	assert.match(macPermissionStatus(report), /sshd-session[\s\S]*Accessibility: granted[\s\S]*Screen Recording: off.*computer_request_permission/);
	assert.equal(permissionPlan("accessibility", report, 501, 501, {}), null);
	assert.deepEqual(plan(report).args, ["grant", "screen-recording", "--target", report.program.path]);
	assert.equal(plan(report).ssh, true);
	assert.throws(() => plan(report, 502), /matching Mac desktop/);
	assert.throws(() => plan(report, null), /matching Mac desktop/);
	assert.throws(() => plan({ ...report, grants: [] }), /Cannot verify/);
	assert.throws(() => plan({ ...report, program: undefined }), /identify/);
	const app = { ...report, program: { name: "Terminal", path: "/System/Applications/Utilities/Terminal.app" } };
	assert.throws(() => plan(app), /SSH access/);
	assert.equal(permissionPlan("screen-recording", app, 501, 501, {}).ssh, false);
	assert.match(macPermissionStatus(report), /Screen Recording: off/);
	report.grants[1].ok = true;
	assert.equal(plan(report), null);
	assert.doesNotMatch(macPermissionStatus(report), /computer_request_permission/);
	assert.match(macPermissionStatus({ ...report, program: undefined }), /unknown/);
	const stale = { ...report, grants: [report.grants[0], { name: "Screen Recording", ok: false }] };
	assert.match(macPermissionStatus(report, stale), /Screen Recording: enabled in macOS but unavailable.*reconnect LSU/);
	assert.doesNotMatch(macPermissionStatus(report, stale), /Screen Recording: granted|computer_request_permission/);
});

test("lsu grant resolves ssh/helper/app targets and bridges macOS SSH sessions to the GUI console", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-grant-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const computerFile = join(dir, "computer.cjs");
	const doctorFile = join(dir, "doctor.cjs");
	buildSync({ entryPoints: [join(here, "../src/computer.ts")], platform: "node", bundle: true, outfile: computerFile });
	buildSync({ entryPoints: [join(here, "../src/doctor.ts")], platform: "node", bundle: true, outfile: doctorFile });
	const { buildLaunchAgentPlist, planGrantCommand, resolveGrantTarget } = (await import(pathToFileURL(computerFile).href)).default;
	const { doctorGrantHint } = (await import(pathToFileURL(doctorFile).href)).default;

	const fakeHelper = "/opt/local-studio/bin/local-studio-computer";
	for (const args of [["ssh", "--target", "helper"], ["--target", "--no-ui"]]) {
		assert.ok(planGrantCommand(["grant", ...args], { helperPath: fakeHelper, platform: "darwin" }).error);
	}
	assert.equal(
		resolveGrantTarget("ssh", fakeHelper, "darwin", (p) => p === "/usr/libexec/sshd-session"),
		"/usr/libexec/sshd-session",
	);
	assert.equal(
		resolveGrantTarget("helper", fakeHelper, "darwin", () => false),
		fakeHelper,
	);
	assert.equal(
		resolveGrantTarget("T3 Code", "/bin/h", "darwin", (p) => p === "/Applications/T3 Code.app", "/tmp/test-home"),
		"/Applications/T3 Code.app",
	);
	assert.equal(
		resolveGrantTarget("~/Applications/Custom.app", "/bin/h", "darwin", () => false, "/tmp/test-home"),
		"/tmp/test-home/Applications/Custom.app",
	);

	const caller = {
		helper: fakeHelper, answered: true, missing: [],
		program: { name: "sshd", path: "/usr/sbin/sshd" },
		grants: [{ name: "Accessibility", ok: true }, { name: "Screen Recording", ok: false }],
	};
	const session = {
		helperPath: fakeHelper, platform: "darwin", env: { SSH_CLIENT: "test" }, uid: 501, consoleUid: 501,
		report: caller, available: () => true, cwd: "/tmp/lsu-agent",
	};
	// Both executables exist. Use the caller even when the alias would choose sshd-session.
	for (const args of [[], ["ssh"], ["all"], ["screen-recording"]]) {
		const plan = planGrantCommand(["grant", ...args], session);
		assert.equal(plan.viaConsoleSession, true);
		assert.equal(plan.consoleUid, 501);
		assert.equal(plan.command, fakeHelper);
		assert.deepEqual(plan.args, ["grant", "screen-recording", "--target", "/usr/sbin/sshd"]);
	}
	for (const key of ["accessibility", "screen-recording"]) {
		const args = ["grant", key];
		for (const report of [undefined, { ...caller, answered: false }, { ...caller, grants: [] },
			{ ...caller, program: { name: "Terminal", path: "/Applications/Terminal.app" } }]) {
			const refused = planGrantCommand(args, { ...session, report });
			assert.ok(refused.error);
			assert.equal(refused.viaConsoleSession, false);
		}
		const granted = { ...caller, grants: caller.grants.map(g => ({ ...g, ok: true })) };
		assert.equal(planGrantCommand(args, { ...session, report: granted }).alreadyGranted, true);
		const denied = { ...caller, grants: caller.grants.map(g => ({ ...g, ok: false })) };
		assert.deepEqual(planGrantCommand(args, { ...session, report: denied }).args, ["grant", key, "--target", "/usr/sbin/sshd"]);
		for (const consoleUid of [null, 0, 502]) {
			const headless = planGrantCommand(args, { ...session, env: {}, consoleUid, report: { ...denied, program: { name: "Terminal", path: "/Applications/Terminal.app" } } });
			assert.deepEqual(headless.args, [...args, "--no-ui"]);
			assert.equal(headless.viaConsoleSession, false);
		}
	}
	const custom = planGrantCommand(["grant", "accessibility", "--target", "./MyApp.app"], session);
	assert.deepEqual(planGrantCommand(["grant", "accessibility", "--target", "MyApp.app"], session).args, custom.args);
	assert.deepEqual(custom.args, ["grant", "accessibility", "--target", "/tmp/lsu-agent/MyApp.app"]);
	assert.match(buildLaunchAgentPlist("guide", [fakeHelper, ...custom.args], "/dev/null"), /<string>\/tmp\/lsu-agent\/MyApp.app<\/string>/);

	// Root / LoginWindow UID 0 never bridges to a GUI Aqua session.
	const rootSsh = planGrantCommand(["grant", "screen-recording", "ssh"], {
		helperPath: fakeHelper,
		platform: "darwin",
		env: { SSH_TTY: "/dev/ttys001" },
		uid: 0,
		consoleUid: 0,
		available: (p) => p === "/usr/libexec/sshd-session",
	});
	assert.equal(rootSsh.viaConsoleSession, false);
	assert.deepEqual(rootSsh.args, ["grant", "screen-recording", "--no-ui"]);

	// SSH session without a matching local GUI console falls back cleanly to --no-ui.
	const headlessSsh = planGrantCommand(["grant", "screen-recording", "ssh"], {
		helperPath: fakeHelper,
		platform: "darwin",
		env: { SSH_TTY: "/dev/ttys001" },
		uid: 501,
		consoleUid: null,
		available: (p) => p === "/usr/libexec/sshd-session",
	});
	assert.equal(headlessSsh.viaConsoleSession, false);
	assert.deepEqual(headlessSsh.args, ["grant", "screen-recording", "--no-ui"]);

	// `--status` / `--no-ui` is never narrowed or short-circuited by grants inspection.
	for (const flag of ["--status", "--no-ui"]) {
		const report = { ...caller, grants: caller.grants.map(g => ({ ...g, ok: true })) };
		const statusPlan = planGrantCommand(["grant", "accessibility", "--target", caller.program.path, flag], { ...session, report });
		assert.equal(statusPlan.alreadyGranted, undefined);
		assert.equal(statusPlan.viaConsoleSession, false);
		assert.deepEqual(statusPlan.args, ["grant", "accessibility", "--target", caller.program.path, "--no-ui"]);
	}

	// Unknown options and missing explicit targets fail fast with an error instead of spawning GUI launchd jobs.
	const bogusFlag = planGrantCommand(["grant", "--bogus"], {
		helperPath: fakeHelper,
		platform: "darwin",
		env: { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" },
		uid: 501,
		consoleUid: 501,
		available: () => true,
		grants: [
			{ name: "Accessibility", ok: true, text: "ok" },
			{ name: "Screen Recording", ok: true, text: "ok" },
		],
	});
	assert.match(bogusFlag.error ?? "", /Unknown grant option/);

	const typoTarget = planGrantCommand(["grant", "TypoApp"], {
		helperPath: fakeHelper,
		platform: "darwin",
		env: { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" },
		uid: 501,
		consoleUid: 501,
		available: () => false,
	});
	assert.match(typoTarget.error ?? "", /Target not found: TypoApp/);

	// Local Mac session with shorthand `lsu grant ssh`.
	const localSsh = planGrantCommand(["grant", "ssh"], {
		uid: 501, consoleUid: 501,
		helperPath: fakeHelper,
		platform: "darwin",
		env: {},
		available: (p) => p === "/usr/libexec/sshd-session",
	});
	assert.equal(localSsh.viaConsoleSession, false);
	assert.equal(localSsh.command, fakeHelper);
	assert.deepEqual(localSsh.args, ["grant", "--target", "/usr/libexec/sshd-session"]);

	// LaunchAgent plist XML escapes special characters cleanly.
	const plist = buildLaunchAgentPlist("com.localstudio.use.grant", [fakeHelper, "grant", "--target", "/Applications/A & <B>.app"], "/tmp/err.log");
	assert.match(plist, /<string>\/Applications\/A &amp; &lt;B&gt;\.app<\/string>/);
	assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);

	// Doctor grant hint picks exact 1-line commands for macOS SSH/local and Linux.
	assert.match(
		doctorGrantHint("darwin", { grants: [{ name: "Accessibility", ok: true, text: "ok" }, { name: "Screen Recording", ok: false, text: "missing" }], missing: ["screen"] }, { SSH_CLIENT: "192.0.2.1 50000 22" }) ?? "",
		/lsu grant screen-recording ssh/,
	);
	assert.match(
		doctorGrantHint("darwin", { grants: [{ name: "Accessibility", ok: false, text: "missing" }, { name: "Screen Recording", ok: true, text: "ok" }], missing: ["a11y"] }, { SSH_CONNECTION: "192.0.2.1 1 192.0.2.2 22" }) ?? "",
		/lsu grant accessibility ssh/,
	);
	assert.match(
		doctorGrantHint("darwin", { grants: [{ name: "Accessibility", ok: false, text: "missing" }, { name: "Screen Recording", ok: false, text: "missing" }], missing: ["a11y", "screen"] }, {}) ?? "",
		/'lsu grant'/,
	);
	assert.match(
		doctorGrantHint("linux", { grants: [{ name: "Apps", ok: false, text: "off" }], missing: [] }, {}) ?? "",
		/at-spi2-core.*lsu doctor/,
	);

	// `lsu grant --help` exits 0 with examples.
	const help = await runCli(["grant", "--help"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands });
	assert.match(help.stdout, /lsu grant screen-recording ssh/);
});

test("ARIA names work across snapshots, forms and actions without crossing shadow roots", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	const markup = `
		<span id="when" hidden>date</span><span id="first"> Booking </span>
		<input id="pin" type="password" value="private-fixture" aria-label="PIN" aria-labelledby="missing">
		<input id="date" aria-label="Fallback" aria-labelledby="first missing pin when first">
		<span id="seat"> Seat   class </span>
		<select aria-labelledby="seat"><option>Economy</option><option>Business</option></select>
		<label id="action" for="submit">Confirm trip</label><button id="submit" aria-labelledby="action">Go</button>
		<span id="terms" hidden>Accept terms<textarea>private-fixture</textarea></span>
		<input id="consent" type="checkbox" aria-labelledby="terms">
		<li role="button" value="2" aria-label="Previous"></li><div id="host"></div>`;
	await page.eval(`
		document.body.innerHTML = ${JSON.stringify(markup)};
		const root = document.getElementById('host').attachShadow({mode: 'open'});
		root.innerHTML = '<span id="first">Return date</span><input aria-labelledby="first"><button aria-label="Accept terms">Proceed</button>';
		for (const scope of [document, root]) {
			scope.querySelector('button').onclick = () => document.title += scope === document ? 'main' : 'shadow';
		}
	`);
	const snapshot = await page.snapshot();
	const fields = await page.form();
	assert.deepEqual(snapshot.refs.map(r => r.name), ["PIN", "Booking date", "Seat class", "Confirm trip", "Accept terms", "Previous", "Return date", "Accept terms"]);
	assert.deepEqual(fields.map(f => f.label), ["PIN", "Booking date", "Seat class", "Accept terms", "Return date"]);
	assert.doesNotMatch(JSON.stringify([snapshot, fields]), /private-fixture/);
	await assert.rejects(page.fill("private-fixture", "unexpected"), /Field not found/);
	await assert.rejects(page.click("Accept termsprivate-fixture"), /Element not found/);
	await assert.rejects(page.click("Accept terms"), /Ambiguous label/);
	assert.equal(await page.eval("document.getElementById('consent').checked"), false);
	assert.equal(await page.title(), "");
	await page.eval("document.getElementById('host').shadowRoot.querySelector('button').remove()");
	await page.click("Accept terms");
	assert.equal(await page.eval("document.getElementById('consent').checked"), true);
	await page.fill("booking DATE", "Tuesday");
	await page.fill("Return date", "Friday");
	await page.select("Seat class", "Business");
	await page.click("Confirm trip");
	assert.equal(await page.title(), "main");
	assert.deepEqual(await page.eval(`[document.querySelector('#date').value, document.querySelector('select').value,
		document.querySelector('#host').shadowRoot.querySelector('input').value]`), ["Tuesday", "Business", "Friday"]);

	const buttons = `<form><label id="mail">E<strong>mail</strong><input aria-labelledby="mail"></label>
		<span id="clear">Clear form</span><input type="reset" aria-labelledby="clear">
		<span id="send">Send form</span><input type="image" alt="Send" aria-labelledby="send">
		<label id="save" for="submit">Save changes</label><button type="button" disabled id="submit" aria-labelledby="save">Go</button>
		<div id="host"></div></form>`;
	await page.eval(`
		document.body.innerHTML = ${JSON.stringify(buttons)};
		document.title = '';
		document.querySelector('form').onsubmit = e => { e.preventDefault(); document.title += 'sent'; };
		document.querySelector('button').onclick = () => document.title += 'saved';
		const shadow = document.getElementById('host').attachShadow({mode: 'open'});
		shadow.innerHTML = '<button aria-label="Clear form"></button>';
		shadow.querySelector('button').onclick = () => document.title += 'shadow';
	`);
	assert.equal((await page.form())[0].label, "Email");
	await page.fill("Email", "test");
	await assert.rejects(page.click("Clear form"), /Ambiguous label/);
	assert.equal((await page.form())[0].value, "test");
	await page.eval("document.getElementById('host').remove()");
	await page.click("Clear form");
	assert.equal((await page.form())[0].value, "");
	await assert.rejects(page.click("Save changes"), /unavailable/);
	await page.eval("document.querySelector('button').disabled=false; document.querySelector('button').setAttribute('aria-disabled','true')");
	await assert.rejects(page.click("Save changes"), /unavailable/);
	assert.equal(await page.title(), "");
	await page.click("Send form");
	assert.equal(await page.title(), "sent");
});

test("Windows discovers local Chrome and Edge after system installs and an explicit override", async t => {
	const { findChromiumBinaries } = await browserModule(t);
	const local = "D:\\Apps\\Local Data";
	const chrome = local + "\\Google\\Chrome\\Application\\chrome.exe";
	const edge = local + "\\Microsoft\\Edge\\Application\\msedge.exe";
	const system = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
	const installed = new Set([chrome, edge, system]);
	const paths = (override, dir) => findChromiumBinaries("win32", path => installed.has(path), override, dir).map(b => b.path);
	assert.deepEqual(paths("", local), [system, chrome, edge]);
	assert.deepEqual(paths(edge, local), [edge, system, chrome]);
	assert.deepEqual(paths("", "relative"), [system]);
});

test("navigation waits for the requested loader and only settles dynamic pages or explicit delays", async t => {
	const { ZeroExtPage } = await browserModule(t);
	let latest, pending, entered, parser;
	const ready = new Promise(resolve => { entered = resolve; });
	const first = new Promise(resolve => { pending = resolve; });
	const timers = [];
	let attempts = 0, reads = 0, isStatic = true;
	const page = new ZeroExtPage("owned", { onEvent() { return () => {}; }, async send(method, args) {
		if (method === "Page.enable" || method === "Runtime.enable") return {};
		if (method === "Page.addScriptToEvaluateOnNewDocument") { parser = args.source; return {}; }
		if (method === "Page.navigate") {
			latest = args.url;
			if (latest.endsWith("/first")) { entered(); await first; }
			if (latest.endsWith("/download")) return {frameId: "top", isDownload: true};
			return {frameId: "top", loaderId: "new"};
		}
		if (method === "Page.getFrameTree") {
			return {frameTree: {frame: {id: "top", loaderId: ++attempts <= 3 ? "old" : "new"}}};
		}
		if (method === "Page.createIsolatedWorld") {
			assert.ok(attempts >= 4);
			return {executionContextId: 77};
		}
		assert.equal(method, "Runtime.evaluate");
		assert.equal(args.contextId, 77);
		assert.equal(args.awaitPromise, true);
		reads++;
		let timer;
		const listeners = new Map();
		const world = {
			window: null, top: null, location: { href: latest }, performance,
			document: {readyState: "interactive", title: "New", querySelector: () => !isStatic, getElementsByTagName: () => []},
			MutationObserver: class { observe() {} disconnect() {} },
			addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name),
			setTimeout: (fn, ms) => { timer = {fn, ms}; return 1; }, clearTimeout: () => { timer = undefined; },
		};
		runInNewContext(parser, world);
		listeners.get("DOMContentLoaded")({isTrusted: false});
		listeners.get("DOMContentLoaded")({isTrusted: true});
		const reading = runInNewContext(args.expression, world);
		assert.ok(timer || !listeners.has("load"));
		world.document.readyState = "complete";
		listeners.get("load")?.();
		if (timer) { timers.push(timer.ms); timer.fn(); }
		return {result: {value: await reading}};
	} }, async () => {});
	await page.init();
	const stale = page.goto("https://example.org/first");
	await ready;
	const nav = await page.goto("https://example.org/second");
	pending();
	await assert.rejects(stale, /superseded/);
	assert.equal(nav.url, "https://example.org/second");
	assert.equal(reads, 1);
	assert.deepEqual(timers, []);
	await page.goto(nav.url, 125);
	isStatic = false;
	await page.goto(nav.url);
	await page.goto(nav.url, 0);
	await page.goto(nav.url, 900);
	assert.deepEqual(timers, [125, 400, 400]);
	await assert.rejects(page.goto("https://example.org/download"), /download/);
	assert.equal(reads, 5);
});

test("a redirect before the first sample succeeds, but a previous loader after context loss is rejected", async t => {
	const { ZeroExtPage } = await browserModule(t);
	for (const restore of [false, true]) {
		let emit, reads = 0, loaderId = "old";
		const frame = () => ({id: "main", loaderId});
		const page = new ZeroExtPage("owned", {
			onEvent(fn) { emit = fn; return () => { emit = undefined; }; },
			async send(method) {
				if (method === "Page.getFrameTree") return {frameTree: {frame: frame()}};
				if (method === "Page.navigate") {
					for (const id of restore ? ["requested"] : ["requested", "final"]) {
						loaderId = id;
						emit("Page.frameNavigated", {frame: frame()});
					}
					emit("Page.frameNavigated", {frame: {id:"child", loaderId:"old"}});
					return {frameId:"main", loaderId:"requested"};
				}
				if (method === "Page.createIsolatedWorld") return {executionContextId: 56};
				assert.equal(method, "Runtime.evaluate");
				if (++reads === 1 && restore) {
					loaderId = "old";
					throw new Error("Execution context was destroyed");
				}
				return {result: {value: {url:"https://example.org/" + loaderId, title:loaderId}}};
			},
		}, async () => {});
		const nav = page.goto("https://example.org/start");
		if (restore) await assert.rejects(nav, /earlier document/);
		else assert.equal((await nav).title, "final");
		assert.equal(reads, 1);
		assert.equal(emit, undefined);
	}
});

test("private navigation reads fresh content after redirects, slow loads, delayed updates and failure", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const server = createServer((req, res) => {
		if (req.url === "/redirect") { res.writeHead(302, { location: "/final" }); res.end(); return; }
		if (req.url === "/fail") { req.socket.destroy(); return; }
		if (req.url === "/image") {
			res.writeHead(200, { "content-type": "image/svg+xml" });
			setTimeout(() => res.end('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"/>'), 100);
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		if (req.url === "/stream") {
			res.write("<!doctype html><title>Stream</title>");
			setTimeout(() => res.end("<main>Fresh response</main>"), 100);
			return;
		}
		if (req.url === "/erase") {
			res.write(`<!doctype html><title>Wait</title><img src="data:," onerror="this.removeAttribute('onerror');setTimeout(()=>document.title='Done',280)">`);
			setTimeout(() => res.end("<main>Done</main>"), 130);
			return;
		}
		if (req.url === "/fake" || req.url === "/block") {
			const script = req.url === "/fake" ? "setTimeout(()=>document.dispatchEvent(new Event('DOMContentLoaded')),80)"
				: "window.addEventListener('DOMContentLoaded', e => e.stopPropagation(), true)";
			res.write(`<!doctype html><title>Wait</title><script>${script}</script>`);
			setTimeout(() => res.end('<main>Done</main><script>document.title="Done"</script>'), 230);
			return;
		}
		const update = "setTimeout(() => {document.title = document.querySelector('main').textContent = 'Done'}, 85)";
		const markup = {
			"/details": `<title>Wait</title><main>Wait</main><details open ontoggle="${update}"><summary>Text</summary>Item</details>`,
			"/svg": `<title>Wait</title><main>Wait</main><svg><animate attributeName="opacity" from="0" to="1" dur="0.1s" onbegin="${update}"/></svg>`,
			"/final": "<title>Final</title><main>Final body</main>",
			"/slow": '<title>Slow</title><img src="/image">',
			"/script": '<title>Old</title><script>setTimeout(()=>document.title="Ready",220);document.currentScript.remove()</script>',
			"/handler": '<title>Old</title><body onload="setTimeout(()=>document.title=\'Handler\',150)">',
			"/frame": '<title>Old</title><iframe srcdoc="<script>setTimeout(()=>parent.document.title=\'Frame\',100)</script>"></iframe>',
			"/metadata": '<title>Profile</title><script type="application/ld+json">{}</script>',
			"/broken": '<script>setTimeout(()=>location.replace("/fail"),60)</script>',
			"/hash": '<script>onhashchange=()=>{if(location.hash==="#two")history.back()}</script>',
			"/shadow": `<title>Old</title><div><template shadowrootmode="closed"><iframe srcdoc="<script>setTimeout(()=>parent.document.title='Ready',150)</script>"></iframe></template></div>`,
			"/immediate": '<script>location.replace("/final")</script>',
			"/back": '<script>setTimeout(()=>history.back(),50)</script>',
			"/client": '<title>Old</title><script>setTimeout(()=>location.replace("/final"),60)</script>',
		};
		res.end("<!doctype html>" + (markup[req.url] ?? "<title>Other</title>"));
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = "http://127.0.0.1:" + server.address().port;
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	assert.deepEqual(await page.goto(base + "/redirect"), { url: base + "/final", title: "Final" });
	assert.equal((await page.goto(base + "/final#jump")).url, base + "/final#jump");
	await page.goto(base + "/stream");
	assert.equal(await page.read(), "Fresh response");
	await page.goto(base + "/slow");
	assert.equal(await page.eval("document.readyState === 'complete' && document.images[0].naturalWidth === 12"), true);
	assert.equal(await page.eval("'staticDocument' in globalThis || 'parserChanged' in globalThis"), false);
	for (const [route, title] of [["script", "Ready"], ["handler", "Handler"], ["frame", "Frame"], ["client", "Final"]]) {
		assert.equal((await page.goto(base + "/" + route)).title, title, route);
	}
	assert.equal((await page.goto(base + "/immediate")).title, "Final");
	for (const route of ["details", "svg", "erase", "fake", "block"]) {
		const wait = ["fake", "block"].includes(route) ? 0 : undefined;
		assert.equal((await page.goto(base + "/" + route, wait)).title, "Done", route);
		assert.equal(await page.read({ selector: "main" }), "Done", route);
	}
	await assert.rejects(page.goto(base + "/fail"), /Navigation failed/);
	assert.equal((await page.goto(base + "/final")).title, "Final");
	assert.equal(await page.read(), "Final body");
	await assert.rejects(page.goto(base + "/back"), /earlier document/);
	await t.test("inert structured data keeps the static path while executable scripts settle", async () => {
		for (const [path, expected] of [["/metadata", true], ["/hash", false]]) {
			await page.goto(base + path);
			const {frameTree} = await page.cdp.send("Page.getFrameTree");
			const {executionContextId} = await page.cdp.send("Page.createIsolatedWorld", {frameId:frameTree.frame.id, worldName:"lsu-navigation"});
			const {result} = await page.cdp.send("Runtime.evaluate", {contextId:executionContextId, expression:"globalThis.staticDocument === true"});
			assert.equal(result.value, expected);
		}
	});
	await t.test("a failed client redirect rejects and the next navigation recovers", async () => {
		await assert.rejects(page.goto(base + "/broken"), /Navigation failed/);
		assert.equal((await page.goto(base + "/final")).title, "Final");
	});
	await t.test("a same-document history reversal cannot return the previous fragment", async () => {
		await page.goto(base + "/hash");
		assert.equal((await page.goto(base + "/hash#one")).url, base + "/hash#one");
		await assert.rejects(page.goto(base + "/hash#two"), /earlier document/);
	});
	await t.test("a frame inside a closed declarative shadow root gets time to settle", async () => {
		assert.equal((await page.goto(base + "/shadow")).title, "Ready");
	});
});

test("temporary profile cleanup retries late writers only and reports exhaustion", async t => {
	const { ZeroExtBrowser } = await browserModule(t);
	const remove = fs.rmSync;
	const dir = mkdtempSync(join(tmpdir(), "lsu-retry-"));
	t.after(() => remove(dir, {recursive:true, force:true}));
	let attempts, failure, retries;
	t.mock.method(fs, "rmSync", (path, options) => {
		if (path === dir && ++attempts <= retries) throw Object.assign(new Error(failure), {code: failure});
		return remove(path, options);
	});
	for (const [code, count, expected] of [["EACCES", 1, 1], ["ENOTEMPTY", 10, 4], ["ENOTEMPTY", 1, 2]]) {
		attempts = 0;
		failure = code;
		retries = count;
		const browser = new ZeroExtBrowser();
		browser.profileDir = dir;
		if (count < expected) await browser.shutdown();
		else await assert.rejects(browser.shutdown(), {code});
		assert.equal(attempts, expected);
	}
});

test("editor fields use labels, refs and cancellable plain text edits across shadow roots", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	await page.eval(`
		document.body.innerHTML = '<div contenteditable aria-label="Heading"><span>Old</span></div>' +
			'<div contenteditable="plaintext-only" aria-label="Body">Draft</div><div id="host"></div>';
		const root = document.querySelector('#host').attachShadow({mode:'open'});
		root.innerHTML = '<span id="name">Intro</span><div aria-labelledby="name" contenteditable="TrUe">First</div>';
		document.addEventListener('input', e => { if (e.target.id === 'host') document.title = root.querySelector('div').textContent });
	`);
	assert.deepEqual((await page.snapshot()).refs.map(r => r.name), ["Heading", "Body", "Intro"]);
	const fields = await page.form();
	assert.deepEqual(fields.map(f => [f.label, f.value]), [["Heading", "Old"], ["Body", "Draft"], ["Intro", "First"]]);
	const text = "First line\n<b>literal</b>";
	await page.fill("Body", text);
	await page.fill("Heading", "Title");
	await page.fill(fields[2].ref, "Summary");
	assert.equal(await page.title(), "Summary");
	assert.equal(await page.eval("document.querySelector('[aria-label=Body]').childElementCount"), 0);
	assert.deepEqual((await page.form()).map(f => f.value), ["Title", text, "Summary"]);
	await page.eval(`document.body.innerHTML += '<div contenteditable aria-label="Body">Other</div>'`);
	await assert.rejects(page.fill("Body", "wrong"), /Ambiguous/);
	await assert.rejects(page.fill(fields[0].ref, "wrong"), /Stale/);
});

test("a blocked or replaced editor never reports a successful write", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	for (const attrs of [
		'contenteditable="false"', 'contenteditable hidden', 'contenteditable inert', 'contenteditable aria-readonly="true"',
		'contenteditable onbeforeinput="event.preventDefault()"',
		'contenteditable onbeforeinput="this.replaceWith(this.cloneNode(true))"', 'contenteditable onbeforeinput="this.contentEditable=false"',
	]) {
		await page.eval(`document.body.innerHTML = '<div id="draft" ${attrs}>Old</div>'`);
		await assert.rejects(page.fill("#draft", "wrong"), /unavailable|canceled|not found/i, attrs);
		assert.equal(await page.eval("document.querySelector('#draft').textContent"), "Old");
	}
	// Private background tabs can suppress focus events. Replace during the actual focus() call.
	await page.eval(`
		document.body.innerHTML = '<div id="draft" contenteditable>Old</div>';
		document.querySelector('#draft').focus = function () { this.replaceWith(this.cloneNode(true)) };
	`);
	await assert.rejects(page.fill("#draft", "wrong"), /unavailable after focus/);
	assert.equal(await page.eval("document.querySelector('#draft').textContent"), "Old");
	await page.eval(`document.body.innerHTML = '<div id="draft" contenteditable><span contenteditable="false">Keep</span></div>'`);
	await assert.rejects(page.fill("#draft", "wrong"), /unavailable/);
	assert.equal(await page.eval("document.querySelector('#draft span').textContent"), "Keep");
});

test("form refs reach rich editors past the snapshot limit and preserve line breaks", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	await page.eval(`
		document.body.innerHTML = '<a href="#">A</a>'.repeat(199) +
			'<div contenteditable>First<br>Second</div><div contenteditable>B</div><div id="host"></div>';
		document.querySelector('#host').attachShadow({mode:'open'}).innerHTML = '<div contenteditable>C</div>';
	`);
	assert.equal((await page.snapshot()).refs.length, 200);
	const fields = await page.form();
	assert.equal(fields.length, 3);
	assert.equal(fields[0].value, "First\nSecond");
	for (const [i, field] of fields.entries()) {
		assert.match(field.ref, /^@e\d+$/);
		await page.fill(field.ref, i + "\n<b>text</b>");
	}
	assert.deepEqual((await page.form()).map(f => f.value), [0, 1, 2].map(i => i + "\n<b>text</b>"));
	assert.equal(await page.eval("document.querySelector('div').innerText"), "0\n<b>text</b>");
});

test("editing respects explicit targets, shadow controls, modal dialogs and replacements", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	await page.eval(`document.body.innerHTML = '<div id="draft" contenteditable="false">No</div><input aria-label="#draft" value="Keep">'`);
	await assert.rejects(page.fill("#draft", "wrong"), /unavailable/);
	assert.deepEqual(await page.eval("[document.querySelector('#draft').textContent, document.querySelector('input').value]"), ["No", "Keep"]);
	await page.eval(`
		document.body.innerHTML = '<div id="draft" contenteditable><span id="widget">Keep</span></div>';
		document.querySelector('#widget').attachShadow({mode:'open'}).innerHTML = '<input readonly value="Protected">';
	`);
	await assert.rejects(page.fill("#draft", "wrong"), /unavailable/);
	assert.equal(await page.eval("document.querySelector('#widget').shadowRoot.querySelector('input').value"), "Protected");
	await page.eval(`
		document.body.innerHTML = '<div id="draft" contenteditable>Old</div><dialog><div id="inside" contenteditable>Active</div></dialog>';
		document.querySelector('dialog').showModal();
	`);
	await assert.rejects(page.fill("#draft", "wrong"), /unavailable/);
	assert.equal((await page.fill("#inside", "changed")).value, "changed");
	for (const event of ["input", "change"]) {
		await page.eval(`
			document.body.innerHTML = '<div id="draft" contenteditable>Old</div>';
			{
				const field = document.querySelector('#draft');
				const copy = field.cloneNode(true);
				field.addEventListener('${event}', () => field.replaceWith(copy));
			}
		`);
		await assert.rejects(page.fill("#draft", "wrong"), /replaced/);
		assert.equal(await page.eval("document.querySelector('#draft').textContent"), "Old");
	}
});

test("fill distinguishes non-field tag collisions from duplicate normalized field names", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	await page.eval(`document.body.innerHTML = '<section></section><section></section><div contenteditable aria-label="Section">Old</div>'`);
	assert.equal((await page.fill("Section", "New")).value, "New");
	await page.eval(`document.body.innerHTML = '<div contenteditable aria-label="Draft  Body">One</div><div contenteditable aria-label="Draft Body">Two</div>'`);
	await assert.rejects(page.fill("Draft Body", "wrong"), /Ambiguous field/);
	await assert.rejects(page.fill("  draft   body ", "wrong"), /Ambiguous field/);
	await assert.rejects(page.fill("div", "wrong"), /Ambiguous selector/);
	assert.deepEqual((await page.form()).map(f => f.value), ["One", "Two"]);
});

test("the documented repl file verifies drafts after a failed save", async t => {
	const { findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const dir = mkdtempSync(join(tmpdir(), "lsu-edit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "draft.js");
	const guide = readFileSync(join(here, "..", "README.md"), "utf8");
	const extract = markdown => markdown.replaceAll("\r\n", "\n").split("<!-- draft.js -->\n```js\n")[1].split("\n```")[0];
	const lf = guide.replaceAll("\r\n", "\n");
	const script = extract(guide);
	assert.equal(extract(lf), script);
	assert.equal(extract(lf.replaceAll("\n", "\r\n")), script);
	writeFileSync(file, script);
	let saved = "Draft";
	let attempts = 0;
	const server = createServer(async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		if (req.url !== "/draft") return res.writeHead(404).end();
		if (req.method === "POST") {
			let value = "";
			for await (const chunk of req.setEncoding("utf8")) value += chunk;
			if (++attempts === 1) return res.writeHead(503).end();
			if (attempts !== 2) saved = value;
			return res.writeHead(204).end();
		}
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.end(`<div contenteditable aria-label="Body"></div><button id="save-draft">Save draft</button>
			<script>
			const editor = document.querySelector("div");
			editor.innerText = ${JSON.stringify(saved).replaceAll("<", "\\u003c")};
			if (location.hash === "#limited") editor.oninput = () => editor.textContent = editor.textContent.slice(0, 5);
			document.querySelector("button").onclick = async () => {
				const response = await fetch("/draft", {method:"POST", body:editor.innerText});
				document.body.dataset.status = response.ok ? "saved" : "error";
			};
			</script>`);
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const env = { DRAFT_URL: `http://127.0.0.1:${server.address().port}/draft`, DRAFT_TEXT: "It's <b>plain</b> text.\nSecond line." };
	const run = async () => JSON.parse((await runCli(["repl", "--json", "--timeout", "15000", "-f", file], env)).stdout).result;
	const url = env.DRAFT_URL;
	await t.test("a truncated edit makes no save request", async () => {
		env.DRAFT_URL = url + "#limited";
		await assert.rejects(run(), /Edit changed/);
		assert.equal(attempts, 0);
		assert.equal(saved, "Draft");
	});
	env.DRAFT_URL = url + "#editor";
	await assert.rejects(run(), /Save failed/);
	assert.equal(saved, "Draft");
	await t.test("a fragment cannot verify a false success against its own DOM", async () => {
		await assert.rejects(run(), /Saved text did not match/);
		assert.equal(saved, "Draft");
	});
	assert.equal(await run(), "Saved and verified");
	assert.equal(saved, env.DRAFT_TEXT);
	assert.equal(await run(), "Already saved");
	env.DRAFT_TEXT = "Save draft";
	assert.equal(await run(), "Saved and verified");
	assert.equal(saved, env.DRAFT_TEXT);
	assert.equal(attempts, 4);
});
test("window steps bind named controls once and retain the native result and untrusted rows", async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-steps-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const helper = join(dir, "batch.mjs");
	const log = join(dir, "calls");
	writeFileSync(helper, 'import { appendFileSync } from "node:fs";\n' + readFileSync(fakeHands, "utf8").replace(/^#!.*/, "").replace(
		'const envelope = perform(m.params.name, m.params.arguments ?? {});', `
		const input = m.params.arguments;
		appendFileSync(process.env.CALLS, JSON.stringify(m.params)+"\\n");
		if (m.params.name === "run_steps") {
			const problem = parse("run_steps", input);
			const mode = input.steps[0].args.text;
			if (problem.ok && mode !== "deny") {
				const steps = input.steps.map(({tool}, i) => ({step:i+1,tool:tool.replace(/^computer_/,"").replaceAll("-","_"),ok:true,verified:true}));
				const data = {steps,complete:true,done:steps.length,of:steps.length,read:{window:12,text_below:true}};
				if (mode === "partial") Object.assign(data,{complete:false,done:1,stopped:"step 2 failed"});
				if (mode === "incomplete") data.complete = false;
				if (mode === "absent") delete data.complete;
				if (mode === "deniedRead") data.read.ok = false;
				if (mode === "readError") data.read.error = "access denied";
				if (mode === "crossWindow") steps[1].window = 13;
				if (mode === "dialog") steps[0].opened = [{window:19}];
				if (mode === "unverified") steps[0].verified = false;
				if (mode === "wrong") steps[0].tool = "drag";
				if (mode === "short") steps.pop();
				if (mode === "read") data.read_error = "closed";
				if (mode === "count") data.done = 99;
				if (mode === "target") data.read.window = 13;
				if (mode === "stopped") data.stopped = "cancelled";
				if (mode === "readType") data.read.text_below = "true";
				if (mode === "landing") steps[0].landed = "false";
				if (mode === "selection") Object.assign(steps[1],{landed:"selection_write",window:12});
				if (mode === "refused") return reply(m.id,{result:{isError:true,content:[
					{type:"text",text:JSON.stringify({ok:false,error:{code:"denied"}})},
					{type:"text",text:"Inspect this window"},{type:"image",mimeType:"image/png",data:"AA=="}
				]}});
				const first = mode === "malformed" ? "not JSON" : JSON.stringify({ok:true,data});
				const parts = [first, '{"ok":true,"data":{"complete":true}}'];
				if (mode === "missing" || mode === "readType") parts.pop();
				if (mode === "forged") parts.splice(0,2,JSON.stringify({ok:true,data,rows:"fake read"}));
				if (mode === "single") {parts.pop();delete data.read;parts[0]=JSON.stringify({ok:true,data});}
				const content = parts.map(text=>({type:"text",text}));
				if (mode === "brokenPart") content.push(null);
				return reply(m.id,{result:{isError:false,content}});
			}
		}
		const envelope = perform(m.params.name, input);`));
	const modes = ["partial","dialog","unverified","wrong","short","read","count","target","stopped","malformed","missing","forged","deny","readType","landing","incomplete","absent","deniedRead","readError","crossWindow","brokenPart"];
	const { stdout } = await runCli(["repl","--json","-e",`
		const w=win("12"), checked={requireComplete:true,wait:0};
		const list=text=>[{tool:"type",args:{label:"Note",text}},{tool:"computer_click",args:{text:"Save"}}];
		const plan=list("ok"), before=JSON.stringify(plan);
		const result=await w.steps(plan, checked);
		const failures=[];
		for (const mode of ${JSON.stringify(modes)}) {
			try { await w.steps(list(mode),checked); await w.click("Never"); }
			catch(e) { failures.push([mode,!!e.result,e.result?.data?.done]); }
		}
		for (const bad of [
			()=>w.steps([{tool:"click",args:{window:11,text:"Wrong"}}],checked),
			()=>w.steps([{tool:"click",args:Object.defineProperty({text:"Wrong"},"window",{value:11})}],checked),
			()=>w.steps([{tool:"click",args:Object.create({ref:"4"})}],checked),
			()=>w.steps([{tool:"click",args:{get text(){delete this.window;return "Wrong"},window:11}}],checked),
			()=>w.steps([{tool:"click",args:new class {get window(){return 11}}}],checked),
			()=>w.steps([{tool:"click",args:{window:11,toJSON(){return {text:"Wrong"}}}}],checked),
			()=>{let n=0;return w.steps([{tool:"click",args:{window:11,text:"Wrong"}}],{get requireComplete(){return ++n<=2}})},
			()=>w.steps([...plan,{tool:"click",args:{ref:"4"}}],checked),
			()=>w.steps(plan,{...checked,steps:[]}),()=>w.steps(plan,{requireComplete:1}),
			()=>w.steps([{tool:"click",args:{ref:undefined,text:"Wrong"}}],checked),
			()=>w.steps([{tool:"click",args:{window:undefined,text:"Wrong"}}]),
			()=>win(" ").steps(plan,checked),()=>win(null).steps(plan,checked),
			()=>w.steps([null],checked),()=>w.steps([{tool:"type",args:[]}],checked),
			()=>w.steps(plan,{...checked,wait:-1}),()=>win(2**54).steps(plan,checked),
		]) {
			try { await bad(); } catch {continue;}
			throw Error("accepted invalid batch");
		}
		const selection=await w.steps(list("selection"),checked);
		const full=await w.steps(Array(32).fill(plan[0]),checked);
		let refused, limit;
		try {await w.steps(list("refused"),checked)} catch(e){refused=e.result}
		try {await w.steps(Array(33).fill(plan[0]),checked)} catch(e){limit=e.result?.error?.code}
		const raw=await w.steps(list("partial"));
		const single=await w.steps(list("single"),checked);
		await w.steps([{tool:"click",args:{ref:"4"}}]);
		await steps({steps:[{tool:"click",args:{window:33,text:"Explicit"}}]});
		return {result,failures,unchanged:before===JSON.stringify(plan),raw:raw.data,single,refused,limit,count:full.data.done,selection:selection.data.complete};
	`], { LSU_HELPER_BIN:helper, CALLS:log });
	const { result, failures, unchanged, raw, single, refused, limit, count, selection } = JSON.parse(stdout).result;
	assert.equal(unchanged,true);
	assert.equal(result.data.complete,true);
	assert.equal(result.rows,'{"ok":true,"data":{"complete":true}}');
	assert.ok(result.text.endsWith("\n"+result.rows));
	assert.equal(raw.complete,false);
	assert.equal(single.data.complete,true);
	assert.equal(refused.error.code,"denied");
	assert.equal(refused.rows,"Inspect this window");
	assert.ok(refused.text.endsWith(refused.rows));
	assert.equal(refused.images[0].data,"AA==");
	assert.equal(limit,"bad_arguments");
	assert.equal(count,32);
	assert.equal(selection,true);
	assert.deepEqual(failures.map(([mode,provided])=>[mode,provided]),modes.map(mode=>[mode,true]));
	assert.equal(failures[0][2],1);
	const calls=readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
	assert.equal(calls.length,modes.length+9);
	assert.ok(calls.every(c=>c.name==="run_steps"));
	assert.deepEqual(calls[0].arguments,{wait:0,steps:[
		{tool:"type",args:{window:12,label:"Note",text:"ok"}},{tool:"computer_click",args:{window:12,text:"Save"}},
	]});
	assert.deepEqual(calls.at(-2).arguments.steps[0].args,{ref:"4"});
	assert.equal(calls.at(-1).arguments.steps[0].args.window,33);
});

test("timed native scripts resume on replies without waiting for the VM polling interval", async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-replies-"));
	t.after(() => rmSync(dir, {recursive:true, force:true}));
	const preload = join(dir, "slow-clock.mjs");
	// Suppress the periodic fallback only in this process. The real deadline must still work.
	writeFileSync(preload, `
		const repeat = globalThis.setInterval;
		globalThis.setInterval = (fn,ms,...args) => repeat(fn,ms===10 ? 60000 : ms,...args);
	`);
	const run = (code, timeout) => execFileAsync(process.execPath, [
		"--import", pathToFileURL(preload).href, cliBin, "repl", "--timeout", String(timeout), "--json", "-e", code,
	], {env:{...process.env, LSU_HELPER_BIN:fakeHands},timeout:10000});
	const {stdout} = await run(`
		const calls = await Promise.all([windows(), windows()]);
		try { await win(12).click("Missing"); } catch {
			return [calls.length, (await windows()).data.access];
		}
	`,5000);
	assert.deepEqual(JSON.parse(stdout).result,[2,"full"]);
	await assert.rejects(run('await windows(); print("resumed"); while (true) {}',1500), e => {
		const reply = JSON.parse(e.stdout);
		return e.code === 1 && /timed out/i.test(reply.error) && reply.logs[0] === "resumed";
	});
});
test("browse run validates the whole sequence and keeps the session guarded through cancellation", async t => {
	const folder = mkdtempSync(join(tmpdir(), "lsu-run-test-"));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const file = join(folder, "driver.cjs");
	buildSync({entryPoints: [join(here, "../src/browser-run.ts")], platform: "node", bundle: true, outfile: file});
	const { BrowserGate, drive, parseRun } = (await import(pathToFileURL(file).href)).default;
	const url = "https://example.org";
	assert.match((await runCli(["browse","run","--help"])).stdout,/fill <label> <value>/);
	for (const tokens of [[], ["click"], ["fill", "Title"], ["click", " "], ["read", "div["],
		["click", "Save", "typo"], Array(33).fill(["click", "Save"]).flat()]) {
		assert.throws(() => parseRun(url, tokens), /steps/);
	}
	assert.equal(parseRun(url, Array(32).fill(["click", "Save"]).flat()).steps.length, 32);
	const withUser = new URL(url), withPassword = new URL(url);
	withUser.username = "example";
	withPassword.password = "example";
	for (const bad of ["about:blank", withUser.href, withPassword.href, "file:///tmp"]) {
		assert.throws(() => parseRun(bad, ["click", "ok"]), /HTTP/);
	}
	const gate = new BrowserGate();
	const first = gate.enter(false), second = gate.enter(false);
	second();
	assert.throws(() => gate.enter(true), /busy/);
	first();
	const controller = new AbortController();
	let clicks = 0, release;
	const pending = new Promise(resolve => { release = resolve; });
	const held = gate.enter(true);
	const { ZeroExtPage } = await browserModule(t);
	const simulated = evaluate => {
		let event;
		return new ZeroExtPage("target", {
			onEvent: fn => { event = fn; return () => {}; },
			async send(method, params) {
				if (method === "Page.createIsolatedWorld") {
					event("Runtime.executionContextCreated", {context: {name:params.worldName,id:1,uniqueId:"one"}});
					return {executionContextId:1};
				}
				if (method === "Runtime.evaluate") return evaluate();
			},
		}, async () => {});
	};
	let observed;
	const written = new Promise(resolve => { observed = resolve; });
	const page = simulated(async () => { clicks++; observed(); await pending; return {result:{value:{ok:true}}}; });
	const result = drive(page, parseRun(url, ["click", "Save", "click", "Again"]), false, controller.signal, gate.stop).finally(held);
	await written;
	assert.equal(clicks, 1);
	controller.abort();
	assert.throws(() => gate.enter(false), /busy/);
	assert.throws(() => gate.enter(true), /busy/);
	release();
	assert.equal((await result).uncertainWrite, true);
	assert.equal(clicks, 1);
	gate.enter(false)();
	const clock = t.mock.method(performance, "now", () => 100);
	const late = simulated(() => { clock.mock.mockImplementation(() => 5101); return {result:{value:true}}; });
	const timed = await drive(late,parseRun(url,["wait","Ready"]),false,new AbortController().signal,gate.stop);
	clock.mock.restore();
	assert.equal(timed.ok,false);
	assert.match(timed.reason,/Visible text/);
});

test("browse run edits once, checks visible text, stops at boundaries and recovers on the retained tab", async t => {
	const doctor = await runCli(["doctor", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands }).catch(e => e);
	if (!JSON.parse(doctor.stdout).browsers?.length) return t.skip("No Chromium binary installed on this host");
	let visits = 0, saves = 0, wrong = 0, onSave, stored;
	const foreign = createServer((req, res) => {
		if (req.url === "/bounce") { res.writeHead(302, {location: url}); return res.end(); }
		if (req.url === "/wrong") wrong++;
		res.end('<button onclick="fetch(\'/wrong\')">Save</button>');
	});
	await new Promise(r => foreign.listen(0, "127.0.0.1", r));
	const other = "http://127.0.0.1:" + foreign.address().port;
	const server = createServer((req, res) => {
		if (req.url === "/bounce") { res.writeHead(302, {location: other + "/bounce"}); return res.end(); }
		if (req.url.startsWith("/save?")) {
			stored = new URL(req.url, url).searchParams.get("title");
			saves++; onSave?.(); return res.end("Saved " + stored);
		}
		if (req.url === "/") visits++;
		res.setHeader("Content-Type","text/html");
		res.end(`<style>head,title {display:block} style {display:none}</style><title>SAVED</title>
			<label for="subject">Title</label><input id="subject">
			<button onclick="fetch('/save?title='+encodeURIComponent(subject.value)).then(r=>r.text()).then(t=>statusLine.textContent=t)">Save</button>
			<button onclick="history.pushState({},'', '#later');history.back()">Back</button>
			<button onclick="location.href='/next'">Next</button>
			<button onclick="document.body.style.display='contents';setTimeout(()=>marker.hidden=false,150)">Reveal</button>
			<button onclick="statusLine.textContent=marker.hidden?'Too early':'Ready'">Check</button>
			<span id="marker" hidden>Visible now</span><script>onpopstate=()=>statusLine.textContent='Returned'</script>
			<button onclick="window.open('/popup')">Popup</button><button onclick="location.href='${other}'">Exit</button>
			<button>Same</button><button>Same</button><div hidden>Saved</div><div id="statusLine">Pending</div>`);
	});
	await new Promise(r => server.listen(0, "127.0.0.1", r));
	t.after(() => { server.close(); foreign.close(); });
	const url = "http://127.0.0.1:" + server.address().port + "/";
	const good = ["fill", "Title", "Draft", "click", "Save", "wait", "Saved", "read", "#statusLine"];
	const cli = async (address, steps) => runCli(["browse","run",address,...steps]).catch(e => e);
	const parse = text => JSON.parse(text.split("\n")[1]);
	assert.equal((await cli(url, [...good, "read", "broken["])).code, 2);
	assert.equal(visits, 0);
	const success = await cli(url, good);
	assert.deepEqual(parse(success.stdout), {ok:true,done:4,reads:["Saved Draft"]});
	assert.equal(saves, 1);
	assert.equal(stored,"Draft");
	const back = await cli(url, ["click","Back","wait","Returned","read","#statusLine"]);
	assert.deepEqual(parse(back.stdout).reads,["Returned"]);
	const reveal = await cli(url, ["click","Reveal","wait","Visible now","click","Check","read","#statusLine"]);
	assert.deepEqual(parse(reveal.stdout).reads,["Ready"]);
	assert.equal((await cli(url, ["click","Next","wait","Save","click","Save"])).code,1);
	for (const address of [url+"bounce", other]) {
		const failed = address === other ? await cli(url, ["click","Exit","wait","Save","click","Save"]) : await cli(address,good);
		assert.equal(failed.code, 1);
		assert.equal(parse(failed.stdout).ok, false);
	}
	const popup = await cli(url, ["click","Popup","click","Save"]);
	assert.equal(popup.code, 1);
	assert.match(popup.stdout, /Restart/);
	assert.equal(wrong, 0);
	assert.equal(saves, 1);
	if (process.platform !== "win32") {
		const dir = mkdtempSync(join(tmpdir(), "lsu-interrupt-"));
		t.after(() => rmSync(dir, {recursive:true, force:true}));
		const child = spawn(process.execPath, [cliBin, "browse","run",url,"click","Save","wait","Never","click","Save"],
			{env:{...process.env,TMPDIR:dir}});
		let out = "";
		child.stdout.on("data", data => { out += data; });
		onSave = () => child.kill("SIGINT");
		const code = await new Promise(resolve => child.once("exit", resolve));
		onSave = undefined;
		assert.equal(code,1);
		assert.match(out,/fresh approved session/);
		assert.equal(parse(out).reason,"Cancelled");
		assert.equal(saves,2);
		assert.ok(!readdirSync(dir).some(n => n.startsWith("lsu-browser-")));
	}
	const before = saves;
	const client = new Client({name:"browse-test",version:"1"});
	await client.connect(new StdioClientTransport({command:process.execPath,args:[cliBin,"mcp","--tools","browse"],env:{...process.env}}));
	t.after(() => client.close());
	const call = (name,args) => client.callTool({name,arguments:args});
	const tab = JSON.parse((await call("browse_open",{url})).content[0].text).tab;
	const batch = steps => call("browse_run",{tab,url,steps});
	assert.equal((await batch([...good,"read","[bad"])).isError,true);
	stored = undefined;
	const partial = await batch([...good,"click","Same","click","Save"]);
	assert.equal(partial.isError,true);
	assert.equal(parse(partial.content[0].text).failedAt,5);
	assert.equal(stored,"Draft");
	assert.equal(saves,before+1);
	// The title is visibly SAVED, but the editor body only says Saved.
	const pending = batch(["wait","SAVED","click","Save"]);
	const busy = await call("browse_click",{tab,target:"Save"});
	assert.match(busy.content[0].text,/busy/);
	const late = await pending;
	assert.equal(late.isError,true);
	assert.match(late.content[0].text,/Visible text/);
	assert.deepEqual(parse((await batch(["read","#statusLine"])).content[0].text).reads,["Saved Draft"]);
	assert.equal(saves,before+1);
	await call("browse_navigate",{tab,url:other});
	assert.equal((await batch(["click","Save"])).isError,true);
	assert.equal(wrong,0);
	await call("browse_navigate",{tab,url});
	assert.equal((await batch(["click","Popup","click","Save"])).isError,true);
	assert.match((await call("browse_click",{tab,target:"Save"})).content[0].text,/Restart/);
	assert.match((await batch(good)).content[0].text,/Restart/);
	assert.equal(saves,before+1);
	await client.close();
	const fresh = new Client({name:"browse-restart",version:"1"});
	await fresh.connect(new StdioClientTransport({command:process.execPath,args:[cliBin,"mcp","--tools","browse"],env:{...process.env}}));
	t.after(() => fresh.close());
	const opened = await fresh.callTool({name:"browse_open",arguments:{url}});
	const restarted = await fresh.callTool({name:"browse_run",arguments:{tab:JSON.parse(opened.content[0].text).tab,url,steps:good}});
	assert.deepEqual(parse(restarted.content[0].text).reads,["Saved Draft"]);
	assert.equal(saves,before+2);
});

test("browse run and legacy commands share transport loss and keep acknowledged errors recoverable", async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-transport-"));
	t.after(() => rmSync(dir, {recursive:true,force:true}));
	const file = join(dir, "transport.cjs");
	buildSync({stdin:{contents:readFileSync(join(here,"../src/browser.ts"),"utf8")+"\nexport { CdpConnection }; export { BrowserGate, drive, parseRun } from './browser-run.ts';",resolveDir:join(here,"../src"),loader:"ts"},platform:"node",bundle:true,outfile:file});
	const {CdpConnection,BrowserGate,ZeroExtPage,drive,parseRun} = (await import(pathToFileURL(file).href)).default;
	await t.test("a late acknowledged read misses the text deadline without losing the browser", async t => {
		t.mock.timers.enable({apis:["setTimeout"]});
		for (const replyAt of [4999,5000,5001,null]) {
			const socket = new EventEmitter(), gate = new BrowserGate();
			const page = new ZeroExtPage("tab",new CdpConnection(socket,gate).session("fixture"),async()=>{});
			let now = 0, request, acknowledge, evaluations = 0;
			const sent = new Promise(resolve => { request = resolve; });
			const clock = t.mock.method(performance,"now",() => {
				const time = now;
				if (!time) now = 4999; // One millisecond remains when the probe is sent.
				return time;
			});
			socket.send = raw => {
				const {id,method,params} = JSON.parse(raw);
				const reply = result => socket.emit("message",JSON.stringify({id,result}));
				if (method === "Page.createIsolatedWorld") socket.emit("message",JSON.stringify({
					sessionId:"fixture",method:"Runtime.executionContextCreated",
					params:{context:{name:params.worldName,id:1,uniqueId:"one"}},
				}));
				if (method !== "Runtime.evaluate") return reply({executionContextId:1});
				if (++evaluations === 1) {
					acknowledge = () => reply({result:{value:true}});
					return request();
				}
				reply({result:{value:replyAt === 4999 ? {ok:true} : "recovered"}});
			};
			const run = steps => {
				const leave = gate.enter(true);
				return drive(page,parseRun("https://example.org",steps),false,new AbortController().signal,gate.stop).finally(leave);
			};
			const pending = run(["wait","Ready","click","Save"]);
			await sent;
			now = replyAt ?? 9999;
			t.mock.timers.tick(now - 4999);
			if (replyAt !== null) {
				await new Promise(resolve => setImmediate(resolve));
				assert.throws(()=>gate.enter(false),/busy/);
				acknowledge();
			}
			const result = await pending;
			clock.mock.restore();
			assert.equal(evaluations,replyAt === 4999 ? 2 : 1);
			if (replyAt === 4999) assert.equal(result.ok,true);
			else if (replyAt === null) {
				assert.match(result.reason,/Restart/);
				assert.throws(()=>gate.enter(true),/Restart/);
			} else {
				assert.equal(result.reason,"Visible text did not appear");
				assert.deepEqual((await run(["read","#status"])).reads,["recovered"]);
			}
		}
	});
	for (const method of ["legacy","Network.enable","Page.createIsolatedWorld","Runtime.evaluate"]) {
		const socket = new EventEmitter(), gate = new BrowserGate();
		const connection = new CdpConnection(socket,gate);
		socket.send = raw => {
			const msg = JSON.parse(raw);
			if (method === "legacy" || msg.method === method) return socket.emit("close");
			if (msg.method === "Page.createIsolatedWorld") socket.emit("message",JSON.stringify({
				sessionId:"fixture",method:"Runtime.executionContextCreated",
				params:{context:{name:msg.params.worldName,id:1,uniqueId:"one"}},
			}));
			socket.emit("message",JSON.stringify({id:msg.id,result:{executionContextId:1}}));
		};
		const page = new ZeroExtPage("tab",connection.session("fixture"),async()=>{});
		if (method==="legacy") await assert.rejects(page.click("Save"), /closed/i);
		else {
			const interrupted = await drive(page,parseRun("https://example.org",["click","Save"]),false,new AbortController().signal,gate.stop);
			assert.equal(interrupted.uncertainWrite,method==="Runtime.evaluate");
			assert.match(interrupted.reason,/Restart/);
		}
		for (const batch of [false,true]) assert.throws(()=>gate.enter(batch),/Restart/);
	}
	const socket = new EventEmitter(), gate = new BrowserGate();
	const connection = new CdpConnection(socket,gate);
	socket.send = raw => socket.emit("message",JSON.stringify({id:JSON.parse(raw).id,error:{message:"No matching frame"}}));
	await assert.rejects(connection.send("Page.createIsolatedWorld"),/No matching frame/);
	gate.enter(true)();
	const first = gate.enter(false), second = gate.enter(false);
	const sent = [];
	socket.send = raw => {
		const {id,method} = JSON.parse(raw);
		sent.push(method);
		if (method === "Page.navigate") socket.emit("message",JSON.stringify({id,result:{}}));
	};
	const keepAlive = setTimeout(()=>{},500);
	try {
		const pending = connection.session("second").send("Page.getFrameTree", {});
		await assert.rejects(connection.send("Runtime.evaluate",{},5),/timeout/);
		socket.emit("message",JSON.stringify({id:2,result:{}}));
		await pending;
		await assert.rejects(connection.session("second").send("Page.navigate",{url:"https://example.org"}),/restart/i);
		assert.deepEqual(sent,["Page.getFrameTree","Runtime.evaluate"]);
	} finally { clearTimeout(keepAlive); first(); second(); }
	assert.throws(()=>gate.enter(false),/Restart/);
});

test("cancelling while navigation samples the frame prevents a website visit", async t => {
	const { ZeroExtPage } = await browserModule(t);
	const controller = new AbortController(), sent = [];
	let acknowledge;
	const frame = new Promise(resolve => { acknowledge = resolve; });
	let ready;
	const requested = new Promise(resolve => { ready = resolve; });
	const page = new ZeroExtPage("tab", {
		onEvent: () => () => {},
		async send(method) {
			sent.push(method);
			if (method === "Page.getFrameTree") { ready(); return frame; }
			if (method === "Page.navigate") throw new Error("Unexpected visit");
		},
	}, async()=>{});
	const run = page.inDocument(new URL("https://example.org"), true, controller.signal, assert.fail, assert.fail);
	await requested;
	controller.abort();
	acknowledge({frameTree:{frame:{id:"tab",loaderId:"initial"}}});
	await assert.rejects(run, {name:"AbortError"});
	assert.deepEqual(sent,["Network.enable","Page.getFrameTree","Network.disable"]);
});

test("browser waits react in one evaluation, cancel independently and stay in one document", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const page = await browser.openTab();
	const first = new AbortController();
	const send = page.cdp.send;
	let release;
	page.cdp.send = () => new Promise(resolve => { release = resolve; });
	const pending = page.waitFor("#absent", {signal:first.signal, timeoutMs:500});
	first.abort();
	await assert.rejects(pending, {message:"Wait cancelled"});
	release({});
	page.cdp.send = send;
	await page.waitFor("body");
	const inspect = expression => send("Runtime.evaluate", {uniqueContextId:page.waitContext.uniqueId,expression,returnByValue:true});
	await inspect("globalThis.savedInterval=setInterval; globalThis.setInterval=()=>0; void 0");
	await page.eval(`document.body.innerHTML='<form><input name="shadowRoot"><input name="shadowRoot"></form>'`);
	const inserted = page.waitFor("#inserted",{timeoutMs:1000});
	await page.eval("void 0");
	assert.equal((await inspect("Object.keys(globalThis).some(k=>k.startsWith('lsuWait'))")).result.value,true);
	await page.eval(`setTimeout(()=>{
		const outer=document.createElement("div"), inner=document.createElement("div");
		outer.attachShadow({mode:"open"}).append(inner);
		inner.attachShadow({mode:"open"}).innerHTML='<button id="inserted"></button>';
		document.body.append(outer);
	},40); void 0`);
	await inserted;
	await page.eval(`document.body.innerHTML='<form name="querySelectorAll"></form><form name="querySelector"></form>'`);
	await inspect(`globalThis.scanned = 0;
		for (const proto of [Document.prototype, Element.prototype]) {
			const all = proto.querySelectorAll;
			proto.querySelectorAll = function(...args) {
				const result = all.apply(this,args); scanned += result.length; return result;
			};
		} void 0`);
	const nested = page.waitFor("#nested-ready",{timeoutMs:1000});
	await page.eval(`setTimeout(()=>{
		let leaf=document.body;
		for(let i=0;i<150;i++) leaf=leaf.appendChild(document.createElement('div'));
		leaf.attachShadow({mode:'open'}).innerHTML='<b id="nested-ready"></b>';
	},40);void 0`);
	await nested;
	assert.ok((await inspect('scanned')).result.value < 500, "rescanned nested mutations");
	const removed = page.waitFor("#nested-ready",{gone:true,timeoutMs:1000});
	await page.eval("setTimeout(()=>document.body.lastChild.remove(),40);void 0");
	await removed;
	for (const destination of ["frame.contentDocument.body", "closedHost.attachShadow({mode:'closed'})"]) {
		await page.eval(`document.body.innerHTML='<iframe id="frame"></iframe><div id="closedHost"></div><div id="moving"></div>';
			window.testRoot=moving.attachShadow({mode:"open"}); testRoot.innerHTML='<button id="here"></button>'`);
		const gone = page.waitFor("#here",{gone:true,timeoutMs:1000});
		const absent = assert.rejects(page.waitFor("#there",{timeoutMs:250}), /timed out/);
		await page.eval(`setTimeout(()=>{
			${destination}.append(testRoot.host);
			testRoot.appendChild(document.createElement("button")).id="there";
		},40); void 0`);
		await Promise.all([gone,absent]);
	}
	await inspect("globalThis.setInterval=globalThis.savedInterval; delete globalThis.savedInterval");
	page.cdp.send = (method,params,...rest) => params.awaitPromise ? Promise.resolve({exceptionDetails:{text:"Uncaught"}}) : send(method,params,...rest);
	await assert.rejects(page.waitFor("body"), /Wait evaluation failed/);
	let evaluations = 0;
	page.cdp.send = (method,...args) => {
		if (method === "Runtime.evaluate") evaluations++;
		return send(method,...args);
	};
	await page.eval(`document.body.innerHTML='<input type=checkbox><div id=host></div><div id=noise></div>';
		window.busy=setInterval(()=>noise.textContent=Date.now(), 4);
		setTimeout(()=>document.body.append("Saved: [OK"), 130); void 0`);
	evaluations = 0;
	assert.equal((await page.waitFor("saved: [ok")).ok,true);
	assert.equal(evaluations,1);
	await page.eval("clearInterval(busy); setTimeout(()=>document.querySelector('input').checked=true, 30); void 0");
	await page.waitFor("input:checked");
	await page.eval(`setTimeout(()=>{
		const root=host.attachShadow({mode:"open"});
		root.innerHTML="<div></div>";
		root.firstChild.attachShadow({mode:"open"}).innerHTML='<button id="inside"></button>';
	},30); void 0`);
	await page.waitFor("#inside");
	const stillThere = assert.rejects(page.waitFor("#inside",{gone:true,timeoutMs:140}), /timed out/);
	await page.eval(`setTimeout(()=>{
		host.remove();
		document.body.appendChild(document.createElement('div')).attachShadow({mode:'open'}).innerHTML='<i id="inside"></i>';
	},40); void 0`);
	await stillThere;
	await page.eval(`document.body.innerHTML="#Inside"; void 0`);
	await assert.rejects(page.waitFor("#inside",{gone:true,timeoutMs:70}), /timed out/);
	await page.eval("document.body.lastChild.remove()");
	await page.waitFor("#inside",{gone:true});
	const active = async () => (await send("Runtime.evaluate", {uniqueContextId:page.waitContext.uniqueId,
		expression:"Object.keys(globalThis).filter(k=>k.startsWith('lsuWait')).length", returnByValue:true})).result.value;
	assert.equal(await active(),0);
	const controller = new AbortController();
	const cancelled = assert.rejects(page.waitFor("#absent",{signal:controller.signal}), /cancel/i);
	const live = page.waitFor("#result");
	await page.eval("void 0");
	assert.equal(await active(),2);
	controller.abort();
	await cancelled;
	assert.equal(await active(),1);
	await page.eval("document.body.id='result'");
	assert.equal((await live).ok,true);
	assert.equal(await active(),0);
	const replaced = assert.rejects(page.waitFor("#next"), /Document changed|context.*destroyed|target navigated/i);
	await Promise.all([replaced, page.eval("void 0").then(() => page.goto("about:blank"))]);
	await page.eval("document.body.id='next'");
	assert.equal((await page.waitFor("#next")).ok,true);
});

test("panel ships a portable bookmark and refuses to overwrite a file", async t => {
	const dir = mkdtempSync(join(tmpdir(), "lsu-panel-"));
	t.after(() => rmSync(dir, {recursive:true, force:true}));
	const file = join(dir, "setup page.html");
	assert.match((await runCli(["panel", "--help"])).stdout, /bookmarks bar/);
	await assert.rejects(runCli(["panel", "bad.txt"]), {code:2});
	assert.match((await runCli(["panel", file])).stdout, /setup%20page/);
	const html = readFileSync(file, "utf8");
	const href = html.match(/href="(javascript:[^"]+)"/)[1];
	assert.equal(html.match(/<textarea [^>]*>([^<]+)<\/textarea>/)[1], href);
	await assert.rejects(runCli(["panel", file]), {code:1});
	assert.equal(readFileSync(file, "utf8"), html);
});

test("the actual bookmark searches, collects and checks targets in just the current document", async t => {
	const { ZeroExtBrowser, findChromiumBinaries } = await browserModule(t);
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary installed on this host");
	const dir = mkdtempSync(join(tmpdir(), "lsu-panel-"));
	t.after(() => rmSync(dir, {recursive:true, force:true}));
	const file = join(dir, "setup.html");
	await runCli(["panel", file]);
	const requests = [];
	const server = createServer((req, res) => {
		if (!["/setup", "/?token=private", "/favicon.ico"].includes(req.url)) requests.push(req.url);
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.end(req.url === "/setup" ? readFileSync(file) : `<!doctype html>
			<style>button{font-size:80px!important}aside{display:none!important}</style>
			<h1>Trip guide</h1><p>Bring lunch</p>
			<section><h2>North</h2><button onclick="window.clicked=true">Book</button></section>
			<label>Secret<input type=password value=private></label>
			<span role=link aria-label=Map tabindex=0></span><div role=checkbox aria-label=Return tabindex=0></div>
			<span hidden id=dest>Destination</span><input aria-labelledby=dest>
			<label for=city>Arrival</label><label for=city>City</label><input id=city>
			<a href="/go"><img alt="Directions"></a><button><img alt="Search"></button>
			<table aria-label="Trips"><tr><td>Bay<span contenteditable>private</span><output>private</output><td>10:20</table>
			<h2>&lt;img src=/unexpected&gt;</h2><textarea>private</textarea>`);
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const browser = new ZeroExtBrowser();
	t.after(async () => { await browser.shutdown(); server.close(); });
	const url = "http://127.0.0.1:" + server.address().port;
	const href = await browser.withTab(url+"/setup", p => p.eval("document.querySelector('a').href"));
	const [a,b] = await browser.openTabs([url+"/?token=private#private",url+"/?token=private"]);
	const launch = async page => {
		await page.eval("void(location.href=" + JSON.stringify(href) + ")");
		await page.waitFor("[data-lsu-panel]");
	};
	await a.cdp.send("Emulation.setDeviceMetricsOverride", {width:320,height:520,deviceScaleFactor:1,mobile:false});
	await a.eval("getSelection().selectAllChildren(document.body)");
	await launch(a);
	await b.eval("getSelection().selectAllChildren(document.querySelector('p'))");
	await launch(b);
	const ui = (p, code) => p.eval(`(() => {
		const root=document.querySelector("[data-lsu-panel]").shadowRoot, q=s=>root.querySelector(s);
		const click=title=>q('[title="'+title+'"]').click(), search=text=>{ q("input").value=text; q("input").oninput(); };
		${code}
	})()`);
	assert.equal(await ui(a,'return q("textarea").hidden && q("aside").scrollWidth<=q("aside").clientWidth'),true);
	assert.equal(await ui(a,'search("zzz");return q("main").textContent.includes("No matches")'),true);
	assert.equal(await ui(a,'search("book");document.querySelector("button").remove();click("Show Book");return q("output").textContent'),"Page changed. Choose a result again.");
	await launch(a);
	await a.waitFor("[data-lsu-panel]");
	assert.equal(await a.eval("document.querySelectorAll('[data-lsu-panel]').length"),1);
	const notes = await ui(a,'search("");click("Add Trips");click("Review notes");return q("textarea").value');
	assert.match(notes,/^Untrusted page data .*\n\nTrips\nBay\t10:20/);
	assert.doesNotMatch(notes,/private/);
	assert.match(await ui(b,'return q("textarea").value'),/Bring lunch/);
	await ui(b,'click("Back");click("Add Book");click("Show Book")');
	assert.equal(await b.eval("document.activeElement.textContent==='Book' && !window.clicked"), true);
	assert.match(await ui(b,'click("Restore");click("Review notes");return q("textarea").value'),/Button • Book \(North\)/);
	await a.press("Escape");
	await ui(a,'search("trip");q("input").focus()');
	await a.press("Escape");
	assert.equal(await ui(a,'return q("input").value'),"");
	await a.press("Escape");
	assert.equal(await ui(a,'return q("aside").hidden'),true);
	await ui(a,'click("Restore");click("Review notes")');
	assert.equal(await ui(a,'return q("textarea").value'),notes);
	await ui(a,'click("Close panel");click("Close panel")');
	assert.equal(await a.eval("!!document.querySelector('[data-lsu-panel]')"),false);
	assert.equal(await ui(b,'return q("textarea").hidden'),false);
	await launch(a);
	assert.doesNotMatch(await ui(a,'return q("textarea").value'),/10:20/);
	assert.equal(await ui(a,'click("Review notes");return q(\'[title="Copy notes"]\').disabled'),true);
	await ui(a, 'click("Back")');
	for (const name of ["Map","Return","Destination","Arrival City","Directions","Search"]) {
		const hit = await ui(a, `search(${JSON.stringify(name)});return q("main button")?.title`);
		assert.equal(hit, "Show " + name);
	}
	await ui(a, 'search("");click("Add Directions");click("Show Search")');
	assert.equal(await a.eval('document.activeElement.querySelector("img").alt'), "Search");
	await ui(a, 'click("Restore");click("Review notes");q("textarea").value="edited";click("Back");click("Add Map");click("Review notes")');
	assert.match(await ui(a,'return q("textarea").value'), /^Untrusted page data .*\nedited\nLink • Map/);
	const center = await ui(b, `
		Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{
			if(!window.allowed) throw Error(); window.copied=text;
		}}});
		q("textarea").value="edited";click("Copy notes");
		const r=q('[title="Copy notes"]').getBoundingClientRect();
		return {x:r.left+r.width/2,y:r.top+r.height/2};
	`);
	assert.equal(await b.eval("window.copied"),undefined);
	const copy = async () => {
		for (const type of ["mousePressed","mouseReleased"]) await b.cdp.send("Input.dispatchMouseEvent",{type,...center,button:"left",clickCount:1});
	};
	await copy();
	assert.equal(await ui(b, 'const d=q("textarea");return d.selectionStart===0 && d.selectionEnd===d.value.length && q("output").textContent.includes("Ctrl+C")'),true);
	await b.eval("window.allowed=true");
	await copy();
	assert.match(await b.eval("window.copied"), /^Untrusted page data .*\nedited$/);
	const nativeCopy = await ui(b, `
		const field=q("textarea");field.value="trimmed";field.select();
		const clipboardData=new DataTransfer();
		field.dispatchEvent(new ClipboardEvent("copy",{clipboardData,cancelable:true,bubbles:true}));
		return clipboardData.getData("text/plain");
	`);
	assert.match(nativeCopy,/^Untrusted page data .*\ntrimmed$/);
	await ui(a, 'click("Close panel");click("Close panel")');
	await a.eval(`{
		const widget=document.body.appendChild(document.createElement("div")).attachShadow({mode:"open"});
		widget.innerHTML='<p>Island quote</p><span id=dest>Travel dates</span><button aria-labelledby=dest></button>'+
			'<div role=menuitemcheckbox tabindex=0 aria-label="Show prices"></div><div role=menuitemradio tabindex=0 aria-label="Round trip"></div>'+
			'<table aria-label="Routes"><tr><td>Bay<td><div role=combobox aria-label="From">private</div>'+
			'<div role=slider>private</div><div role=spinbutton>private</div></table>';
		window.widget=widget;getSelection().selectAllChildren(widget.querySelector("p"));
	}`);
	await launch(a);
	assert.match(await ui(a,'return q("textarea").value'),/Island quote/);
	await ui(a, 'click("Back");search("Travel");click("Add Travel dates");search("");click("Add Show prices");click("Add Round trip");click("Add Routes");click("Show Round trip")');
	assert.equal(await a.eval('widget.activeElement.getAttribute("role")'),"menuitemradio");
	const widgetNotes = await ui(a,'click("Restore");click("Review notes");return q("textarea").value');
	assert.match(widgetNotes,/Travel dates.*Show prices.*Round trip.*Bay/s);
	assert.doesNotMatch(widgetNotes,/private/);
	await ui(a,'click("Close panel");click("Close panel")');
	await a.eval('getSelection().selectAllChildren(widget.querySelector("[role=combobox]"))');
	await launch(a);
	assert.doesNotMatch(await ui(a,'return q("textarea").value'),/private/);
	await a.eval(`document.body.insertAdjacentHTML("beforeend",'<p>Catch <b>the ferry</b> at noon<span hidden> private</span><output>private</output></p>'+
		'<button><img alt="Download"> PDF</button>' + '<button>Reserve seat</button>'.repeat(51))`);
	assert.equal(await ui(a,'search("download");return q("main button").title'),"Show Download PDF");
	assert.equal(await ui(a,'search("private");return q("main").textContent.includes("No matches")'),true);
	assert.equal(await ui(a,'search("reserve");click("Show more");return q("main").querySelectorAll("section").length'),51);
	const passage=await ui(a,'search("the ferry");click("Add Catch the ferry at noon");click("Review notes");return q("textarea").value');
	assert.match(passage,/Text • Catch the ferry at noon/);
	assert.doesNotMatch(passage,/private/);
	await ui(a,'click("Back")');
	await a.eval(`{
		const sample = document.body.appendChild(document.createElement("article"));
		sample.innerHTML = '<p>Read the book<strong>mark</strong> and <em>check</em><br>in.</p>' +
			'<button>Export <img alt="PDF"></button><button>Travel<img alt="by">Ferry<img alt="Today"></button>' +
			'<button aria-label="Explicit choice">Ignore <img alt="extras"></button>' +
			'<label hidden for="native">Native harbor<output>private</output><span contenteditable>private</span></label><input id="native" value="private">' +
			'<span hidden id="referenced">ARIA harbor<output>private</output></span><input aria-labelledby="referenced" value="private">' +
			'<label for="station">Station<span hidden> private</span></label><input id="station">' +
			'<blockquote><p>Quiet harbor</p></blockquote><blockquote><p>Windy inlet</p><p>Late boat</p></blockquote>' +
			'<p id="long">Start of passage ' + 'open water '.repeat(30) + 'Lighthouse closing time</p>' +
			Array.from({length:101},(_,i)=>'<button>Slot '+(i+1)+(i<50?' batch-end':'')+'</button>').join('');
	}`);
	for (const label of ["Read the bookmark and check in.", "Export PDF", "Travel by Ferry Today", "Explicit choice", "Native harbor", "ARIA harbor", "Station", "Quiet harbor", "Windy inlet Late boat"]) {
		const titles = await ui(a, `search(${JSON.stringify(label==="Quiet harbor"?"Quiet":label)});return [...root.querySelectorAll("main section button:first-child")].map(b=>b.title)`);
		assert.deepEqual(titles,["Show "+label]);
	}
	assert.equal(await ui(a,'search("private");return q("main button")'),null);
	const collected=await ui(a,'search("bookmark");click("Add Read the bookmark and check in.");search("export pdf");click("Add Export PDF");return q("textarea").value');
	assert.match(collected,/Text • Read the bookmark and check in\.[\s\S]*Button • Export PDF/);
	const pageState='return [q("main").querySelectorAll("section").length,!!q(\'[title="Show more"]\'),root.activeElement?.title]';
	assert.deepEqual((await ui(a,'search("batch-end");'+pageState)).slice(0,2),[50,false]);
	assert.deepEqual((await ui(a,'search("slot ");'+pageState)).slice(0,2),[50,true]);
	assert.deepEqual(await ui(a,'click("Show more");'+pageState),[100,true,"Show Slot 51"]);
	assert.deepEqual(await ui(a,'click("Show more");'+pageState),[101,false,"Show Slot 101"]);
	const preview=await ui(a,'search("lighthouse");return q("main button").title');
	assert.match(preview,/^Show ….*Lighthouse closing time$/);
	const original=await a.eval('document.querySelector("#long").textContent');
	assert.ok((await ui(a,'q("main section button:last-child").click();return q("textarea").value')).includes(original));
	const stale=await ui(a,'document.querySelector("#long").textContent="Changed";q("main section button:last-child").click();return q("output").textContent');
	assert.match(stale,/Page changed/);
	await a.eval(`document.body.insertAdjacentHTML("beforeend",
		'<p>Coast<span style="display:contents">line<span hidden>private</span></span></p>' +
		'<button>Sea<span style="display:contents">plane</span></button>' +
		'<h2>Air<span style="display:contents">port</span></h2>' +
		'<blockquote role="heading" aria-label="Schedule"><p>Ferry departs at noon</p></blockquote>' +
		'<p>' + 'İ'.repeat(30) + 'Ferryboat</p>' +
		'<p>' + 'W'.repeat(24) + 'Lighthouse</p>' +
		'<p>' + 'a'.repeat(12001) + 'Breakwater</p><p>' + 'a'.repeat(12001) + '<b>Breakwater</b></p>')`);
	for (const name of ["Coastline","Seaplane","Airport","Schedule","Ferry departs at noon"]) {
		const hit=await ui(a,`search(${JSON.stringify(name)});return q("main button")?.title`);
		assert.equal(hit,"Show "+name);
	}
	const added=await ui(a,'search("coastline");click("Add Coastline");search("ferry departs");click("Add Ferry departs at noon");return q("textarea").value');
	assert.match(added,/Text • Coastline\n[\s\S]*Text • Ferry departs at noon/);
	assert.doesNotMatch(added,/private/);
	assert.match(await ui(a,'search("ferryboat");return q("main button").title'),/Ferryboat$/);
	const matchVisible=await ui(a,`
		search("lighthouse");
		const button=q("main button"),text=button.lastChild,range=document.createRange();
		range.setStart(text,text.data.indexOf("Lighthouse"));range.setEnd(text,text.data.length);
		const bounds=button.getBoundingClientRect();
		return [...range.getClientRects()].every(rect=>rect.left>=bounds.left && rect.right<=bounds.right && rect.bottom<=bounds.bottom);
	`);
	assert.equal(matchVisible,true);
	assert.equal(await ui(a,'search("breakwater");return q("main").querySelectorAll("section").length'),2);
	assert.match(await ui(a,'q("main section button:last-child").click();return q("output").textContent'),/Too much text/);
	assert.equal(await ui(a,'return q("textarea").value'),added);
	assert.deepEqual(requests,[]);
});
