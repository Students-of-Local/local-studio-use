import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildSync } from "esbuild";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = join(process.env.LSC_CLI_OUT_DIR || fileURLToPath(new URL("../dist/", import.meta.url)), "index.js");
const fake = readFileSync(new URL("../../cli/test/helpers/fake-hands.mjs", import.meta.url), "utf8");

// Instrument the conformance helper so the test can check what was actually sent.
function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "lsu-read-"));
	t.after(() => rmSync(dir, {recursive:true,force:true}));
	const helper = join(dir, "read.mjs"), log = join(dir, "calls");
	writeFileSync(helper, 'import {appendFileSync} from "node:fs";\nlet scenario;\n' + fake.replace(/^#!.*/, "").replace(
		"const checked = parse(name, input);", `
		const checked = parse(name, input);
		if (!checked.ok) return checked;
		appendFileSync(process.env.LOG, JSON.stringify({name,input})+"\\n");
		const ok = data => ({ok:true,data});
		if (name === "run_steps") {
			const action = input.steps[0].args.text;
			if (action === "failed") return err("permission_denied","not allowed","never");
			return ok({complete:action !== "partial",done:1,of:1,steps:[{step:1,tool:"click",ok:true,verified:true}]});
		}
		if (name === "find") {
			scenario = input.name;
			const row = {role:"statictext", name:scenario, ref:"@s4:e2", value:"saved"};
			const data = {window:12,snapshot_id:"s4",count:1,matches:[row]};
			if (scenario === "mac") { row.ref_id=row.ref; delete row.ref; }
			if (scenario === "missing") Object.assign(data,{matches:[],count:0});
			if (scenario === "duplicate") {data.matches.push(row);data.count++;}
			if (scenario === "short") data.count=2;
			if (scenario === "cut") data.truncated=true;
			if (scenario === "foreign") row.ref="@s8:e2";
			if (scenario === "wrong") data.window=13;
			if (scenario === "flag") row.secret=true;
			if (scenario === "stateMap") row.states={secret:true};
			if (scenario === "nested") row.states=[{hidden:true}];
			if (scenario === "state") row.states=["secret"];
			if (scenario === "secure") row.role="securetextfield";
			if (scenario === "protectedState") row.states=["protected"];
			if (scenario === "hidden" || scenario === "offscreen") row.states=[scenario];
			if (scenario === "partial") row.name+=" field";
			if (scenario === "case") row.name="Case";
			return ok(data);
		}
		if (name === "get") {
			const {ref,property}=input;
			if (scenario === "multipart" || scenario === "stale" || scenario === "denied") return err(scenario,"read refused","never");
			if (scenario === "softDenial") return err("permission_denied","read refused","never");
			if (property === "title") {
				const title = {ref,property,value:scenario === "renamed" ? "new" : scenario};
				if (scenario === "titleFlag") title.hidden=true;
				if (scenario === "titleConflict") title.snapshot_id="s8";
				return ok(title);
			}
			if (scenario === "textConflict") return {...ok({ref,property,value:"ready"}),snapshot_id:"s8"};
			const item = {ref,property,value:scenario === "empty" ? "" : scenario === "long" ? "x".repeat(800) : "ready"};
			if (scenario === "atLimit" || scenario === "overLimit") {
				const prefix = '🌞"';
				const size = '<window-data nonce="000000000000">'.length + 2 + JSON.stringify({text:prefix}).length + '</window-data>'.length;
				item.value = prefix + "x".repeat(100000-size+Number(scenario==="overLimit"));
			}
			if (scenario === "otherName") item.name="Other";
			if (scenario === "otherRole") item.role="button";
			if (scenario === "notOK") item.ok=false;
			if (scenario === "textFlag") item.secure=true;
			if (scenario === "badRef") item.ref="@s9:e3";
			if (scenario === "badWindow") item.target={window:99};
			if (scenario === "badText") item.value=4;
			if (scenario === "absent") delete item.value;
			if (scenario === "clipped") item.truncated=true;
			return ok(item);
		}`).replace('isError: !envelope.ok', 'isError: scenario !== "softDenial" && !envelope.ok')
		.replace('JSON.stringify(envelope) }]', 'JSON.stringify(envelope) }, ...(scenario==="multipart" && !envelope.ok ? [{type:"text",text:"contact owner"}] : scenario==="extra" || scenario==="two" ? [{type:"text",text:scenario==="two"?"other":7}] : [])]'));
	return {helper, log};
}

