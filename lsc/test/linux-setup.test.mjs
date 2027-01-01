import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = join(root, "lsc/dist/index.js");
const linux = { skip: process.platform !== "linux" };
const desktop = { skip: linux.skip || process.getuid?.() === 0 };
function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "lsu desktop 'test' "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	for (const folder of [".config/opencode", ".codex", ".gemini", ".local/bin", "bin"]) {
		mkdirSync(join(home, folder), { recursive: true });
	}
	const env = { HOME: home, PATH: join(home, "bin"), XDG_RUNTIME_DIR: home };
	function run(argv, extra = {}, input = "", status = 0) {
		const result = spawnSync(argv[0], argv.slice(1), { cwd: home, env: { ...env, ...extra }, encoding: "utf8", input, timeout: 12000 });
		assert.equal(result.status, status, String(result.error ?? result.stderr) + result.stdout);
		return result.stdout;
	}
	function entries() {
		const read = (p) => readFileSync(join(home, p), "utf8");
		const toml = read(".codex/config.toml");
		const gemini = JSON.parse(read(".gemini/settings.json")).mcpServers["local-studio-use"];
		return [
			[JSON.parse(toml.match(/^command = (.*)$/m)[1]), ...JSON.parse(toml.match(/^args = (.*)$/m)[1])],
			JSON.parse(read(".config/opencode/opencode.json")).mcp["local-studio-use"].command,
			[gemini.command, ...gemini.args],
		];
	}
	function initialize(vectors) {
		const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } };
		for (const argv of vectors) {
			const reply = run(argv, { PATH: "" }, JSON.stringify(request) + "\n");
			assert.equal(JSON.parse(reply.split("\n")[0]).result.serverInfo.name, "local-studio-use");
		}
	}
	return { home, run, entries, initialize };
}

test("Linux setup writes launchable MCP vectors for desktop clients without a shell PATH", linux, (t) => {
	const { home, run, entries, initialize } = fixture(t);
	const script = join(home, "agent tools.mjs");
	symlinkSync(cli, script);
	const setup = [process.execPath, script, "setup", "--json"];
	run(setup);
	const before = entries();
	initialize(before);
	assert.equal(JSON.parse(run(setup)).updated.length, 0);
	assert.deepEqual(entries(), before);
});

test("an explicit launcher takes precedence in every format", linux, (t) => {
	const { run, entries } = fixture(t);
	run([process.execPath, cli, "setup", "--command", "/opt/my tools/lsu"]);
	for (const entry of entries()) assert.deepEqual(entry, ["/opt/my tools/lsu", "mcp"]);
});

test("Codex refusals and unsupported configurations survive registration", linux, t => {
	const { home, run } = fixture(t);
	const file = join(home, ".codex/config.toml");
	for (const text of ['[mcp_servers."local-studio-use" ]', "  [ mcp_servers . 'local-studio-browser' ]", '[mcp_servers.local-studio-use.env]']) {
		const existing = text + "\nenabled = false\n";
		writeFileSync(file, existing);
		run([process.execPath, cli, "setup"]);
		assert.equal(readFileSync(file, "utf8"), existing);
	}
	rmSync(file);
	mkdirSync(file);
	rmSync(join(home, ".gemini/settings.json"));
	const result = JSON.parse(run([process.execPath, cli, "setup", "--json"]));
	assert.ok(result.skipped.some(s => s.startsWith("Codex")));
	assert.ok(result.updated.some(s => s.startsWith("Gemini")));
});

function installer(t) {
	const f = fixture(t);
	const bin = join(f.home, "bin");
	const dest = join(f.home, ".local/bin/lsu");
	const setup = join(root, "setup-linux.sh");
	const tool = (name, body) => {
		const path = join(bin, name);
		writeFileSync(path, "#!/bin/bash\nset -eu\n" + body);
		chmodSync(path, 0o700);
	};
	// No dependency downloads. Use the real CLI, per-run helper fixture and generated client files.
	symlinkSync(process.execPath, join(bin, "node"));
	tool("cc", "exit 1");
	tool("npm", 'if [[ $1 == run ]]; then mkdir -p "$LSC_CLI_OUT_DIR"; cp "$CLI" "$LSC_CLI_OUT_DIR/index.js"; fi');
	tool("cargo", `[[ -z \${FAIL_BUILD:-} ]] || exit 42
[[ -z \${SIGNAL_BUILD:-} ]] || { kill -TERM "$PPID"; exit 0; }
out="\${!#}/release"
mkdir -p "$out"
if [[ -n \${BAD_HELPER:-} ]]; then cp /bin/false "$out/local-studio-computer"; exit 0; fi
printf '%s\\n' '#!/bin/bash' 'if [[ $1 == --version ]]; then echo "local-studio-computer fixture"; else exit 1; fi' > "$out/local-studio-computer"`);
	tool("mv", `if [[ $1 == -T ]]; then
   [[ $(dirname "$(dirname "$3")") == "$(dirname "$4")" ]] || exit 86
fi
exec /usr/bin/mv "$@"`);
	const env = { CLI: cli, PATH: bin + ":/usr/bin:/bin" };
	return { ...f, dest, setup, install: (args = [], extra = {}, status = 1) => f.run([setup, ...args], { ...env, ...extra }, "", status) };
}

