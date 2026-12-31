import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildSync } from "esbuild";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { test } from "node:test";

const cli = join(process.env.LSC_CLI_OUT_DIR || join(import.meta.dirname, "../dist"), "index.js");
const bundle = buildSync({entryPoints:[join(import.meta.dirname,"../src/search.ts")],bundle:true,format:"esm",write:false});
const {searchUrls} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const urls = ["https://example.org/a", "https://example.org/b"];
const signal = new AbortController().signal;
const hit = {text:"first train", heading:"Routes", phrase:true, clipped:false};

test("validate the entire request before opening a page", async () => {
	let opens = 0;
	const browser = {openTab(){opens++; throw Error("fixture open");}};
	for (const [inputs,query,limit] of [
		[[]], [[...urls,"file:///a"]], [[...urls,"https://name@example.org"]], [[...urls,urls[0].padEnd(4097,"a")]],
		[[...urls,"https://@example.org/unique"]], [[...urls,"https://:@example.org/unique"]],
		[[urls[0], "https://EXAMPLE.org:443/a"]], [urls,"  "], [urls,"x".repeat(201)], [urls,"ok",0],
		[urls,"ok",13], [urls,"ok",1.5], [Array.from({length:9},(_,i)=>urls[0]+i)],
	]) await assert.rejects(searchUrls(browser, inputs, query ?? "first train", limit, signal));
	for (const space of ["\t","\n","\r","\r\n"]) {
		for (const slash of ["/","\\","//"]) {
			const raw = "https://" + space + slash + "@example.org/unique";
			await assert.rejects(searchUrls(browser,[urls[0],raw],"train",1,signal),/approved HTTP/);
		}
	}
	assert.equal(opens,0);
	const valid = ["https://example.org/@route?name=a@b",urls[0].padEnd(4096,"a")];
	const result = await searchUrls(browser,valid,"train",1,signal);
	assert.equal(opens,2);
	assert.deepEqual(result.failed,[0,1]);
});

test("search concurrently, rank equal matches by input order and finish cleanup before returning", async () => {
	const closed = [], scans = [], navigating = [];
	const ready = Promise.withResolvers();
	const barrier = Promise.withResolvers();
	const browser = {async openTab(url, temporary) {
		assert.equal(url,"about:blank");
		assert.equal(temporary,true);
		let id;
		return {
			async inDocument(address,navigate,abort,stop,fn,direct) {
				assert.ok(navigate && direct);
				id = urls.indexOf(address.href);
				navigating.push(id);
				if (id === 0) await ready.promise;
				else ready.resolve();
				await fn({eval: async () => {
					await Promise.resolve();
					if (id === 0) await barrier.promise;
					else barrier.resolve();
					scans.push(id);
					return {total:1,hits:[hit]};
				}});
			},
			async close(){ closed.push(id); },
		};
	}};
	const result = await searchUrls(browser,urls,"first train",1,signal);
	assert.deepEqual(navigating,[0,1]);
	assert.deepEqual(scans,[1,0]);
	assert.deepEqual(closed.sort(),[0,1]);
	assert.deepEqual(result,{matches:[{source:0,...hit}],total:2,truncated:true,partial:false,failed:[]});
});

test("cancellation during open or navigation cannot start a scan, even if cleanup fails", async () => {
	for (const during of ["open","navigation","cleanup"]) {
		const abort = new AbortController();
		const gate = Promise.withResolvers();
		const closed = [];
		let opened = 0, nav = 0, scans = 0;
		const pending = searchUrls({async openTab(){
			const id = ++opened;
			if (during !== "navigation") await gate.promise;
			return {
				async inDocument(address,navigate,signal,stop,fn){
					nav++;
					await gate.promise;
					await fn({eval() {scans++;}});
				},
				async close() {
					closed.push(id);
					if (id === 1 && during === "cleanup") throw Error("close rejected");
				},
			};
		}},urls,"train",2,abort.signal);
		await Promise.resolve();
		abort.abort();
		gate.resolve();
		await assert.rejects(pending,during === "cleanup" ? /cleanup failed/ : /aborted/i);
		assert.deepEqual(closed.sort(),[1,2]);
		assert.deepEqual([nav,scans],[during === "navigation" ? 2 : 0,0]);
	}
});

