// The release workflow is what `install --release` trusts: cli/src/release.ts asks gh whether each artifact was attested by
// RELEASE_REPO's .github/workflows/browser-release.yml. This checks, as text, that the file is there, runs only on a
// browser-v* tag or by hand, builds every archive this helper installs, attests them, and pins every action by SHA.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RELEASE_REPO, RELEASE_TAG_PREFIX } from "../../src/release-source.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const file = join(root, ".github", "workflows", "browser-release.yml");
const text = existsSync(file) ? readFileSync(file, "utf8") : "";
// The workflow without its comments, so a word in a comment never passes or fails a check.
const code = text
	.split("\n")
	.filter((line) => !/^\s*#/.test(line))
	.map((line) => line.replace(/\s+#.*$/, ""))
	.join("\n");

/** The lines of a top-level key's block, up to the next top-level key. */
function block(key) {
	const lines = code.split("\n");
	const start = lines.findIndex((l) => l === `${key}:`);
	if (start < 0) return "";
	const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
	return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

test("releases come from this repository's browser-release.yml", () => {
	assert.equal(RELEASE_REPO, "Students-of-Local/local-studio-use");
	assert.equal(RELEASE_TAG_PREFIX, "browser-v");
	assert.ok(existsSync(file), ".github/workflows/browser-release.yml is missing");
	const release = readFileSync(join(root, "cli", "src", "release.ts"), "utf8");
	assert.match(release, /const workflow = `\$\{RELEASE_REPO\}\/\.github\/workflows\/browser-release\.yml`;/);
});

test("it runs only on a pushed browser-v* tag or by hand, never on a pull request or a branch", () => {
	const on = block("on");
	const triggers = on
		.split("\n")
		.filter((l) => /^ {2}\S/.test(l))
		.map((l) => l.trim().replace(/:.*$/, ""));
	assert.deepEqual(triggers, ["push", "workflow_dispatch"]);
	assert.match(on, /^ {4}tags: \["browser-v\*"\]$/m);
	assert.doesNotMatch(on, /branches|pull_request|schedule|workflow_run/);
	assert.doesNotMatch(code, /pull_request/);
});

test("it builds every archive install --release looks for, with SHA256SUMS", () => {
	// platformTag() in cli/src/release.ts: process.platform and process.arch, joined by a hyphen.
	const pkg = code.match(/node scripts\/package-release\.mjs [^\n]*--targets (\S+)/);
	assert.ok(pkg, "no package-release.mjs step with --targets");
	assert.deepEqual(pkg[1].split(",").sort(), ["darwin-arm64", "linux-arm64", "linux-x64"]);
	for (const target of ["darwin-arm64", "linux-x64", "linux-arm64"])
		assert.match(code, new RegExp(`--hands "${target}=`), `${target} archive carries no computer-use helper`);
	assert.match(code, /sha256sum -c SHA256SUMS/);
	assert.match(code, /gh release upload "\$TAG" release\/local-studio-browser-\* release\/SHA256SUMS/);
	assert.match(code, /gh release create "\$TAG" --verify-tag --prerelease /);
});

test("it attests every artifact, with the permissions that takes only on the release job", () => {
	const attest = code.match(/uses: actions\/attest-build-provenance@[0-9a-f]{40}\n\s+with:\n\s+subject-path: \|\n((?:\s+\S+\n)+)/);
	assert.ok(attest, "no SHA-pinned actions/attest-build-provenance step with a subject-path list");
	const subjects = attest[1].trim().split(/\s+/);
	for (const s of ["release/local-studio-browser-*.tar.gz", "release/local-studio-browser-*.zip", "release/SHA256SUMS"])
		assert.ok(subjects.includes(s), `${s} is not attested`);
	assert.match(block("permissions"), /^ {2}contents: read$/m);
	assert.equal(code.match(/id-token: write/g)?.length, 1);
	assert.equal(code.match(/attestations: write/g)?.length, 1);
	assert.equal(code.match(/contents: write/g)?.length, 1);
});

test("every action is pinned by its full commit SHA", () => {
	const uses = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
	assert.ok(uses.length > 0);
	for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
});
