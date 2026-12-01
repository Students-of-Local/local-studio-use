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

/** The lines of one job under jobs:, up to the next job. */
function job(name) {
	const lines = block("jobs").split("\n");
	const start = lines.findIndex((l) => l === `  ${name}:`);
	if (start < 0) return "";
	const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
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
	assert.doesNotMatch(code, /wc -l/);
	assert.match(code, /test "\$\(cut -d' ' -f3 SHA256SUMS\)" = "\$expected"/);
	const expected = code.match(/expected="([^"]+)"/);
	assert.ok(expected, "no list of expected file names");
	assert.deepEqual(
		expected[1].split("\n").map((l) => l.trim()),
		["darwin-arm64.tar.gz", "extension.zip", "linux-arm64.tar.gz", "linux-x64.tar.gz"].map(
			(n) => `local-studio-browser-$version-${n}`,
		),
	);
});

test("it releases only a commit on main, tagged in this repository, and builds that commit", () => {
	const tag = job("tag");
	assert.match(tag, /^ {10}fetch-depth: 0$/m);
	assert.match(tag, /sha=\$\(git rev-parse "refs\/tags\/\$TAG\^\{commit\}"\)/);
	assert.match(tag, /if ! git merge-base --is-ancestor "\$sha" origin\/main; then\n\s+echo "::error::[^\n]*\n\s+exit 1/);
	assert.match(tag, /sed -n [^\n]*RELEASE_REPO[^\n]* src\/release-source\.ts\)/);
	assert.match(tag, /if \[ "\$repo" != "\$GITHUB_REPOSITORY" \]; then\n\s+echo "::error::[^\n]*\n\s+exit 1/);
	// install --release checks --source-ref refs/tags/browser-v<version>, so a run from main or a branch must stop here.
	assert.match(tag, /if \[ "\$GITHUB_REF" != "refs\/tags\/\$TAG" \]; then\n\s+echo "::error::[^\n]*\n\s+exit 1/);
	assert.doesNotMatch(code, /refs\/heads\//);
	const refs = [...code.matchAll(/^\s+ref: (.+)$/gm)].map((m) => m[1]);
	assert.deepEqual(refs, ["refs/tags/${{ inputs.tag || github.ref_name }}", ...Array(3).fill("${{ needs.tag.outputs.sha }}")]);
});

test("a tag with a suffix is a pre-release, a plain x.y.z tag a normal release", () => {
	const re = new RegExp(job("tag").match(/\[\[ "\$TAG" =~ (\S+) \]\]/)[1]);
	for (const t of ["browser-v1.5.0", "browser-v1.5.0-rc.1", "browser-v10.0.12-beta2"]) assert.match(t, re);
	for (const t of ["browser-v1.5", "browser-v1.5.0rc1", "browser-v1.5.0-", "v1.5.0", "browser-v1.5.0-a b"])
		assert.doesNotMatch(t, re);
	assert.match(code, /prerelease=false\n\s+case "\$\{TAG#browser-v\}" in \*-\*\) prerelease=true ;; esac/);
	assert.match(code, /gh release create "\$TAG" --verify-tag --prerelease="\$prerelease" /);
	assert.match(code, /version="\$\{version%%-\*\}"/);
});

test("the helpers are executable in every archive", () => {
	const chmod = job("package").match(/chmod 755 ([^\n]+(?:\\\n[^\n]+)*)\n\s+node scripts\/package-release\.mjs/);
	assert.ok(chmod, "no chmod 755 on the downloaded helpers before package-release.mjs");
	for (const target of ["darwin-arm64", "linux-x64", "linux-arm64"])
		assert.ok(chmod[1].includes(`"$hands/${target}/local-studio-computer"`), target);
	const pkg = readFileSync(join(root, "scripts", "package-release.mjs"), "utf8");
	assert.match(pkg, /copyFileSync\(hands\.get\(target\), helper\);\n\s+chmodSync\(helper, 0o755\);/);
});

test("the aarch64 helper links with rust-lld, as browser-hands-linux.yml builds it", () => {
	const cargo = readFileSync(join(root, "hands", "linux", ".cargo", "config.toml"), "utf8");
	assert.match(cargo, /^\[target\.aarch64-unknown-linux-musl\]\nlinker = "rust-lld"$/m);
	assert.match(job("hands-linux"), /working-directory: hands\/linux\n\s+run: \|\n(?:.*\n)*?\s+cargo build --locked --release --target aarch64-unknown-linux-musl/);
});

test("it attests every artifact, with the permissions that takes only on the publish job", () => {
	const attest = code.match(/uses: actions\/attest-build-provenance@[0-9a-f]{40}\n\s+with:\n\s+subject-path: \|\n((?:\s+\S+\n)+)/);
	assert.ok(attest, "no SHA-pinned actions/attest-build-provenance step with a subject-path list");
	const subjects = attest[1].trim().split(/\s+/);
	for (const s of ["release/local-studio-browser-*.tar.gz", "release/local-studio-browser-*.zip", "release/SHA256SUMS"])
		assert.ok(subjects.includes(s), `${s} is not attested`);
	assert.match(block("permissions"), /^ {2}contents: read$/m);
	assert.equal(code.match(/id-token: write/g)?.length, 1);
	assert.equal(code.match(/attestations: write/g)?.length, 1);
	assert.equal(code.match(/contents: write/g)?.length, 1);
	const publish = job("publish");
	for (const p of ["contents: write", "id-token: write", "attestations: write"]) assert.ok(publish.includes(p), p);
	assert.match(job("package"), /^ {4}permissions:\n {6}contents: read$/m);
});

test("the publish job runs no repository code and installs nothing", () => {
	const publish = job("publish");
	assert.ok(publish, "no publish job");
	assert.match(publish, /^ {4}needs: \[tag, package\]$/m);
	const uses = [...publish.matchAll(/uses: ([\w.-]+\/[\w.-]+)@/g)].map((m) => m[1]);
	assert.deepEqual(uses, ["actions/download-artifact", "actions/attest-build-provenance"]);
	assert.doesNotMatch(publish, /\b(node|npm|npx|bun|cargo)\b|\.\/scripts|scripts\/|setup-/);
	assert.match(job("package"), /uses: actions\/upload-artifact@[0-9a-f]{40}\n\s+with:\n\s+name: release\n\s+path: release\//);
});

test("every action is pinned by its full commit SHA", () => {
	const uses = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
	assert.ok(uses.length > 0);
	for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
});