async function exercise(t, code) {
	const {helper, log} = fixture(t);
	const {stdout} = await promisify(execFile)(process.execPath, [cli,"repl","--json","--timeout","10000","-e",code], {
		env:{...process.env,LSU_HELPER_BIN:helper,LOG:log}, timeout:15000,
	}).catch(e=>{throw new Error(e.stdout || e.message)});
	const calls = readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
	assert.ok(calls.every(c=>!("copy" in c.input)));
	return {calls,result:JSON.parse(stdout).result};
}

test("readText requires one exact scoped match, then reads the live property instead of the preview",async t=>{
	const invalid = ["flag","state","stateMap","nested","extra","missing","duplicate","short","cut","foreign","wrong","secure","protectedState","hidden","offscreen","partial","case"];
	const late = ["otherName","otherRole","notOK","titleFlag","titleConflict","textFlag","textConflict","renamed","stale","badRef","badWindow","badText","absent","clipped"];
	const {calls,result} = await exercise(t,`
		const w=win(12), failed=[];
		for(const label of ${JSON.stringify([...invalid,...late])}) {
			try {await w.readText(label)} catch {failed.push(label)}
		}
		try {await w.readText("role",{role:"textfield"})} catch {failed.push("role")}
		return [failed,await w.readText("mac"),await w.readText("empty"),await w.readText("long",{role:"statictext"})]
	`);
	assert.deepEqual(result,[[...invalid,...late,"role"],"ready","","x".repeat(800)]);
	const trace = new Map();
	for (const [i,call] of calls.entries()) if (call.name==="find") trace.set(call.input.name, i);
	for (const label of [...invalid,"role"]) assert.equal(calls[trace.get(label)+1].name,"find",label);
	for (const label of ["titleFlag","titleConflict"]) assert.equal(calls[trace.get(label)+2].name,"find",label);
	assert.deepEqual(calls.slice(-3),[
		{name:"find",input:{window:12,name:"long",role:"statictext",limit:2}},
		{name:"get",input:{ref:"@s4:e2",property:"title"}},{name:"get",input:{ref:"@s4:e2",property:"text"}},
	]);
});

test("expectText checks a completed batch once, holds the original intent and preserves failure evidence",async t=>{
	const {calls,result} = await exercise(t,`
		const run=(action,options)=>win(12).steps([{tool:"click",args:{text:action}}],options);
		const checked={requireComplete:true}, expectText={label:"Status",role:"statictext",text:"ready"};
		const errors=[];
		for (const options of [{expectText}, ...[null,{}, {label:" ",text:"no"}, {...expectText,text:""},
			{...expectText,role:"securetextfield"},{...expectText,label:"Password"},{...expectText,role:2},{...expectText,window:11}].map(expectText=>({...checked,expectText}))]) {
			try {await run("invalid",options)} catch {errors.push("invalid")}
		}
		await run("ordinary",checked);
		const pending=run("save",{...checked,expectText});
		Object.assign(expectText,{label:"changed",role:"button",text:"no"});
		await pending;
		for (const label of ["partial","failed","Status","textFlag","textConflict","multipart","softDenial","denied","clipped"]) {
			try {await run(label,{...checked,expectText:{label,text:label==="Status"?"saved":"ready"}})}
			catch(e) {errors.push([label,e.result?.data?.done,e.message,e.cause?.message])}
		}
		return errors
	`);
	assert.deepEqual(result.slice(0,9),Array(9).fill("invalid"));
	assert.deepEqual(result.slice(9).map(r=>r[0]),["partial","failed","Status","textFlag","textConflict","multipart","softDenial","denied","clipped"]);
	for(const [,done,message,cause] of result.slice(-7)) {
		assert.equal(done,1); assert.match(message,/before retrying/); assert.ok(cause);
	}
	assert.match(result.at(-4)[3],/read refused.*\ncontact owner/);
	assert.deepEqual(calls.filter(c=>c.name==="get").map(c=>c.input.property),
		["title","text","title","text","title","text","title","text","title","title","title","title","text"]);
	assert.match(result.at(-2)[3],/read refused/);
	assert.match(result.at(-3)[3],/read refused/);
	assert.deepEqual(calls.filter(c=>c.name==="run_steps").map(c=>c.input.steps[0].args.text),
		["ordinary","save","partial","failed","Status","textFlag","textConflict","multipart","softDenial","denied","clipped"]);
	assert.deepEqual(calls.filter(c=>c.name==="find").map(c=>c.input.name),["Status","Status","textFlag","textConflict","multipart","softDenial","denied","clipped"]);
	assert.equal(calls[2].input.role,"statictext");
});

