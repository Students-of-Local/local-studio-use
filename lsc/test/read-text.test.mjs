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
async function exercise(t, code) {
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
		.replace('JSON.stringify(envelope) }]', 'JSON.stringify(envelope) }, ...(scenario==="multipart" && !envelope.ok ? [{type:"text",text:"contact owner"}] : scenario==="extra" ? [{type:"text",text:7}] : [])]'));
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
