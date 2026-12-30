import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildSync } from "esbuild";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const cli = join(process.env.LSC_CLI_OUT_DIR || join(import.meta.dirname, "../dist"), "index.js");
const run = args => promisify(execFile)(process.execPath, [cli, ...args], {timeout:30000});
const code = buildSync({entryPoints:[join(import.meta.dirname,"../src/search.ts")],bundle:true,format:"esm",write:false});
const {searchPages} = await import("data:text/javascript;base64," + Buffer.from(code.outputFiles[0].contents).toString("base64"));

test("one concurrent read per selected tab, no substitute on lost or timed out reads", async () => {
	const calls = [];
	let release;
	const barrier = new Promise(resolve => { release = resolve; });
	const connect = async targetId => {
		if (targetId === "missing") throw new Error("missing");
		return {targetId, eval: async () => {
			calls.push(targetId);
			if (calls.length === 2) release();
			await barrier;
			if (targetId === "closed") throw new Error("target closed");
			if (targetId === "stalled") return new Promise(()=>{});
			return {total:1, hits:[{text:"first train", heading:"Times", phrase:true, clipped:false}]};
		}};
	};
	await assert.rejects(searchPages(["one","missing"],connect,"first train"));
	assert.deepEqual(calls,[]);
	const pair = await searchPages(["one","two"],connect,"first train");
	assert.deepEqual(pair.matches.map(hit=>hit.tab),["one","two"]);
	assert.deepEqual(calls.splice(0),["one","two"]);
	const ids = Array.from({length:8},(_,i)=>String(i));
	await assert.rejects(searchPages([...ids,"9"],connect,"first train"));
	assert.deepEqual(calls,[]);
	assert.equal((await searchPages(ids,connect,"first train")).matches.length,5);
	assert.deepEqual(calls.splice(0),ids);
	const result = await searchPages(["one","closed"],connect,"first train");
	assert.deepEqual(calls,["closed","one"]);
	assert.deepEqual(result.failed,["closed"]);
	assert.equal(result.matches[0].tab,"one");
	assert.ok(result.partial);
	const start = Date.now();
	const empty = await searchPages(["stalled","closed"],connect,"first train");
	assert.deepEqual(empty.failed,["closed","stalled"]);
	assert.equal(empty.partial,true);
	assert.equal(empty.matches.length,0);
	assert.ok(Date.now()-start >= 2900 && Date.now()-start < 4500);
	assert.deepEqual(calls,["closed","one","closed","stalled"]);
});

