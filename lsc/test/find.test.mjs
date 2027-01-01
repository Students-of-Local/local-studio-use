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
const run = args => promisify(execFile)(process.execPath, [cli, ...args], { timeout: 30000 })
	.catch(error => { if (error.stdout) error.message += error.stdout; throw error; });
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
	const open = async fixture => {
		const text = await ok("browse_open", {url:origin+"/"+fixture.id});
		return (text.startsWith("<page-data ") ? parse(text) : JSON.parse(text)).tab;
	};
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
	pages.set("/controls", `<!doctype html>
		<section><h2>Workshop</h2><div class=host></div></section>
		<section><h2 hidden>Secret</h2><h2>Work</h2><div class=host></div></section>
		<script>for(const el of document.querySelectorAll('.host'))
			el.attachShadow({mode:'open'}).innerHTML='<div role=toolbar><button>Delete</button></div>'</script>
		<div style="height:120px;clip-path:inset(0 0 50% 0)"><div style="height:80px"></div><button>Real</button></div>
		<section><h2>//example.org/private-path Route</h2><button id=raw>Contact2 //example.org/private-path</button></section>
		<span id=caption aria-hidden=true>Share article</span><button aria-labelledby=caption></button>
		<button style="width:100px;clip-path:inset(0 60% 0 0)" onmouseenter="document.getElementById('fee').hidden=false">Cost</button>
		<button hidden id=fee>Fees</button>
		<span id=terms hidden>Accept terms<textarea>private-fixture</textarea></span>
		<input type=checkbox aria-labelledby=terms>
		<section><h2>Call tel:+15551234567</h2><button>Contact mailto:private@example.org</button></section>
		<input type=submit value="Save changes"><input type=button value="Save changes"><button><img alt="Save changes"></button>
		<select multiple aria-label=Regions></select><select size=5 aria-label=Regions></select>
		<select aria-label=Regions></select><div role=listbox aria-label=Regions>Areas</div>
		<button style="clip-path:inset(100%)">Real</button>
		<div style="height:0;overflow:hidden"><button>Real</button></div>
		<div style="height:10px;overflow:hidden"><div role="futurewidget button">Partial fruit</div></div>
		<button style="clip-path:inset(0 100% 0 0)">Real</button>
		<div style="clip-path:inset(50% 0)"><button>Real</button></div>
		<button style="clip-path:inset(0 15% 0 0)">Status:Ready</button>
		<input list=cities aria-label=City><input type=search list=cities aria-label=City><datalist id=cities></datalist>
		<input aria-label=City><input type=search aria-label=City><button>${"a".repeat(161)} Publish</button>
		<a href="/old" id=old onmousemove="window.moved=true">Products</a>
		<button onmouseenter="document.getElementById('menu').hidden=false">Options</button>
		<div hidden id=menu><div role=menuitemcheckbox>Archived</div><div role=menuitemradio>Newest</div>
			<div role=treeitem>Root</div><div role=spinbutton aria-label=Seats>12</div></div>
		<div style="height:3000px"></div><button>Real</button>`);
	const controls = await open({id:"controls"});
	assert.equal((await find(controls,"Delete Work",{limit:1})).matches[0].context,"Work");
	assert.equal((await find(controls,"private 15551234567")).total,0);
	assert.equal((await find(controls,"Accept terms")).matches[0].name,"Accept terms");
	const raw = (await find(controls,"Contact2")).matches[0];
	assert.deepEqual([raw.name,raw.context],["Contact2","Route"]);
	await ok("browse_eval",{tab:controls,expression:"raw.textContent='Contact2 //example.org/other'"});
	assert.equal((await call("browse_hover",{tab:controls,ref:raw.ref})).isError,true);
	assert.equal((await find(controls,"Share article")).matches[0].name,"Share article");
	await ok("browse_hover",{tab:controls,ref:(await find(controls,"Cost")).matches[0].ref});
	assert.equal((await find(controls,"Fees")).total,1);
	assert.equal((await find(controls,"Contact")).matches[0].name,"Contact");
	assert.equal((await find(controls,"Save changes",{role:"button"})).total,3);
	assert.equal((await find(controls,"Regions",{role:"listbox"})).total,3);
	assert.equal((await find(controls,"Regions",{role:"combobox"})).total,1);
	assert.equal((await find(controls,"Real")).total,1);
	assert.equal((await find(controls,"Partial fruit",{role:"button"})).total,1);
	assert.match((await find(controls,"Publish")).matches[0].name,/Publish$/);
	assert.equal((await find(controls,"Ready")).matches[0].name,"Status:Ready");
	for(const [role,count] of [["combobox",2],["textbox",1],["searchbox",1]]) {
		assert.equal((await find(controls,"City",{role})).total,count);
	}
	const old = (await find(controls,"Products")).matches[0];
	await ok("browse_eval",{tab:controls,expression:"old.removeAttribute('href');old.textContent='Unavailable';window.moved=false"});
	assert.equal((await call("browse_hover",{tab:controls,ref:old.ref})).isError,true);
	assert.equal(parse(await ok("browse_eval",{tab:controls,expression:"window.moved"})),false);
	const options = (await find(controls,"Options")).matches[0];
	await ok("browse_hover",{tab:controls,ref:options.ref});
	for (const [role, query] of [["menuitemcheckbox","Archived"],["menuitemradio","Newest"],["treeitem","Root"],["spinbutton","Seats"]]) {
		assert.equal((await find(controls,query,{role})).total,1,role);
	}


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
		await page.eval("window.link=document.createElement('a');link.href='/old';link.textContent='Old link';link.onmousemove=()=>window.moved=true;document.body.prepend(link)")
		const ref=(await page.snapshot()).refs[0].ref
		await page.eval("link.href='/new';link.textContent='New link'")
		const reject=ref=>page.hover(ref).then(()=>false,()=>true)
		if(!await reject(ref)) throw Error("hovered repurposed snapshot link")
		const current=(await page.find("New link")).matches[0].ref
		await page.eval("link.href='/other';link.textContent='Other link'")
		const fresh=(await page.find("Other link")).matches[0].ref
		if(current===fresh || !await reject(current) || await page.eval('!!window.moved')) throw Error("reused old link")
		await page.hover(fresh)
		await page.eval("link.remove()")
		const old = await page.snapshot()
		const hits = await page.find("File 699", {role:"button", limit:1})
		await page.hover(hits.matches[0].ref)
		const unchanged = (await page.snapshot()).diff
		await page.eval(\`document.body.innerHTML = '<section><h2>Team <span contenteditable>secret-note</span> https://example.org/secret-url</h2>' +
			'<label>Login<input value=secret-login></label><textarea>secret-body</textarea><select><option>secret-amount</option></select>' +
			'<div contenteditable id=edit>secret-editor</div><button aria-labelledby=edit>Send</button>' +
			'<button disabled>secret-off</button><button style="opacity:0">secret-hidden</button></section>'\`)
		await page.eval("window.lookups=0;const section=document.querySelector('section');section.insertAdjacentHTML('beforeend','<button>Extra</button>'.repeat(700));const select=section.querySelectorAll.bind(section);section.querySelectorAll=(...args)=>{lookups++;return select(...args)}")
		const hidden = await page.find("secret")
		if (await page.eval('lookups') > 3) throw Error("rescanned the same section for every control")
		const send = (await page.find("Send")).matches[0]
		await page.eval("document.designMode='on'")
		if((await page.find("Team")).total) throw Error("matched design mode contents")
		await page.eval("document.designMode='off'")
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