test("a local MCP reader verifies full text, without repeating writes or returning helper errors", async t => {
	const {helper, log} = fixture(t);
	const open = async args => {
		const client = new Client({name:"desktop-read",version:"1"});
		await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,"mcp",...args],
			env:{...process.env,LSU_HELPER_BIN:helper,LOG:log}}));
		t.after(()=>client.close());
		return client;
	};
	const client = await open(["--tools","computer"]);
	const name = "computer_read_text";
	const entries = async c => (await c.listTools()).tools.filter(tool=>tool.name===name);

	const read = (label,extra={}) => client.callTool({name,arguments:{window:12,label,...extra}});
	// A client with cached schemas can call the reader without listing tools first.
	const result = await read("long",{role:"statictext"});
	assert.equal((await entries(client)).length,1);
	assert.ok(!result.isError, result.content[0].text);
	assert.match(result.content[0].text,/^<window-data nonce="[a-f0-9]+">\n.*\n<\/window-data>$/s);
	assert.deepEqual(JSON.parse(result.content[0].text.split("\n")[1]),{text:"x".repeat(800)});
	const calls = () => readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
	assert.deepEqual(calls(),[
		{name:"find",input:{window:12,name:"long",role:"statictext",limit:2}},
		{name:"get",input:{ref:"@s4:e2",property:"title"}},
		{name:"get",input:{ref:"@s4:e2",property:"text"}},
	]);
	for (const [label,args] of [["Password"],["long",{copy:true}],[" ",{}],["long",{window:1.5}],["long",{role:"secure"}]]) {
		assert.equal((await read(label,args)).isError,true);
	}
	for (const args of [["--connector"],["--tools","browse"]]) {
		const other = await open(args);
		assert.deepEqual(await entries(other),[]);
		assert.equal((await other.callTool({name,arguments:{window:12,label:"long"}})).isError,true);
	}
	assert.equal(calls().length,3);
	const full = await read("atLimit");
	assert.ok(!full.isError);
	assert.equal(full.content[0].text.length,100000);
	assert.ok(JSON.parse(full.content[0].text.split("\n")[1]).text.startsWith('🌞"'));
	for (const [label,count] of [["overLimit",3],["duplicate",1],["foreign",1],["secure",0],["flag",1],["denied",2],["multipart",2],["extra",1],["two",1],["renamed",2],["badWindow",3],["clipped",3]]) {
		const n = calls().length;
		const refusal = await read(label);
		assert.equal(refusal.isError,true,label);
		assert.deepEqual(refusal.content,[{type:"text",text:"Could not verify desktop text. Check access, window, exact label and role."}]);
		assert.equal(calls().length-n,count,label);
	}
});

