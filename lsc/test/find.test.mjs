import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import shadow from "../../cli/test/dom-bench/pages/04-nested-shadow.mjs";
import menu from "../../cli/test/dom-bench/pages/25-hover-menu.mjs";
import contacts from "../../cli/test/dom-bench/pages/30-duplicate-labels.mjs";
import cart from "../../cli/test/dom-bench/pages/31-aria-hidden-decoy.mjs";
import files from "../../cli/test/dom-bench/pages/51-name-past-read-cap.mjs";

const cli = join(process.env.LSC_CLI_OUT_DIR || join(import.meta.dirname, "../dist"), "index.js");
const run = args => promisify(execFile)(process.execPath, [cli, ...args], { timeout: 30000 });
const parse = text => {
	assert.match(text, /^<page-data nonce="[a-f0-9]+">\n.*\n<\/page-data>$/s);
	return JSON.parse(text.split("\n")[1]);
};

test("find and hover solve legacy browser tasks in private tabs with no extension", async t => {
	const doctor = await run(["doctor","--json"]).catch(e => e);
	if (!JSON.parse(doctor.stdout).browsers.length) return t.skip("No Chromium binary");
	const pages = new Map([shadow, menu, contacts, cart, files].map(page => ["/"+page.id, page.html]));
	const server = createServer((req,res) => {
		res.setHeader("Content-Type", "text/html");
		res.end(pages.get(req.url) ?? "");
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const origin = "http://127.0.0.1:" + server.address().port;
	const client = new Client({name:"find-test", version:"1"});
	await client.connect(new StdioClientTransport({command:process.execPath, args:[cli,"mcp","--tools","browse"], env:{...process.env}}));
	t.after(() => client.close());
	const call = (name,args) => client.callTool({name,arguments:args});
	const ok = async (name,args) => {
		const reply = await call(name,args);
		assert.ok(!reply.isError, reply.content[0].text);
		return reply.content[0].text;
	};
	const open = async fixture => JSON.parse(await ok("browse_open", {url:origin+"/"+fixture.id})).tab;
	const find = async (tab,query,opts={}) => parse(await ok("browse_find",{tab,query,...opts}));
	const check = async (fixture,tab) => assert.equal(await fixture.check({
		eval: async expression => parse(await ok("browse_eval",{tab,expression})),
	}), true, fixture.task);
	const book = await open(contacts), store = await open(cart);
	const matches = await find(book, "Delete Work", {role:"button"});
	assert.deepEqual(matches.matches.map(m => m.context), ["Work","Personal"]);
	assert.equal(matches.total,2);
	assert.equal(matches.truncated,false);
	await ok("browse_click",{tab:book,target:matches.matches[0].ref});
	await check(contacts,book);
	const real = await find(store,"Place order button");
	assert.equal(real.total,1);
	await ok("browse_click",{tab:store,target:real.matches[0].ref});
	await check(cart,store);

	const long = await open(files);
	const limited = await find(long, "File 699", {limit:1});
	assert.equal(limited.total,700);
	assert.equal(limited.truncated,true);
	assert.deepEqual(limited.matches.map(m=>m.name),["File 699"]);
	assert.equal((await find(long,"Remove")).total,2);
	await ok("browse_hover",{tab:long,ref:limited.matches[0].ref});
	assert.equal((await call("browse_click",{tab:long,target:"Remove"})).isError,true);
	await check(files,long);
	for (const args of [{query:"File"},{tab:"missing",query:"File"},{tab:long,query:" "},
		{tab:long,query:"x".repeat(201)},{tab:long,query:"File",limit:51},{tab:long,query:"File",role:"[button]"}]) {
		assert.equal((await call("browse_find",args)).isError,true);
	}
	const web = await open(menu);
	assert.equal((await find(web,"Pricing link")).total,0);
	assert.equal((await find(web,"Pricing")).total,0);
	const products = (await find(web,"Products menu link",{role:"link"})).matches[0];
	assert.equal(products.name,"Products");
	assert.equal((await call("browse_hover",{ref:products.ref})).isError,true);
	assert.equal((await call("browse_hover",{tab:web,ref:"Products"})).isError,true);
	await ok("browse_hover",{tab:web,ref:products.ref});
	const pricing = (await find(web,"Pricing")).matches[0];
	assert.equal(pricing.name,"Pricing");
	await ok("browse_click",{tab:web,target:pricing.ref});
	await check(menu,web);

	const nested = await open(shadow);
	const input = (await find(nested,"Search articles")).matches[0];
	await ok("browse_fill",{tab:nested,target:input.ref,value:"refund policy"});
	const search = (await find(nested,"Search now")).matches[0];
	await ok("browse_hover",{tab:nested,ref:search.ref});
	await ok("browse_click",{tab:nested,target:search.ref});
	await check(shadow,nested);

	pages.set("/quirks", `<button onmousemove="window.moved=event.isTrusted">Next</button>
		<script>window.changes=0; document.onvisibilitychange=()=>changes++</script>`);
	const quirks = await open({id:"quirks"});
	const next = (await find(quirks,"Next")).matches[0];
	const started = performance.now();
	await ok("browse_hover",{tab:quirks,ref:next.ref});
	assert.ok(performance.now() - started < 4000, "hover waited for Chromium's five-second hidden-tab timeout");
	assert.deepEqual(parse(await ok("browse_eval",{tab:quirks,expression:"[window.moved,window.changes]"})),[true,0]);

	const script = `return await withTab("${origin}/${files.id}", async page => {
		const old = await page.snapshot()
		const hits = await page.find("File 699", {role:"button", limit:1})
		await page.hover(hits.matches[0].ref)
		const unchanged = (await page.snapshot()).diff
		await page.eval(\`document.body.innerHTML = '<section><h2>Team <span contenteditable>secret-note</span> https://example.org/secret-url</h2>' +
			'<label>Login<input value=secret-login></label><textarea>secret-body</textarea><select><option>secret-amount</option></select>' +
			'<div contenteditable id=edit>secret-editor</div><button aria-labelledby=edit>Send</button>' +
			'<button disabled>secret-off</button><button style="opacity:0">secret-hidden</button></section>'\`)
		const hidden = await page.find("secret")
		const send = (await page.find("Send")).matches[0]
		await page.eval("window.clicks=0; onclick=()=>clicks++; document.body.insertAdjacentHTML('beforeend','<div id=cover style=position:fixed;inset:0></div>')")
		const attempt = () => page.hover(send.ref).then(() => "ok", e => e.message)
		const covered = await attempt()
		await page.eval("cover.remove(); document.querySelector('button').onmouseenter=e=>e.target.remove()")
		const moved = await attempt(), stale = await attempt()
		return {length:old.refs.length, unchanged, hidden, send, covered, moved, stale, clicks:await page.eval('clicks')}
	})`;
	const output = JSON.parse((await run(["repl","--json","--timeout","20000","-e",script])).stdout).result;
	assert.equal(output.length,200);
	assert.equal(output.unchanged,"(no changes)");
	assert.equal(output.hidden.total,0);
	assert.equal(output.send.name,"Send");
	assert.equal(output.send.context,"Team");
	assert.match(output.covered,/covered/);
	assert.match(output.moved,/unconfirmed/);
	assert.match(output.stale,/Stale/);
	assert.equal(output.clicks,0);
});