test("installer preserves unmanaged launchers and fails before building without prerequisites", desktop, (t) => {
	const { home, setup, run, dest, install } = installer(t);
	run([setup], { PATH: "" }, "", 1);
	assert.equal(existsSync(dest), false);
	writeFileSync(dest, "existing");
	install();
	assert.equal(readFileSync(dest, "utf8"), "existing");
	rmSync(dest);
	symlinkSync(join(home, "missing"), dest);
	install();
	assert.equal(readlinkSync(dest), join(home, "missing"));
});

test("Linux setup is opt-in, keeps the old pair on failure and updates existing clients together", desktop, (t) => {
	const { home, install, dest, run, entries, initialize } = installer(t);
	const config = join(home, ".codex/config.toml");
	// The test helper fails doctor. The checked CLI stays installed for browser use.
	assert.match(install(), /Installed .*lsu[\s\S]*Local Studio Use Doctor/);
	assert.equal(existsSync(config), false);
	const first = readlinkSync(dest);
	rmSync(dest);
	symlinkSync(first + "\n", dest);
	install();
	assert.equal(readlinkSync(dest), first + "\n");
	rmSync(dest);
	symlinkSync(first, dest);
	install([], { FAIL_BUILD: "1" }, 42);
	assert.equal(readlinkSync(dest), first);
	install(["--mcp"]);
	const registered = entries();
	for (const vector of registered) assert.deepEqual(vector, [dest, "mcp"]);
	initialize(registered);
	const second = readlinkSync(dest);
	assert.notEqual(second, first);
	install();
	const third = readlinkSync(dest);
	assert.notEqual(third, second);
	assert.deepEqual(entries(), registered);
	rmSync(dirname(second), { recursive: true });
	initialize(registered);
	run(["/bin/ln", "-sfnT", "--", first, dest]);
	assert.equal(readlinkSync(dest), first);
	initialize(registered);
	rmSync(dest);
	assert.equal(existsSync(config), true);
});


test("installed launcher preserves explicit commands", desktop, t => {
	const { run, install, dest, entries } = installer(t);
	install();
	run([dest, "setup", "--command", "/opt/other lsu"]);
	for (const entry of entries()) assert.deepEqual(entry, ["/opt/other lsu", "mcp"]);
});

test("check each required tool and the Node version before building", desktop, t => {
	const { home } = fixture(t), setup = join(root, "setup-linux.sh");
	const bin = join(home, "bin");
	for (const missing of ["node", "npm", "cargo", "cc", "flock", "Node.js 22"]) {
		const result = spawnSync(setup, [], { env: { HOME:home, PATH:bin }, encoding:"utf8" });
		assert.equal(result.status, 1);
		assert.ok(result.stderr.includes(missing === "Node.js 22" ? "Use Node.js 22" : "Missing " + missing), result.stderr);
		if (missing === "Node.js 22") break;
		if (missing === "node") writeFileSync(join(bin, missing), '#!/bin/bash\necho /bin/false\n', {mode:0o700});
		else symlinkSync("/bin/true", join(bin, missing));
	}
});

test("escaped TOML keys keep refusals, ordinary comments allow registration", linux, t => {
	const { home, run } = fixture(t);
	const path = join(home, ".codex/config.toml");
	const setup = [process.execPath, cli, "setup", "--json"];
	const refusal = String.raw`"mcp\u005fservers".local-studio-browser.enabled = false`;
	writeFileSync(path, refusal);
	const result = JSON.parse(run(setup));
	assert.equal(readFileSync(path, "utf8"), refusal);
	assert.ok(result.skipped.some(s => s.startsWith("Codex")));
	writeFileSync(path, '# Configure mcp_servers below\nmodel = "existing"\n');
	run(setup);
	assert.match(readFileSync(path, "utf8"), /\[mcp_servers\.local-studio-use\]/);
});

test("read-only configuration does not prevent other clients or doctor", desktop, t => {
	const { home, install, run, dest } = installer(t);
	const path = join(home, ".codex/config.toml");
	const original = 'model = "existing"\n';
	writeFileSync(path, original, {mode:0o400});
	const output = install(["--mcp"]);
	assert.match(output, /Codex.*could not write/);
	assert.match(output, /Configured Gemini CLI/);
	assert.match(output, /Local Studio Use Doctor/);
	assert.equal(readFileSync(path, "utf8"), original);
	const gemini = join(home, ".gemini/settings.json");
	writeFileSync(gemini, "{}");
	chmodSync(gemini, 0o400);
	const reply = JSON.parse(run([dest, "setup", "--json"], {}, "", 1));
	assert.equal(reply.ok, false);
	assert.equal(reply.skipped.filter(s => s.includes("could not write")).length, 2);
	assert.equal(readFileSync(gemini, "utf8"), "{}");
});

test("signals and bad executables leave the old release active and no staging files", desktop, t => {
	const { home, install, dest } = installer(t);
	install();
	const old = readlinkSync(dest);
	const releases = join(home, ".local/share/local-studio-use");
	for (const [extra, code] of [[{SIGNAL_BUILD:"1"},130],[{BAD_HELPER:"1"},1],[{CLI:"/dev/null"},1]]) {
		install([], extra, code);
		assert.equal(readlinkSync(dest), old);
		assert.equal(readdirSync(releases).length, 1);
	}
});
