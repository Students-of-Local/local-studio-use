import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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

for (const connector of [true, false]) test("lsc mcp native access and tool surface, connector=" + connector, async () => {
	const child = spawn(process.execPath, [cliBin, "mcp", ...(connector ? ["--connector"] : [])], {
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
		assert.equal(init.result.serverInfo.name, connector ? "local-studio-connector" : "local-studio-computer");

		send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		const listed = await nextMsg(2);
		const names = listed.result.tools.map((t) => t.name);
		assert.ok(names.includes("computer_status"), "includes computer_status");
		assert.ok(names.includes("computer_stop"), "includes computer_stop");
		assert.ok(names.includes("computer_windows"), "includes computer_windows");
		assert.ok(names.includes("computer_wait_for"), "includes computer_wait_for");
		if (connector) {
			assert.equal(names.some(n => n.startsWith("browse_") || n === "computer_close"), false);
			send({jsonrpc:"2.0", id:4, method:"tools/call", params:{name:"computer_windows",arguments:{}}});
			assert.equal(JSON.parse((await nextMsg(4)).result.content[0].text).data.access, "default");
			return;
		}
		assert.ok(names.includes("browse_open"), "includes browse_open");
		assert.ok(names.includes("browse_snapshot"), "includes browse_snapshot");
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

test("lsc repl drives zero-extension background browser against local HTTP fixture", async (t) => {
	// Check whether any local Chromium binary is available on this runner.
	const doc = await runCli(["doctor", "--json"], { LOCAL_STUDIO_COMPUTER_BIN: fakeHands }).catch((e) => e);
	const report = JSON.parse(doc.stdout || "{}");
	if (!report.browsers?.length) {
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
<head><title>LSC Fixture</title></head>
<body>
  <main>
    <input type="password" value="secret-fixture-text" />\n    <h1>Local Studio Computer</h1>
    <label for="q">Query</label>
    <input id="q" type="text" placeholder="Type here" />
    <button id="go" onclick="document.getElementById('out').textContent = 'Result: ' + document.getElementById('q').value">Run</button>
    <p id="out">Idle</p><p>First</p><p>Second</p><div hidden>Internal</div>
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
			const pages = await openTabs(Array(3).fill(` + JSON.stringify(url) + `));
			const page = pages[0];
			const tabs = await listTabs();
			const unknown = await connectTab("unknown").then(() => true, () => false);
			const foreign = await closeTab("unknown");
			const form = await page.form();
			const s1 = await page.snapshot();
			await page.fill("Query", "Skydive");
			await page.click("Run");
			const text = await page.read();
			if (text.includes("Internal") || !/First\\s+Second/.test(text)) throw Error("Hidden or merged text");
			if (await page.read({selector:"#absent"}).then(()=>true,()=>false)) throw Error("Selector ignored");
			await withTab("about:blank",async () => {
				if ((await listTabs()).length !== 3 || (await connectTab()).targetId !== tabs.at(-1).id)
					throw Error("Temporary tab changed the default");
			});
			const shot = await page.screenshot({ annotate: true });
			const ref = s1.refs.find(r=>r.name==="Run").ref;
			await page.eval("document.querySelector('#go').replaceWith(document.querySelector('#go').cloneNode(true))");
			const stale = await page.click(ref).then(()=>true,()=>false);
			const blank = await page.click("").then(()=>true,()=>false);
			const ambiguous = await page.fill("input","bad").then(()=>true,()=>false);
			if(stale||blank||ambiguous) throw new Error("Ambiguous or stale action was accepted");
			const batch = await readUrls([${JSON.stringify(url)}]);
			return {
				tabs: tabs.length, unknown, foreign, leaked: JSON.stringify([form,s1]).includes("secret-fixture-text"),
				title: s1.title,
				refs: s1.refs.length,
				hasResult: text.includes("Result: Skydive"),
				pngBytes: shot.base64.length,
				marks: shot.marks,
				batchCount: batch.length,
			};
			`,
		],{TMPDIR:scratch,TMP:scratch,TEMP:scratch,LSC_CDP_URL:url});
		assert.equal(probes,0);
		assert.deepEqual(readdirSync(scratch).filter(name=>name.startsWith("lsc-browser-")),[]);
		const parsed = JSON.parse(stdout);
		assert.equal(parsed.ok, true, JSON.stringify(parsed));
		assert.equal(parsed.result.tabs,3);
		assert.equal(parsed.result.unknown,false);
		assert.equal(parsed.result.foreign,false);
		assert.equal(parsed.result.leaked,false);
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


test("REPL timeout stops pending sleeps and tight scripts",async()=>{
	for(const code of ["await sleep(15000)", "while(true){}", "await sleep(1); while(true){}", "await Promise.resolve(); while(true){}", "setTimeout(()=>{while(true){}}, 1); await sleep(5000)"]) {
		await assert.rejects(runCli(["repl","--json","--timeout","100","-e",code]), e=> e.code === 1 && /timed out/.test(e.stdout));
	}
});

test("setup preserves existing entries and refusals",async(t)=>{
	const home=mkdtempSync(join(tmpdir(),"lsc-home-"));
	t.after(()=>rmSync(home,{recursive:true,force:true}));
	for(const dir of [".codex",".cursor"]) mkdirSync(join(home,dir));
	const toml=join(home,".codex","config.toml");
	const json=join(home,".cursor","mcp.json");
	writeFileSync(toml,"[mcp_servers.local-studio-computer]\\nenabled = false\\n");
	writeFileSync(json,JSON.stringify({mcpServers:{"local-studio-computer":{disabled:true}}}));
	const before=[toml,json].map(file=>readFileSync(file,"utf8"));
	await runCli(["setup","--json"],{HOME:home,USERPROFILE:home});
	assert.deepEqual([toml,json].map(file=>readFileSync(file,"utf8")),before);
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
	assert.deepEqual(readdirSync(dir).filter(n=>n.startsWith("lsc-browser-")),[]);
});