test("connector calls and extra arguments are refused before browser startup", async t => {
	const dir = mkdtempSync(join(tmpdir(),"lsu-launch-"));
	t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const bin = join(dir,"probe"), marker = join(dir,"launched");
	writeFileSync(bin,'#!/bin/sh\necho started > "$MARKER"\nexit 1\n',{mode:0o755});
	const name = "browse_search_urls";
	for (const connector of [true,false]) {
		const client = new Client({name:"scope-check",version:"1"});
		await client.connect(new StdioClientTransport({command:process.execPath,
			args:[cli,"mcp",...connector ? ["--connector"] : ["--tools","browse"]],
			env:{...process.env,LSU_BROWSER_BIN:bin,MARKER:marker}}));
		t.after(()=>client.close());
		assert.equal((await client.listTools()).tools.some(t=>t.name===name),!connector);
		const result = await client.callTool({name,arguments:{urls,query:"train",...connector ? {} : {tab:"other"}}});
		assert.ok(result.isError);
		assert.match(result.content[0].text,connector ? /Unknown tool/ : /Unknown argument tab/);
		assert.equal(existsSync(marker),false);
	}
});

test("search real pages once without leaking private tabs, redirected text, or hidden content", async t => {
	const server = createServer((req,res) => {
		res.setHeader("Content-Type","text/html");
		if (req.url === "/lost") return req.socket.destroy();
		if (req.url === "/move") { res.writeHead(302,{location:"/other"}); return res.end(); }
		if (req.url === "/rewrite") return res.end('<script>history.replaceState(null,"","/new")</script><p>First train relocated</p>');
		if (req.url === "/other") return res.end('<script>history.replaceState(null,"","/move")</script><p>First train redirected</p>');
		if (req.url === "/blank") return res.end("<p hidden>First train private</p>");
		if (req.url === "/ordered") return res.end("<p>Train leaves first</p>");
		if (req.url === "/icon") return res.end("");
		res.end('<img src="/icon"><h1>Routes</h1><p>First train at 08:00</p><p>First train at noon</p><p>First train tonight</p>');
	});
	await new Promise(r=>server.listen(0,"127.0.0.1",r));
	t.after(()=>server.close());
	const origin = "http://127.0.0.1:"+server.address().port;
	const client = new Client({name:"approved-search",version:"1"});
	await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,"mcp","--tools","browse"],env:{...process.env}}));
	t.after(()=>client.close());
	const call = async (name,args={})=>client.callTool({name,arguments:args});
	assert.ok((await client.listTools()).tools.some(tool=>tool.name==="browse_search_urls"));
	const open = await call("browse_open",{url:origin+"/blank"});
	if (open.isError && /no .*chrom|no .*browser.*found/i.test(open.content[0].text)) return t.skip("Chromium unavailable");
	assert.ok(!open.isError, open.content[0].text);
	const tabs = async ()=>(await call("browse_tabs")).content[0].text.replace(/nonce="[a-f0-9]+"/g,"");
	const before = await tabs();
	const search = async paths => {
		const result = await call("browse_search_urls",{urls:paths.map(path=>origin+path),query:"first train",limit:1});
		assert.ok(!result.isError,result.content[0].text);
		const text = result.content[0].text;
		assert.match(text,/^<page-data nonce="[a-f0-9]+">\n.*\n<\/page-data>$/s);
		assert.doesNotMatch(text,/private|redirected|127\.0\.0\.1/);
		return JSON.parse(text.split("\n")[1]);
	};
	const mixed = await search(["/#start","/blank","/move","/lost"]);
	assert.deepEqual(mixed,{matches:[{...hit,source:0,text:"First train at 08:00"}],total:3,truncated:true,partial:true,failed:[2,3]});
	assert.equal((await search(["/ordered","/"])).matches[0].source,1);
	assert.deepEqual(await search(["/blank","/move"]),{matches:[],total:0,truncated:false,partial:true,failed:[1]});
	assert.ok((await call("browse_search_urls",{urls:[origin],query:"first",tab:"other"})).isError);
	assert.deepEqual((await search(["/rewrite"])).failed,[0]);
	assert.equal(await tabs(),before);
});

