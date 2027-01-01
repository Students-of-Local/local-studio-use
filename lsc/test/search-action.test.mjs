import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const cli = join(process.env.LSC_CLI_OUT_DIR || join(import.meta.dirname, "../dist"), "index.js");

test("Search activates the unique button inside an HTML search region exactly once", async t => {
	const doctor = await promisify(execFile)(process.execPath, [cli, "doctor", "--json"]).catch(e => e);
	if (!JSON.parse(doctor.stdout).browsers.length) return t.skip("No Chromium binary");
	const server = createServer((req, res) => {
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.end(`<main></main><aside></aside><p id="status">Idle</p>
			<script>
			const clicks = [], submits = [];
			let scrolls = 0, regionActions = 0;
			const scroll = Element.prototype.scrollIntoView;
			Element.prototype.scrollIntoView = function(...args) { scrolls++; return scroll.apply(this,args); };
			document.addEventListener("click", e => clicks.push(e.composedPath()[0].id || e.target.tagName), true);
			document.addEventListener("submit", e => {
				e.preventDefault();
				submits.push(e.submitter.id);
				document.querySelector("#status").textContent = "Results for " + e.target.elements.city.value;
			});
			const shadow = document.querySelector("aside").attachShadow({mode:"open"});
			</script>`);
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const url = "http://127.0.0.1:" + server.address().port + "/";
	const client = new Client({name:"search-action-test", version:"1"});
	await client.connect(new StdioClientTransport({command:process.execPath, args:[cli, "mcp", "--tools", "browse"], env:{...process.env}}));
	t.after(() => client.close());
	const call = (name, args) => client.callTool({name, arguments:args});
	const ok = async (name, args) => {
		const reply = await call(name, args);
		assert.ok(!reply.isError, reply.content[0].text);
		const text = reply.content[0].text;
		return text.startsWith("<page-data") ? text.split("\n").slice(1, -1).join("\n") : text;
	};
	const {tab} = JSON.parse(await ok("browse_open", {url}));
	const evaluate = async expression => JSON.parse(await ok("browse_eval", {tab, expression}));
	const setup = (body, other = "") => evaluate(`(() => {
		document.querySelector("main").innerHTML = ${JSON.stringify(body)};
		shadow.innerHTML = ${JSON.stringify(other)};
		clicks.length = submits.length = scrolls = regionActions = 0;
		return document.querySelector("#status").textContent = "Idle";
	})()`);
	const state = () => evaluate('({clicks,submits,status:document.querySelector("#status").textContent,url:location.href})');
	const button = '<button id="go">Search</button>';
	const form = '<form><label>City<input name="city"></label>' + button + "</form>";
	const region = "<search>" + form + "</search>";
	const click = target => ok("browse_click", {tab,target});
	const submitted = {clicks:["go"],submits:["go"],status:"Results for Detroit",url};
	for (const [html, target] of [["<section>" + form + "</section>", "Search"], [region, "#go"], [region, "Search"]]) {
		await setup(html);
		await ok("browse_fill", {tab,target:"City",value:"Detroit"});
		await click(target);
		assert.deepEqual(await state(), submitted, target);
		if (html === region && target === "Search") assert.equal(await evaluate("scrolls"), 1);
	}
	await setup(region);
	const batch = JSON.parse(await ok("browse_run", {tab,url,steps:["fill","City","Detroit","click","search","read","#status"]}));
	assert.deepEqual(batch, {ok:true,done:3,reads:["Results for Detroit"]});
	assert.deepEqual(await state(), submitted);

	const refused = async (target = "Search") => {
		const reply = await call("browse_click", {tab,target});
		assert.ok(reply.isError, reply.content[0].text);
		assert.equal(await evaluate("scrolls"), 0);
		assert.deepEqual(await state(), {clicks:[],submits:[],status:"Idle",url});
	};
	for (const [html, other] of [
		['<search style="visibility:hidden"><button style="visibility:visible">Search</button></search>'],
		['<search>' + button + '<button style="visibility:hidden">Search</button></search>'],
		["<search></search>"], ["<search></search>" + button], [region + "<search></search>"],
		["<search>" + button + button + "</search>"], [region, "<button hidden>Search</button>"],
		[region, "<button disabled>Search</button>"], ['<search role="button">' + button + "</search>"],
		['<search tabindex="0">' + button + "</search>"], ['<search aria-hidden="true">' + button + "</search>"],
		['<search onclick="return false">' + button + "</search>"], ["<search inert>" + button + "</search>"],
		['<search aria-disabled="true">' + button + "</search>"], ["<search hidden>" + button + "</search>"],
		['<search><label for="other">Search</label></search><button id="other">Go</button>'],
		['<label for="other">Search</label><search><button id="other">Go</button></search>'],
		['<search><label hidden for="other">Search</label><button id="other">Go</button></search>'],
		['<search><label for="other">Filter <span role="button">Search</span></label></search><input id="other" type="checkbox">'],
		...['<button disabled>Search</button>', '<button aria-disabled="true">Search</button>',
			'<button style="opacity:0">Search</button>', '<input aria-label="Search">', '<button type="reset">Search</button>',
			'<a href="#results"><span role="button">Search</span></a>', '<button hidden>Search</button>',
			'<a role="button" href="#results">Search</a>', '<input type="reset" value="Search">']
			.map(control => ["<search>" + control + "</search>"]),
	]) {
		await setup(html, other);
		await refused();
	}
	for (const attrs of ['contenteditable="false"', 'role="group"', 'role="presentation"']) {
		await setup("<search " + attrs + ">" + button + "</search>");
		await click("Search");
		assert.deepEqual((await state()).clicks, ["go"]);
	}
	await setup('<search><button><span hidden>Search</span></button></search>');
	await refused();
	await setup('<search>' + button + '</search><dialog>Wait</dialog>');
	await evaluate('document.querySelector("dialog").showModal();true');
	await refused();
	await evaluate('document.querySelector("dialog").close();true');
	for (const html of ['<search role="form" aria-label="Site tools">' + button + '</search>',
		'<search><a role="button" tabindex="0" id="go" onclick="regionActions++">Search</a></search>']) {
		await setup(html);
		await click("Search");
		assert.deepEqual((await state()).clicks, ["go"]);
	}
	await setup('<div id="slotHost"><search>' + button + '</search></div>');
	await evaluate(`document.querySelector("#slotHost").attachShadow({mode:"open"}).innerHTML = '<div inert><slot></slot></div>'`);
	await refused();
	await setup(region);
	await evaluate('document.querySelector("search").addEventListener("click", () => regionActions++);true');
	await refused();
	assert.equal((await call("browse_run", {tab,url,steps:["click","Search"]})).isError, true);
	assert.deepEqual(await evaluate("[clicks,submits,regionActions,scrolls]"), [[],[],0,0]);
	await setup("", '<search role="search">' + button + "</search>");
	await click("SEARCH");
	assert.deepEqual((await state()).clicks, ["go"]);
	for (const control of ['<input id="go" type="submit" value="Search">', '<input id="go" type="button" value="Search">',
		'<label for="go">Search</label><button id="go">Go</button>',
		'<span id="go" role="button" aria-label="Search">Go</span>']) {
		await setup("<search>" + control + "</search>");
		await click("Search");
		assert.deepEqual((await state()).clicks, ["go"]);
	}
	await setup('<search role="button" tabindex="0">' + button + "</search>");
	await click("search > #go");
	assert.deepEqual((await state()).clicks, ["go"]);
	await setup(region);
	const snapshot = await ok("browse_snapshot", {tab});
	const ref = snapshot.match(/\[(@e\d+)\] button "Search"/)?.[1];
	assert.ok(ref, snapshot);
	await click(ref);
	assert.deepEqual((await state()).clicks, ["go"]);
	await setup(region);
	await refused(ref);
});

test("a region listener installed immediately before activation refuses direct and batch Search", async t => {
	const { outputFiles } = buildSync({ entryPoints: [join(import.meta.dirname, "../src/browser.ts")],
		bundle: true, platform: "node", format: "cjs", packages: "external", write: false });
	const module = { exports: {} };
	new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
	const { ZeroExtBrowser, findChromiumBinaries } = module.exports;
	if (!findChromiumBinaries().length) return t.skip("No Chromium binary");
	const browser = new ZeroExtBrowser();
	t.after(() => browser.shutdown());
	const server = createServer((_, response) => {
		response.setHeader("Content-Type", "text/html");
		response.end('<search><button>Search</button></search><script>window.actions=0; document.addEventListener("click",()=>actions++,true)</script>');
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const url = new URL("http://127.0.0.1:" + server.address().port);
	const page = await browser.openTab(url.href);
	const send = page.cdp.send.bind(page.cdp);
	for (const batch of [false,true]) {
		await page.goto(url.href);
		let inserted = false;
		page.cdp.send = async (method, params, ...args) => {
			if (method === "Runtime.callFunctionOn" && !inserted) {
				inserted = true;
				await send("Runtime.evaluate", {expression:'document.querySelector("search").addEventListener("click",()=>actions++)'});
			}
			return send(method, params, ...args);
		};
		const click = doc => doc.click("Search");
		await assert.rejects(batch ? page.inDocument(url, false, new AbortController().signal, () => {}, click) : click(page), /[Ss]earch/);
		assert.equal(inserted, true);
		assert.equal(await page.eval("actions"), 0);
		page.cdp.send = send;
	}
});
