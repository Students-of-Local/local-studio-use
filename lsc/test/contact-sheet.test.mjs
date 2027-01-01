import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildSync } from "esbuild";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { PNG } from "pngjs";

const cli = join(process.env.LSC_CLI_OUT_DIR || join(import.meta.dirname, "../dist"), "index.js");
const code = buildSync({stdin:{resolveDir:import.meta.dirname,contents:'export * from "../src/contact-sheet.ts"; export * from "../src/browser-run.ts"; export * from "../src/browser.ts"; export * from "../src/mcp.ts"'},
	bundle:true,platform:"node",packages:"external",format:"cjs",write:false});
const fixture = {};
const require = createRequire(import.meta.url);
let call;
class Server {
	setRequestHandler(schema, handler) {
		if (schema === require("@modelcontextprotocol/sdk/types.js").CallToolRequestSchema) call = handler;
	}
	connect() {}
}
new Function("module","require","process",code.outputFiles[0].text)(fixture,
	name => name === "@modelcontextprotocol/sdk/server/index.js" ? {Server} : require(name),
	{...process,once() {},stdin:{once() {}}});
const {contactSheet,ZeroExtBrowser,ZeroExtPage,runMcpServer} = fixture.exports;
const ids = [..."abcdef"];
const png = (width,height) => PNG.sync.write(new PNG({width,height})).toString("base64");
const read = base64 => PNG.sync.read(Buffer.from(base64,"base64"));
const pixel = (image,x,y) => image.data.readUInt32BE(4*(y*image.width+x)) >>> 8;

test("reject malformed or unresolved selections before capturing even the first valid tab", async () => {
	let captures = 0;
	const connect = async id => {
		if (["missing","foreign","closed"].includes(id)) throw Error(id);
		return {targetId:id==="wrong"?"a":id,thumbnail:async () => {captures++;}};
	};
	for (const tabs of [null,"ab",[],["a"],[...ids,"g"],...["a"," ",42,"wrong","missing","foreign","closed"].map(id=>["a",id])]) {
		await assert.rejects(contactSheet(tabs,connect,new AbortController().signal));
		assert.equal(captures,0);
	}
	const valid = png(640,400);
	await assert.rejects(contactSheet(["a","b"],async targetId=>({targetId,thumbnail:async()=>valid.padEnd(2_000_004,"A")}),new AbortController().signal),/Oversized tab preview/);
	for (const image of ["bad",png(320,200),valid.slice(0,80)]) {
		await assert.rejects(contactSheet(["a","b"],async targetId=>({targetId,thumbnail:async()=>image}),new AbortController().signal));
	}
});

test("all six captures overlap once and preserve order even when settled in reverse", async () => {
	const calls = [], frames = ids.map(()=>Promise.withResolvers());
	const pending = contactSheet(ids,async targetId=>({targetId,thumbnail:scale=>{
		calls.push([targetId,scale]);
		return frames[ids.indexOf(targetId)].promise;
	}}),new AbortController().signal);
	await setImmediate();
	assert.deepEqual(calls,ids.map(id=>[id,0.375]));
	const frame = new PNG({width:480,height:300});
	for (let i=ids.length-1;i>=0;i--) {
		frame.data.writeUInt32BE((i+1)*256+255);
		frames[i].resolve(PNG.sync.write(frame).toString("base64"));
	}
	const {base64,tiles} = await pending, image = read(base64);
	assert.ok(image.width<=1600 && image.height<=1200 && Buffer.byteLength(base64,"base64")<=6*1024*1024);
	assert.deepEqual(tiles.map(t=>[t.tab,pixel(image,t.x,t.y)]),ids.map((id,i)=>[id,i+1]));
});

for (const cancel of [false,true]) test("MCP drains captures and stops before the next screenshot, cancel="+cancel, async t => {
	const stop = new AbortController(), metrics = Promise.withResolvers(), slow = Promise.withResolvers();
	const shots = [], released = [];
	t.mock.method(ZeroExtBrowser.prototype, "listTabs", async () => []);
	t.mock.method(ZeroExtBrowser.prototype, "connectTab", async id => new ZeroExtPage(id, {
		onEvent: () => () => released.push(id),
		async send(method) {
			if (method === "Page.getLayoutMetrics") {
				if (id === "b") await metrics.promise;
				return {cssVisualViewport:{pageX:0,pageY:0,scale:1}};
			}
			assert.equal(method,"Page.captureScreenshot");
			shots.push(id);
			if (id === "a") return slow.promise;
			throw Error("capture failed");
		},
	},async()=>{}));
	await runMcpServer({tools:"browse"});
	const run = (name,args={}) => call({params:{name,arguments:args}}, {signal:name==="browse_tabs" ? new AbortController().signal : stop.signal});
	const pending = run("browse_contact_sheet", {tabs:["a","b"]});
	await setImmediate();
	assert.deepEqual(shots,["a"]);
	if (cancel) stop.abort();
	metrics.resolve();
	await setImmediate();
	assert.match((await run("browse_tabs")).content[0].text,/busy/i);
	assert.deepEqual(released,["b"]);
	slow.resolve({data:png(640,400)});
	const response = await pending;
	assert.ok(response.isError && !response.content.some(c=>c.type==="image"));
	assert.deepEqual(shots,cancel?["a"]:["a","b"]);
	assert.deepEqual(released,["b","a"]);
	assert.ok(!(await run("browse_tabs")).isError);
});

