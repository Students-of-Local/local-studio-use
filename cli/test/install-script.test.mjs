import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const installSh = join(repoRoot, "install.sh");
const installPs1 = join(repoRoot, "install.ps1");
const scratch = mkdtempSync(join(tmpdir(), "local-studio-install-script-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const tag = `${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;

test("install.sh passes POSIX sh syntax check and install.ps1 exists", { skip: process.platform === "win32" }, () => {
	const r = spawnSync("sh", ["-n", installSh], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(existsSync(installPs1));
	const ps1 = readFileSync(installPs1, "utf8");
	assert.match(ps1, /SHA256SUMS/);
	assert.match(ps1, /Get-FileHash/);
});

test("install.sh --release verifies SHA256SUMS, rejects tampered archives, and invokes install + setup", { skip: process.platform === "win32" }, () => {
	const dir = join(scratch, "rel");
	const top = `local-studio-browser-9.9.9-${tag}`;
	const stage = join(dir, "stage", top);
	mkdirSync(join(stage, "extension"), { recursive: true });
	const home = join(scratch, "home");
	mkdirSync(join(home, ".local", "bin"), { recursive: true });
	const logFile = join(scratch, "invocations.log");
	const stub = `#!/bin/sh
echo "ran: $*" >> "${logFile}"
if [ "$1" = "install" ]; then
  mkdir -p "$HOME/.local/bin"
  cp "$0" "$HOME/.local/bin/local-studio-browser"
  chmod +x "$HOME/.local/bin/local-studio-browser"
fi
exit 0
`;
	writeFileSync(join(stage, "local-studio-browser"), stub);
	chmodSync(join(stage, "local-studio-browser"), 0o755);
	const archive = `${top}.tar.gz`;
	const tar = spawnSync("tar", ["-czf", join(dir, archive), "-C", join(dir, "stage"), top], { encoding: "utf8" });
	assert.equal(tar.status, 0, tar.stderr);
	rmSync(join(dir, "stage"), { recursive: true, force: true });
	const sha = createHash("sha256").update(readFileSync(join(dir, archive))).digest("hex");
	writeFileSync(join(dir, "SHA256SUMS"), `${sha}  ${archive}\n`);

	// Valid archive runs install --release and setup --agents --yes.
	const ok = spawnSync("sh", [installSh, "--release", dir, "--skip-attestation"], {
		encoding: "utf8",
		env: { ...process.env, HOME: home, XDG_DATA_HOME: join(home, ".local", "share") },
	});
	assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
	const log = readFileSync(logFile, "utf8");
	assert.match(log, /ran: install --release .* --skip-attestation/);
	assert.match(log, /ran: setup --agents --yes/);

	// Tampered SHA256SUMS is rejected before anything is extracted or run.
	writeFileSync(logFile, "");
	writeFileSync(join(dir, "SHA256SUMS"), `${"0".repeat(64)}  ${archive}\n`);
	const bad = spawnSync("sh", [installSh, "--release", dir, "--skip-attestation"], {
		encoding: "utf8",
		env: { ...process.env, HOME: home, XDG_DATA_HOME: join(home, ".local", "share") },
	});
	assert.notEqual(bad.status, 0);
	assert.match(bad.stderr, /SHA-256 mismatch/);
	assert.equal(readFileSync(logFile, "utf8"), "", "tampered archive must never run");
});