test("native read_text keeps its own schema and dispatch before and after listing",async t=>{
	const {helper} = fixture(t);
	const native = {name:"read_text",description:"Native reader",inputSchema:{type:"object",properties:{key:{type:"string"}}}};
	writeFileSync(helper,readFileSync(helper,"utf8")
		.replace("tools: listed",`tools: [...listed,${JSON.stringify(native)}]`)
		.replace('case "tools/call": {',`case "tools/call": {
			if (m.params.name==="read_text") return reply(m.id,{result:{content:[{type:"text",text:m.params.arguments.key}]}});`));
	const client = new Client({name:"native-read",version:"1"});
	await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,"mcp","--tools","computer"],
		env:{...process.env,LSU_HELPER_BIN:helper}}));
	t.after(()=>client.close());
	const name = "computer_read_text";
	for (const key of ["cold","warm"]) {
		const result = await client.callTool({name,arguments:{key}});
		assert.deepEqual(result.content,[{type:"text",text:key}]);
		const entries = (await client.listTools()).tools.filter(t=>t.name===name);
		assert.equal(entries.length,1);
		assert.deepEqual(entries[0].inputSchema,native.inputSchema);
	}
});

test("a desktop read stays on one live helper and stops before releasing late text", async t => {
	const dir = mkdtempSync(join(tmpdir(),"lsu-read-stop-"));
	t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const file = join(dir,"computer.cjs");
	buildSync({entryPoints:[join(import.meta.dirname,"../src/computer.ts")],platform:"node",bundle:true,outfile:file});
	const {LocalComputer,canReadText} = (await import(pathToFileURL(file).href)).default;
	const tools = ["computer_find","computer_get"].map(name=>({name,readOnly:true}));
	assert.ok(!canReadText([tools[0],{name:"computer_get",readOnly:false}]));
	assert.ok(canReadText(tools));
	assert.ok(!canReadText(tools.slice(0,1)));
	assert.ok(!canReadText([...tools,{name:"computer_read_text"}]));
	const host = new LocalComputer(()=>undefined);
	host.tools = tools;
	for (const tool of tools) {
		host.client = {tools:[{...tool,readOnly:false},...tools]};
		assert.equal(host.offersTextReader,false);
		await assert.rejects(host.textReader(new AbortController().signal));
	}
	host.client = {tools};
	assert.ok(host.offersTextReader);
	host.client.isStopped = true;
	await host.ready();
	assert.equal(host.offersTextReader,false);
	host.client = undefined;
	const pending = Promise.withResolvers();
	host.loading = pending.promise;
	await host.ready(1);
	assert.equal(host.offersTextReader,false);
	pending.resolve();
	host.loading = undefined;
	host.failedAt = Date.now();
	await host.ready();
	assert.equal(host.offersTextReader,false);
	const waiting = new LocalComputer();
	waiting.ready = async () => {
		await waiting.stop();
		waiting.client = {tools,isStopped:false};
		waiting.tools = tools;
	};
	await assert.rejects(waiting.textReader(new AbortController().signal));
	for (const kind of ["stop","abort","disconnect","replace"]) {
		const host = new LocalComputer();
		const gate = Promise.withResolvers();
		const abort = new AbortController();
		const calls = [];
		host.tools = tools;
		host.client = {tools,stop:async()=>({stopped:true}),call:async(name,args)=>{
			calls.push(name);
			if (args.property === "text") await gate.promise;
			return {content:[{type:"text",text:"private fixture"}]};
		}};
		const {read} = await host.textReader(abort.signal);
		await read("find");
		if (kind === "replace" || kind === "disconnect") {
			if (kind === "replace") host.client = {...host.client};
			else host.client.isStopped = true;
			await assert.rejects(read("get",{property:"title"}));
			assert.deepEqual(calls,["computer_find"]);
		} else {
			await read("get",{property:"title"});
			const final = read("get",{property:"text"});
			if (kind === "abort") abort.abort();
			else await host.stop();
			gate.resolve();
			await assert.rejects(final);
			assert.deepEqual(calls,["computer_find","computer_get","computer_get"]);
		}
	}
});
