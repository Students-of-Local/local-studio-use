// A host never undoes a person's rollback (docs/host-contract.md, rules 4 and 5, case 17): `update --rollback` to an older
// version writes <install folder>/rolled-back.json, `contract --json` carries its `from` as `rolledBackFrom`, and only an
// install of a version newer than the one rolled back to removes it. The release swaps here are update.ts's own.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { loadTs } from "./helpers/bundle-ts.mjs";

const { swapBack, swapIn, noteInstalled, contractInfo, contractLine, readRolledBack } = await loadTs(`
export { swapBack, swapIn, noteInstalled } from "@src/update.ts";
export { contractInfo, contractLine } from "@src/contract.ts";
export { readRolledBack } from "@src/rolled-back.ts";
`);

const scratch = mkdtempSync(join(tmpdir(), "local-studio-rolled-back-"));
// The install folder and the config folder (a rollback rewrites the cached update check there), both throwaway.
const VARS = ["LOCAL_STUDIO_BROWSER_HOME", "LOCAL_STUDIO_BROWSER_DIR"];
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
after(() => {
	for (const k of VARS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	rmSync(scratch, { recursive: true, force: true });
});

let n = 0;
let home;
beforeEach(() => {
	home = join(scratch, `home-${++n}`);
	mkdirSync(home);
	process.env.LOCAL_STUDIO_BROWSER_HOME = home;
	process.env.LOCAL_STUDIO_BROWSER_DIR = join(scratch, `config-${n}`);
});

const file = () => join(home, "rolled-back.json");
const quiet = () => {};
function release(dir, version) {
	mkdirSync(join(home, dir), { recursive: true });
	writeFileSync(join(home, dir, "release.json"), JSON.stringify({ version }));
}

test("a rollback to an older version writes {from, to, at}, and contract --json says rolledBackFrom", () => {
	release("app", "1.6.0");
	release("previous", "1.5.0");
	assert.equal(contractInfo().rolledBackFrom, undefined);
	assert.equal("rolledBackFrom" in contractInfo(), false);
	assert.deepEqual(swapBack(quiet), { from: "1.6.0", to: "1.5.0" });
	const record = JSON.parse(readFileSync(file(), "utf8"));
	assert.deepEqual(Object.keys(record), ["from", "to", "at"]);
	assert.equal(record.from, "1.6.0");
	assert.equal(record.to, "1.5.0");
	assert.ok(Math.abs(Date.parse(record.at) - Date.now()) < 60_000, record.at);
	const info = contractInfo();
	assert.equal(info.rolledBackFrom, "1.6.0");
	assert.deepEqual(Object.keys(info), ["contract", "version", "capabilities", "rolledBackFrom"]);
	assert.match(contractLine(info), /\(rolled back from 1\.6\.0\)/);
});

test("rolling back again, forward to the newer version, removes it", () => {
	release("app", "1.6.0");
	release("previous", "1.5.0");
	swapBack(quiet);
	assert.deepEqual(swapBack(quiet), { from: "1.5.0", to: "1.6.0" });
	assert.equal(readRolledBack(), undefined);
	assert.equal("rolledBackFrom" in contractInfo(), false);
});

test("an install of the same or an older version keeps it; a newer one removes it", () => {
	release("app", "1.6.0");
	release("previous", "1.5.0");
	swapBack(quiet);
	noteInstalled("1.5.0");
	noteInstalled("1.4.9");
	noteInstalled(undefined);
	assert.equal(contractInfo().rolledBackFrom, "1.6.0");
	// An update's swap of a newer release into app/.
	release("staged", "1.5.1");
	swapIn(join(home, "staged"));
	assert.equal(readRolledBack(), undefined);
	assert.equal("rolledBackFrom" in contractInfo(), false);
});

test("a missing, malformed or incomplete file means no rolledBackFrom", () => {
	assert.equal("rolledBackFrom" in contractInfo(), false);
	for (const text of ["not json", "null", "[]", '{"from":5,"to":"1.5.0"}', '{"from":"1.6.0"}', '{"from":"latest","to":"1.5.0"}', '{"from":"1.6.0","to":""}']) {
		writeFileSync(file(), text);
		assert.equal(readRolledBack(), undefined, text);
		assert.equal("rolledBackFrom" in contractInfo(), false, text);
	}
	writeFileSync(file(), '{"from":"1.6.0","to":"1.5.0"}');
	assert.equal(contractInfo().rolledBackFrom, "1.6.0");
});