test("MCP previews only selected scrolled viewports, maps pixels to tabs and leaves page state alone", async t => {
	const name = "browse_contact_sheet";
	async function clientFor(...args) {
		const client = new Client({name:"sheet-test",version:"1"});
		await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,"mcp",...args],env:{...process.env}}));
		t.after(()=>client.close());
		return client;
	}
	const connector = await clientFor("--connector");
	assert.ok(!(await connector.listTools()).tools.some(tool=>tool.name===name));
	assert.equal((await connector.callTool({name,arguments:{tabs:ids}})).isError,true);
	const doctor = await promisify(execFile)(process.execPath,[cli,"doctor","--json"]).catch(e=>e);
	if (!JSON.parse(doctor.stdout).browsers.length) return t.skip("No Chromium binary");
	const client = await clientFor("--tools","browse");
	const call = (name,args) => client.callTool({name,arguments:args});
	const ok = async (name,args) => {
		const result = await call(name,args);
		assert.ok(!result.isError,result.content[0].text);
		return result.content;
	};
	const json = async (name,args) => JSON.parse((await ok(name,args))[0].text.replace(/^<page-data[^>]*>\n|\n<\/page-data>$/g,""));
	const evaluate = (tab,expression) => json("browse_eval",{tab,expression});
	const open = async () => (await json("browse_open",{url:"about:blank"})).tab;
	const closed = await open();
	await ok("browse_close",{tab:closed});
	const a = await open(), b = await open(), omitted = await open(), tabs = [b,a];
	for (const args of [{},{tabs,extra:true},{tabs:[a,a]},{tabs:[a,closed]},{tabs:[a,"missing"]},{tabs:[a,...ids]}]) {
		const result = await call(name,args);
		assert.ok(result.isError && !result.content.some(c=>c.type==="image"));
	}
	await evaluate(omitted,'document.title="omitted"');
	for (const [i,tab] of tabs.entries()) await evaluate(tab,`
		document.documentElement.style.overflow="hidden";
		document.body.style="margin:0;width:1450px;height:1800px";
		document.body.innerHTML='<div style="position:absolute;left:80px;top:900px;width:1280px;height:800px;background:${i?"red":"blue"}"><button aria-label="Choose" style="all:unset;position:absolute;left:400px;top:300px;width:100px;height:60px" onclick="document.title=123"></button><div style="width:32px;height:32px;background:#f0f;box-shadow:1248px 0 #0ff,0 768px #fa0,1248px 768px #abc"></div></div>';
		scrollTo(80,900); [scrollX,scrollY]`);
	for (const id of [...tabs,omitted]) await evaluate(id,`
		window.transitions = 0;
		for (const type of ["focus","blur","visibilitychange"]) addEventListener(type,()=>transitions++,true);
		true`);
	const state = tab => evaluate(tab,"[scrollX,scrollY,innerWidth,innerHeight,document.querySelectorAll('*').length,document.hasFocus(),document.visibilityState,transitions,document.title]");
	const before = await Promise.all([...tabs,undefined].map(state));
	const response = await ok(name,{tabs});
	assert.deepEqual(response.map(c=>c.type),["image","text"]);
	assert.equal(response[0].mimeType,"image/png");
	const image = read(response[0].data), meta = JSON.parse(response[1].text);
	assert.match(meta.note,/untrusted.*refresh/i);
	assert.deepEqual(meta.tiles.map(t=>t.tab),tabs);
	for (const [i,{x,y,width:w,height:h,number}] of meta.tiles.entries()) {
		assert.deepEqual([number,w,h],[i+1,640,400]);
		assert.deepEqual([[2,2],[w-3,2],[2,h-3],[w-3,h-3]].map(([u,v])=>pixel(image,x+u,y+v)),[0xff00ff,0x00ffff,0xffaa00,0xaabbcc]);
		assert.equal(pixel(image,x+15,y-29),0xffffff);
		assert.equal(pixel(image,x+12,y-29)===0xffffff,i===1);
		for (let v=120;v<200;v++) for (let u=160;u<280;u++) assert.equal(pixel(image,x+u,y+v),i?0xff0000:0x0000ff);
	}
	assert.deepEqual(await Promise.all([...tabs,undefined].map(state)),before);
	assert.equal(before[2].at(-1),"omitted");
	assert.deepEqual(before[0].slice(0,4),[80,900,1280,800]);
	// Hidden Linux targets used to stop delivering frames after the first few screenshots.
	for (let round = 0; round < 4; round++) {
		const [next] = await ok(name, { tabs });
		const preview = read(next.data);
		assert.deepEqual(meta.tiles.map(t => pixel(preview,t.x+60,t.y+60)), [0x0000ff,0xff0000]);
	}
	assert.deepEqual(await Promise.all([...tabs,undefined].map(state)),before);
	const tab = meta.tiles[0].tab;
	assert.match((await ok("browse_snapshot",{tab}))[0].text,/Choose/);
	await ok("browse_click",{tab,target:"button"});
	assert.equal(await evaluate(tab,"document.title"),"123");
	assert.equal(await evaluate(a,"document.title"),"");
});
