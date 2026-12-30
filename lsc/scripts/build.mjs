import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(root, "..");
const outDir = process.env.LSC_CLI_OUT_DIR || join(root, "dist");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

let commit = "unknown";
try {
	commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
} catch {
	// Outside git checkout
}

const info = { version: pkg.version ?? "2.0.0", commit, builtAt: new Date().toISOString() };
const compiled = process.env.LSC_CLI_COMPILED === "1" || process.env.LOCAL_STUDIO_BROWSER_CLI_COMPILED === "1";


mkdirSync(outDir, { recursive: true });

// Embed the browser program separately so the bookmark also works with a compiled CLI.
const mark = readFileSync(join(repoRoot, "docs/brand/mark.svg"), "utf8").trim();
const panel = await build({
	entryPoints: [join(root, "src/page-panel.js")],
	target: "es2022", bundle: true, minify: true, write: false,
	define: { __MARK_PATH__: JSON.stringify(mark.match(/ d="([^"]+)"/)[1]) },
});
const bookmark = "javascript:void%20" + encodeURIComponent(panel.outputFiles[0].text.trim().replace(/;$/, ""));

await build({
	absWorkingDir: root,
	entryPoints: { index: join(root, "src/index.ts") },
	bundle: true,
	platform: "node",
	target: ["node20"],
	format: "esm",
	outdir: outDir,
	banner: {
		js: "#!/usr/bin/env node\nimport { createRequire as __lscCreateRequire } from 'node:module'; const require = __lscCreateRequire(import.meta.url);",
	},
	packages: "bundle",
	sourcemap: !compiled,
	minify: compiled,
	legalComments: "none",
	define: { __LSC_BUILD__: JSON.stringify(info), __BOOKMARK__: JSON.stringify(bookmark), __MARK__: JSON.stringify(mark) },
	logLevel: "info",
});

chmodSync(join(outDir, "index.js"), 0o755);
writeFileSync(join(outDir, "build-info.json"), `${JSON.stringify(info, null, "\t")}\n`);