test("require one matching top-level request before reading the document", async t => {
	const dir = mkdtempSync(join(tmpdir(),"lsu-source-"));
	t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const file = join(dir,"browser.cjs");
	buildSync({entryPoints:[join(import.meta.dirname,"../src/browser.ts")],bundle:true,platform:"node",outfile:file});
	const {ZeroExtPage} = (await import(pathToFileURL(file).href)).default;
	for (const evidence of [[],[urls[1]],[urls[0],urls[0]],["redirect"],[urls[0]]]) {
		let emit, evaluations = 0;
		const page = new ZeroExtPage("main",{
			onEvent(fn) { emit = fn; return ()=>{}; },
			close() {},
			async send(method, args) {
				if (method === "Page.createIsolatedWorld") {
					emit("Runtime.executionContextCreated",{context:{name:args.worldName,id:1,uniqueId:"doc"}});
					return {executionContextId:1};
				}
				if (method === "Runtime.evaluate") {
					evaluations++;
					return {result:{value:{total:1,hits:[hit]}}};
				}
			},
		},async()=>{});
		page.goto = async () => {
			emit("Network.requestWillBeSent",{frameId:"child",type:"Document",request:{url:urls[0]}});
			emit("Network.requestWillBeSent",{frameId:"main",type:"Image",request:{url:urls[1]}});
			for (const url of evidence) emit("Network.requestWillBeSent",{frameId:"main",type:"Document",
				request:{url:url === "redirect" ? urls[0] : url},redirectResponse:url === "redirect" ? {status:302} : undefined});
		};
		const result = await searchUrls({openTab:async()=>page},[urls[0]],"first train",1,signal);
		const valid = evidence.length === 1 && evidence[0] === urls[0];
		assert.deepEqual(result.failed,valid ? [] : [0]);
		assert.equal(result.total, Number(valid));
		assert.equal(evaluations, Number(valid));
	}
});

test("a failed scan is partial and cleanup waits for the slowest close", async () => {
	const closed = Promise.withResolvers(), pending = Promise.withResolvers();
	const browser = {async openTab() {
		let path;
		return {
			async inDocument(address, nav, abort, stop, fn) {
				path = address.pathname;
				await fn({eval: async () => {
					if (path === "/b") throw Error("lost");
					return {total:1,hits:path === "/a" ? [hit] : []};
				}});
			},
			async close() {
				if (path === "/slow") await pending.promise;
				if (path === "/bad") { closed.resolve(); throw Error("close"); }
			},
		};
	}};
	const mixed = await searchUrls(browser,[...urls,"https://example.org/c"],"train",3,signal);
	assert.deepEqual(mixed,{matches:[{source:0,...hit}],total:1,truncated:false,partial:true,failed:[1,2]});
	let settled = false;
	const task = searchUrls(browser,["https://example.org/slow","https://example.org/bad"],"train",3,signal)
		.finally(()=>{settled=true;});
	await closed.promise;
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(settled,false);
	pending.resolve();
	await assert.rejects(task,/cleanup failed/);
});


test("cancellation during browser setup stops new work and failed cleanup is never a partial result", async t => {
	const dir = mkdtempSync(join(tmpdir(),"lsu-setup-"));
	t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const file = join(dir,"setup.cjs");
	const src = 'export {ZeroExtBrowser} from "./browser.ts"; export {searchUrls} from "./search.ts"';
	buildSync({stdin:{contents:src,resolveDir:join(import.meta.dirname,"../src")},bundle:true,platform:"node",outfile:file});
	const api = (await import(pathToFileURL(file).href)).default;
	for (const cancel of [false,true]) {
		const browser = new api.ZeroExtBrowser(), calls = [], abort = new AbortController();
		browser.starting = Promise.resolve({
			session(){return this;},
			async send(method) {
				calls.push(method);
				if (method==="Target.createTarget") return {targetId:"tab"};
				if (method==="Target.closeTarget") return {success:cancel};
				if (method==="Target.attachToTarget") {
					if (!cancel) throw Error("attach rejected");
					abort.abort();
					return {sessionId:"late"};
				}
			},
		});
		const task = api.searchUrls(browser,[urls[0]],"train",1,abort.signal);
		await assert.rejects(task,cancel ? /aborted/i : /cleanup failed/);
		assert.deepEqual(calls,["Target.createTarget","Target.attachToTarget","Target.closeTarget"]);
		assert.equal(browser.sessionToTarget.size,0);
	}
});