test("search a site, wait for the app and rank the requested tabs without sending full pages", async t => {
	const doctor = await run(["doctor","--json"]).catch(e=>e);
	if (!JSON.parse(doctor.stdout).browsers.length) return t.skip("No Chromium binary");
	const pages = {
		"/": `<form><label>Search routes<input></label><button>Go</button></form>
			<h1 id=heading>Departures</h1><main></main><aside id=host></aside><p>Same rank</p>
			<input value="private-input"><textarea>private-notes</textarea><div role="textbox">private-aria</div>
			<div hidden>private-hidden</div><div contenteditable><i>private-edit</i></div>
			<div style="opacity:0">private-faded</div><script>
			host.attachShadow({mode:'open'}).innerHTML='<p>Night express</p>';
			let sent=0;
			document.forms[0].onsubmit=e=>{
				e.preventDefault();
				if (++sent!==1 || document.querySelector('input').value!=='north') return;
				setTimeout(()=>document.querySelector('main').innerHTML='<p>Results ready</p><p>' +
					'start '.repeat(8000)+'First <b>train</b> at 08:15</p><p>First '+ 'filler '.repeat(100)+'train</p>',35);
			};</script>`,
		"/second": "<p>Same rank</p><p>Train arriving first</p><p>Only here</p>".repeat(2),
		"/geometry": `<form><input name=matches><input name=childNodes><input name=nodeType><input name=shadowRoot>
			<input name=isContentEditable><h2 style="display:inline">Route</h2><p>Clobber check</p></form>
			<canvas><h2>private-canvas</h2></canvas><div style="height:0;overflow:hidden">private-zero</div>
			<div style="height:1px;overflow:hidden"><div style="margin-top:20px">private-clipped</div></div>
			<div style="width:13ch;overflow:hidden;white-space:nowrap;font:16px monospace">public text     spacer private-tail</div>
			<div style="height:0;overflow:hidden;border-bottom:40px solid white;line-height:16px">private-border</div>
			<p style="height:48px;white-space:pre;line-height:24px;overflow:hidden">Bright morning\nVisible noon\nprivate-night</p>
			<p style="color:transparent">private-color <b style="color:red">Red ink</b></p>
			<p style="-webkit-text-fill-color:transparent">private-fill <b style="-webkit-text-fill-color:blue">Blue ink</b></p>
			<div style="visibility:hidden">private-visibility <span style="visibility:visible">Visible child</span></div>
			<p>Masked neighbor <span style="-webkit-text-security:disc">private-code <b>private-inherited</b></span></p>
			<section style="filter:opacity(0)"><p>private-filter</p></section>
			<div style="filter:blur(1px) opacity(0%) brightness(1)">private-chain</div>
			<p style="filter:opacity(0.5)">Visible filter</p>
			<h2>${"H".repeat(99)}🌞</h2><p>${"a".repeat(100)}🌞${"b".repeat(79)}snippet${"c".repeat(272)}🌞${"d".repeat(500)}</p>
			<div style="clip-path:inset(50%)">private-inset</div><details><summary>More</summary><h3>private-title</h3><p>private-notes</p></details>
			<span role=heading>Timetable</span><div>Boundary <div style="height:20px"></div>words</div>
			${["block","flex","grid"].map(d=>'<p>First <span style="display:inline-'+d+'">train</span> at noon</p>').join("")}
			<p>${"İ".repeat(100)} express route ${"x".repeat(500)}</p><div style="height:2000px"></div><p>Offscreen</p>
			${('<p>limitcheck ' + '&quot;'.repeat(360) + '</p>').repeat(13)}`,
		"/clipped": `<p style="overflow:hidden;white-space:nowrap;width:16ch;font:16px monospace">Early arrival ${"z".repeat(100000)} private-end</p>
			<script>
			window.measures=0;
			const rect = Range.prototype.getBoundingClientRect;
			Range.prototype.getBoundingClientRect = function() { measures++; return rect.call(this) };
			</script>`,
		"/other": "<p>First train should never be read</p>",
	};
	const server = createServer((req,res) => {
		res.setHeader("Content-Type","text/html; charset=utf-8");
		res.end(pages[req.url]);
	});
	await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
	t.after(()=>server.close());
	const origin = "http://127.0.0.1:"+server.address().port;
	const client = new Client({name:"search-test",version:"1"});
	await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,"mcp","--tools","browse"],env:{...process.env}}));
	t.after(()=>client.close());
	const call = (name,args) => client.callTool({name,arguments:args});
	const ok = async (name,args) => {
		const res = await call(name,args);
		assert.ok(!res.isError,res.content[0].text);
		return res.content[0].text;
	};
	const parse = text => {
		assert.match(text,/^<page-data nonce="[a-f0-9]+">\n.*\n<\/page-data>$/s);
		return JSON.parse(text.split("\n")[1]);
	};
	const schema = (await client.listTools()).tools.find(tool=>tool.name==="browse_search").inputSchema.properties;
	assert.equal(schema.limit.type,"integer");
	assert.match(" "+"x".repeat(200)+" ",new RegExp(schema.query.pattern));
	assert.doesNotMatch("x".repeat(201),new RegExp(schema.query.pattern));
	const search = async (tabs,query,limit) => {
		const reply = parse(await ok("browse_search",{tabs,query,limit}));
		assert.equal(reply.partial,false);
		assert.deepEqual(reply.failed,[]);
		return reply;
	};
	const open = async path=>JSON.parse(await ok("browse_open",{url:origin+path})).tab;
	const tab=await open("/"), second=await open("/second");
	await open("/other");
	const batch = parse(await ok("browse_run",{tab,url:origin+"/",steps:["fill","Search routes","north","click","Go","wait","Results ready","read","#heading"]}));
	assert.deepEqual(batch,{ok:true,done:4,reads:["Departures"]});
	const full = await ok("browse_read",{tab,max_chars:60000});
	for (const tabs of [[tab,second],[second,tab]]) {
		const hit = await search(tabs,"first train",1);
		assert.equal(hit.total,4);
		assert.equal(hit.partial,false);
		assert.equal(hit.truncated,true);
		assert.equal(hit.matches[0].tab,tab);
		assert.equal(hit.matches[0].heading,"Departures");
		assert.equal(hit.matches[0].clipped,true);
		assert.match(hit.matches[0].text,/First train at 08:15/);
		assert.ok(hit.matches[0].text.length<=360);
		assert.equal((await search(tabs,"same rank",1)).matches[0].tab,[...tabs].sort()[0]);
		assert.ok(full.length > JSON.stringify(hit).length*50);
		t.diagnostic("read "+full.length+" chars, ranked result "+JSON.stringify(hit).length);
	}
	const two=await search([tab],"first train",2);
	assert.equal(two.truncated,false);
	assert.equal(two.matches[1].clipped,true);
	assert.equal((await search([tab],"first train",1)).truncated,true);
	assert.equal((await search([tab],"night express")).total,1);
	assert.equal((await search([tab],"private")).total,0);
	assert.equal((await search([tab],"north")).total,0);
	for (const args of [{tabs:[]},{tabs:["lost"]},{tabs:[tab,tab]},{query:" "},{query:"x".repeat(201)},{limit:13},{limit:0},{limit:1.5}]) {
		assert.equal((await call("browse_search",{tabs:[tab],query:"north",...args})).isError,true);
	}
	const script = 'return withTab("'+origin+'/second",page=>page.search("only here",{limit:1}))';
	const result = JSON.parse((await run(["repl","--json","-e",script])).stdout).result;
	assert.deepEqual([result.total,result.matches.length,result.matches[0].text,result.truncated],[2,1,"Only here",true]);
	const large = await open("/clipped");
	const prefix = await search([large],"early arrival");
	assert.equal(prefix.total,1);
	assert.doesNotMatch(prefix.matches[0].text,/private-end/);
	const measures = parse(await ok("browse_eval",{tab:large,expression:"window.measures"}));
	assert.ok(measures>0 && measures<=192);
	t.diagnostic("100,000 clipped characters, "+measures+" range measurements");
	assert.equal((await search([large],"private-end")).total,0);
	const fixture = await open("/geometry");
	const lookup = query => search([fixture],query);
	const change = expression => ok("browse_eval",{tab:fixture,expression});
	assert.equal((await lookup("clobber check")).matches[0].heading,"Route");
	assert.equal((await lookup("first train")).total,3);
	assert.equal((await lookup("train first")).matches[2].heading,"Timetable");
	assert.equal((await lookup("boundary words")).total,0);
	assert.equal((await lookup("offscreen")).total,1);
	for (const query of ["public text","bright morning","visible noon","red ink","blue ink","visible child","visible filter"]) {
		assert.equal((await lookup(query)).total,1,query);
	}
	assert.equal((await lookup("masked neighbor")).matches[0].text,"Masked neighbor");
	const fragment = (await lookup("snippet")).matches[0];
	assert.ok(fragment.text.includes("snippet") && fragment.text.isWellFormed() && fragment.heading.isWellFormed());
	assert.ok(fragment.text.length<=360 && fragment.heading.length<=100);
	assert.equal((await lookup(" "+"x".repeat(200)+" ")).total,1);
	for (const query of ["express route","route express"]) assert.match((await lookup(query)).matches[0].text,/express route/);
	const max = await search([fixture],"limitcheck",12);
	assert.deepEqual([max.total,max.matches.length,max.truncated],[13,12,true]);
	assert.ok(JSON.stringify(max).length<100000);
	assert.equal((await lookup("private")).total,0);
	await change("document.querySelector('details').open=true");
	assert.equal((await lookup("private-notes")).matches[0].heading,"private-title");
	await change("document.querySelector('details').open=false");
	assert.equal((await lookup("private")).total,0);
	await change("document.documentElement.style.opacity='0'");
	assert.equal((await lookup("first train")).total,0);
});
