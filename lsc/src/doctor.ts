import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findChromiumBinaries } from "./browser.ts";
import { COMMAND_NAME, HANDS_COMMAND, MCP_SERVER_NAME, type ComputerReport, computerReport, handsHowTo, linuxReadiness } from "./computer.ts";
import { banner, c, sym } from "./ui.ts";

const LEGACY_SERVER_NAMES = ["local-studio-computer", "local-studio-browser"] as const;

export interface HarnessEntry {
	name: string;
	configPath: string;
	format: "json" | "toml";
	configured: boolean;
	legacyConfigured: string[];
	exists: boolean;
}

export interface LssReport {
	installed: boolean;
	path: string | null;
	version: string | null;
	serviceUrl: string | null;
	serviceReachable: boolean | null;
}

export interface DoctorResult {
	ok: boolean;
	node: string;
	platform: NodeJS.Platform;
	arch: string;
	computer: ComputerReport;
	readiness?: ReturnType<typeof linuxReadiness>;
	browsers: { name: string; path: string }[];
	lss: LssReport;
	harnesses: HarnessEntry[];
}

function findLssBinary(): string | null {
	const explicit = process.env.LSS_BIN;
	if (explicit && existsSync(explicit)) return explicit;
	const binName = process.platform === "win32" ? "lss.exe" : "lss";
	const local = join(homedir(), ".local", "bin", binName);
	if (existsSync(local)) return local;
	const pathEnv = process.env.PATH ?? "";
	const sep = process.platform === "win32" ? ";" : ":";
	for (const dir of pathEnv.split(sep)) {
		if (!dir) continue;
		const full = join(dir, binName);
		if (existsSync(full)) return full;
	}
	return null;
}

async function lssReport(): Promise<LssReport> {
	const bin = findLssBinary();
	let version: string | null = null;
	if (bin) {
		const res = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 1_500 });
		if (res.status === 0 && res.stdout) version = res.stdout.trim().split(/\r?\n/)[0] || null;
	}
	const serviceUrl =
		process.env.LSU_LSS_URL || process.env.LOCAL_STUDIO_USE_LSS_URL || process.env.LOCAL_STUDIO_BROWSER_LSS_URL || null;
	let serviceReachable: boolean | null = null;
	if (serviceUrl && /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/.test(serviceUrl)) {
		try {
			const resp = await fetch(new URL("/health", serviceUrl), { signal: AbortSignal.timeout(1_500), redirect: "error" });
			serviceReachable = resp.ok;
		} catch {
			serviceReachable = false;
		}
	}
	return { installed: Boolean(bin), path: bin, version, serviceUrl, serviceReachable };
}

function harnessTargets(home = homedir()): { name: string; configPath: string; format: "json" | "toml"; key: string }[] {
	return [
		{ name: "Codex", configPath: join(home, ".codex", "config.toml"), format: "toml", key: "mcp_servers" },
		{ name: "OpenCode", configPath: join(home, ".config", "opencode", "opencode.json"), format: "json", key: "mcp" },
		{ name: "OMP", configPath: join(home, ".omp", "agent", "mcp.json"), format: "json", key: "mcpServers" },
		{ name: "Pi", configPath: join(home, ".pi", "agent", "mcp.json"), format: "json", key: "mcpServers" },
		{ name: "Gemini CLI", configPath: join(home, ".gemini", "settings.json"), format: "json", key: "mcpServers" },
		{ name: "Cursor", configPath: join(home, ".cursor", "mcp.json"), format: "json", key: "mcpServers" },
	];
}

function tomlSectionPattern(name: string): RegExp {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^\\[mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})(?:\\.[^\\]]+)?\\][\\s\\S]*?(?=^\\[|$(?![\\s\\S]))`, "gm");
}

function tomlHasServer(raw: string, name: string): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^\\[mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\]`, "m").test(raw);
}

function tomlHasSubtable(raw: string, name: string): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^\\[mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\.`, "m").test(raw);
}

function tomlSectionBody(raw: string, name: string): string | undefined {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = raw.match(new RegExp(`^\\[mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\]([\\s\\S]*?)(?=^\\[|$(?![\\s\\S]))`, "m"));
	return match?.[1];
}

function tomlSectionDisabled(raw: string, name: string): boolean {
	const body = tomlSectionBody(raw, name);
	if (!body) return false;
	return /^\s*(?:enabled\s*=\s*false|disabled\s*=\s*true)\b/m.test(body);
}

const DEFAULT_LEGACY_BINS = new Set(["lsc", "local-studio-computer-cli", "local-studio-browser"]);

function isDefaultLegacyBinary(cmd: string): boolean {
	const trimmed = cmd.trim();
	const base = trimmed.split(/[\\/]/).pop()?.replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase() ?? "";
	return DEFAULT_LEGACY_BINS.has(base);
}

function tomlIsDefaultLegacy(raw: string, name: string): boolean {
	if (!tomlHasServer(raw, name) || tomlSectionDisabled(raw, name) || tomlHasSubtable(raw, name)) return false;
	const body = tomlSectionBody(raw, name);
	if (!body) return false;
	let command: string | undefined;
	let argsOk = false;
	for (const rawLine of body.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line) continue;
		const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
		if (!kv) return false;
		const [, key, val] = kv;
		if (key === "command") {
			const m = val.match(/^"([^"]+)"$|^'([^']+)'$/);
			if (!m) return false;
			command = m[1] ?? m[2];
		} else if (key === "args") {
			if (!/^\[\s*(?:"mcp"|'mcp')\s*\]$/.test(val)) return false;
			argsOk = true;
		} else if (key === "enabled" && val === "true") {
			continue;
		} else {
			return false;
		}
	}
	return Boolean(command && isDefaultLegacyBinary(command) && argsOk);
}

function jsonEntryDisabled(entry: unknown): boolean {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
	const rec = entry as Record<string, unknown>;
	return rec.disabled === true || rec.enabled === false;
}

function jsonIsDefaultLegacy(entry: unknown, bucketKey: string): boolean {
	if (!entry || typeof entry !== "object" || Array.isArray(entry) || jsonEntryDisabled(entry)) return false;
	const rec = entry as Record<string, unknown>;
	if (bucketKey === "mcp") {
		const allowedKeys = new Set(["type", "command", "enabled"]);
		if (Object.keys(rec).some((k) => !allowedKeys.has(k))) return false;
		if (rec.type !== undefined && rec.type !== "local") return false;
		if (!Array.isArray(rec.command) || rec.command.length !== 2) return false;
		return typeof rec.command[0] === "string" && isDefaultLegacyBinary(rec.command[0]) && rec.command[1] === "mcp";
	}
	const allowedKeys = new Set(["command", "args", "enabled", "disabled"]);
	if (Object.keys(rec).some((k) => !allowedKeys.has(k))) return false;
	if (typeof rec.command !== "string" || !isDefaultLegacyBinary(rec.command)) return false;
	return Array.isArray(rec.args) && rec.args.length === 1 && rec.args[0] === "mcp";
}

function inspectHarness(path: string, format: "json" | "toml"): { configured: boolean; legacyConfigured: string[] } {
	if (!existsSync(path)) return { configured: false, legacyConfigured: [] };
	try {
		const raw = readFileSync(path, "utf8");
		if (format === "toml") {
			const configured = tomlHasServer(raw, MCP_SERVER_NAME);
			const legacyConfigured = LEGACY_SERVER_NAMES.filter((name) => tomlHasServer(raw, name));
			return { configured, legacyConfigured };
		}
		const obj = JSON.parse(raw) as Record<string, Record<string, unknown>>;
		const bucket = obj.mcpServers ?? obj.mcp;
		if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) {
			return { configured: false, legacyConfigured: [] };
		}
		const configured = Object.hasOwn(bucket, MCP_SERVER_NAME);
		const legacyConfigured = LEGACY_SERVER_NAMES.filter((name) => Object.hasOwn(bucket, name));
		return { configured, legacyConfigured };
	} catch {
		return { configured: false, legacyConfigured: [] };
	}
}

export function doctorGrantHint(
	platform: NodeJS.Platform,
	computer: Pick<ComputerReport, "grants" | "missing">,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	if (platform === "linux") return linuxReadiness(computer).message;
	const failedGrants = computer.grants.filter((g) => !g.ok);
	if (!computer.missing.length && !failedGrants.length) return null;
	if (platform === "darwin") {
		const forSsh =
			failedGrants.some((g) => /sshd/i.test(g.text)) || Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
		const onlyScreen = failedGrants.length === 1 && failedGrants[0].name.toLowerCase().includes("screen");
		const onlyA11y = failedGrants.length === 1 && failedGrants[0].name.toLowerCase().includes("accessibility");
		const scope = onlyScreen ? "screen-recording" : onlyA11y ? "accessibility" : "";
		const parts = [COMMAND_NAME, "grant"];
		if (scope) parts.push(scope);
		if (forSsh) parts.push("ssh");
		return `Run '${parts.join(" ")}' to pop up the drag-and-drop icon beside System Settings.`;
	}
	if (computer.missing.length) {
		return `Run '${COMMAND_NAME} grant' to grant OS permissions.`;
	}
	return null;
}

export async function runDoctor(opts: { json?: boolean } = {}): Promise<number> {
	const [computer, browsers, lss] = await Promise.all([computerReport(), Promise.resolve(findChromiumBinaries()), lssReport()]);
	const harnesses: HarnessEntry[] = harnessTargets().map((t) => {
		const state = inspectHarness(t.configPath, t.format);
		return {
			name: t.name,
			configPath: t.configPath,
			format: t.format,
			exists: existsSync(t.configPath),
			configured: state.configured,
			legacyConfigured: state.legacyConfigured,
		};
	});

	const readiness = process.platform === "linux" ? linuxReadiness(computer) : undefined;
	const ok = readiness?.ok ?? Boolean(computer.helper && computer.answered && computer.missing.length === 0);
	const report: DoctorResult = {
		ok,
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		computer,
		readiness,
		browsers,
		lss,
		harnesses,
	};

	if (opts.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return ok ? 0 : 1;
	}

	process.stdout.write(`${banner("Doctor")}\n`);
	process.stdout.write(`  ${sym.ok} Runtime: Node ${report.node} (${report.platform}/${report.arch})\n`);

	if (readiness) {
		if (computer.helper) process.stdout.write(`  Native helper: ${computer.helper}\n`);
		process.stdout.write(`  ${ok ? sym.ok : sym.fail} ${readiness.message}\n`);
	} else if (!computer.helper) {
		process.stdout.write(`  ${sym.fail} Native helper (${HANDS_COMMAND}): not found\n`);
		process.stdout.write(`    ${c.dim(handsHowTo())}\n`);
	} else if (!computer.answered) {
		process.stdout.write(`  ${sym.fail} Native helper: ${computer.helper} (did not answer JSON-RPC)\n`);
	} else {
		process.stdout.write(`  ${sym.ok} Native helper: ${computer.helper}\n`);
		for (const g of computer.grants) {
			const icon = g.ok ? sym.ok : sym.warn;
			const why = g.text ? c.dim(` (${g.text})`) : "";
			process.stdout.write(`    ${icon} ${g.name}${why}\n`);
		}
		const hint = doctorGrantHint(report.platform, computer, process.env);
		if (hint) {
			process.stdout.write(`    ${c.cobalt(hint)}\n`);
		}
	}

	if (browsers.length) {
		process.stdout.write(`  ${sym.ok} Zero-extension browsers (${browsers.length}): ${browsers.map((b) => b.name).join(", ")}\n`);
	} else {
		process.stdout.write(`  ${sym.warn} Zero-extension CDP browsers: none found${readiness ? "" : " (OS computer use still drives Safari/Firefox)"}\n`);
	}

	if (lss.installed) {
		const ver = lss.version ? ` (${lss.version})` : "";
		const svc =
			lss.serviceUrl === null
				? ""
				: lss.serviceReachable
					? `, service reachable at ${lss.serviceUrl}`
					: `, service unreachable at ${lss.serviceUrl}`;
		process.stdout.write(`  ${sym.ok} Local Studio Search (LSS): ${lss.path}${ver}${svc}\n`);
	} else {
		process.stdout.write(`  ${sym.dot} Local Studio Search (LSS): not found on PATH\n`);
	}

	const configured = harnesses.filter((h) => h.configured).map((h) => h.name);
	const legacyOnly = harnesses.filter((h) => !h.configured && h.legacyConfigured.length > 0).map((h) => h.name);
	const detected = harnesses.filter((h) => h.exists).map((h) => h.name);
	if (configured.length) {
		process.stdout.write(`  ${sym.ok} MCP (${MCP_SERVER_NAME}) configured in: ${configured.join(", ")}\n`);
	}
	if (legacyOnly.length) {
		process.stdout.write(`  ${sym.warn} Legacy MCP entry still present in: ${legacyOnly.join(", ")} (run '${COMMAND_NAME} setup' to unify as ${MCP_SERVER_NAME})\n`);
	} else if (!configured.length && detected.length) {
		process.stdout.write(`  ${sym.warn} MCP not yet wired into: ${detected.join(", ")} (run '${COMMAND_NAME} setup')\n`);
	} else if (!configured.length) {
		process.stdout.write(`  ${sym.dot} MCP harnesses: run '${COMMAND_NAME} setup' to register ${MCP_SERVER_NAME}\n`);
	}

	return ok ? 0 : 1;
}

export function runSetup(opts: { json?: boolean; command?: string } = {}): number {
	// A graphical client may have neither Node nor lsu on PATH. Keep each argument separate.
	const source = process.platform === "linux" && !process.versions.bun && opts.command === undefined && process.argv[1];
	const cmd = opts.command ?? (source ? process.execPath : COMMAND_NAME);
	const argsFor = (browserOnly: boolean) => [
		...(source ? [source] : []), "mcp", ...(browserOnly ? ["--tools", "browse"] : []),
	];
	const updated: string[] = [];
	const skipped: string[] = [];
	const failures: string[] = [];
	function save(name: string, path: string, content: string) {
		try {
			writeFileSync(path, content);
			updated.push(`${name} (${path})`);
		} catch (error) {
			if (process.platform !== "linux") throw error;
			const message = name + " (could not write configuration)";
			skipped.push(message);
			failures.push(message);
		}
	}

	for (const target of harnessTargets()) {
		const dir = dirname(target.configPath);
		if (!existsSync(dir)) {
			skipped.push(target.name);
			continue;
		}
		if (target.format === "toml") {
			let raw: string;
			try {
				raw = existsSync(target.configPath) ? readFileSync(target.configPath, "utf8") : "";
			} catch {
				skipped.push(target.name + " (unreadable configuration)");
				continue;
			}
			// Only edit the simple table syntax our legacy migrator understands.
			// Never append a duplicate server or migrate a section with ambiguous boundaries.
			if ([MCP_SERVER_NAME, ...LEGACY_SERVER_NAMES].some(name => tomlHasSubtable(raw, name)) || raw.split(/\r?\n/).some(line => !/^\s*#/.test(line) && (
				/^[^=]*\\/.test(line) ||
				/"""|'''/.test(line) ||
				(/mcp_servers/.test(line) && !/^\[mcp_servers\.(?:[a-zA-Z0-9_-]+|"[a-zA-Z0-9_-]+"|'[a-zA-Z0-9_-]+')(?:\.[a-zA-Z0-9_-]+)*\]\s*(?:#.*)?$/.test(line)) ||
				(/^\s*\[/.test(line) && (!line.startsWith("[") || line.includes("\\")))))) {
				skipped.push(target.name + " (unsupported TOML preserved)");
				continue;
			}
			const hasCurrent = tomlHasServer(raw, MCP_SERVER_NAME);
			const presentLegacy = LEGACY_SERVER_NAMES.filter((name) => tomlHasServer(raw, name));
			const migratableLegacy = presentLegacy.filter((name) => tomlIsDefaultLegacy(raw, name));
			const preservedLegacy = presentLegacy.filter((name) => !tomlIsDefaultLegacy(raw, name));
			if (hasCurrent && !migratableLegacy.length) {
				skipped.push(target.name + " (existing configuration)");
				continue;
			}
			if (!hasCurrent && preservedLegacy.length) {
				skipped.push(target.name + " (existing custom or refused configuration preserved)");
				continue;
			}
			const browserOnly =
				migratableLegacy.length === 1 && migratableLegacy[0] === "local-studio-browser";
			for (const legacy of migratableLegacy) {
				raw = raw.replace(tomlSectionPattern(legacy), "");
			}
			if (!hasCurrent) {
				const args = JSON.stringify(argsFor(browserOnly));
				const block = `\n[mcp_servers.${MCP_SERVER_NAME}]\ncommand = ${JSON.stringify(cmd)}\nargs = ${args}\n`;
				raw = raw.trimEnd() + "\n" + block;
			} else {
				raw = raw.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
			}
			save(target.name, target.configPath, raw);
			continue;
		}

		let obj: Record<string, unknown> = {};
		if (existsSync(target.configPath)) {
			try {
				obj = JSON.parse(readFileSync(target.configPath, "utf8")) as Record<string, unknown>;
			} catch {
				skipped.push(`${target.name} (invalid JSON)`);
				continue;
			}
		} else {
			mkdirSync(dir, { recursive: true });
		}

		if (!obj || typeof obj !== "object" || Array.isArray(obj) ||
			(target.key in obj && (!obj[target.key] || typeof obj[target.key] !== "object" || Array.isArray(obj[target.key])))) {
			skipped.push(target.name + " (existing or unsupported configuration)");
			continue;
		}
		const bucket = (obj[target.key] && typeof obj[target.key] === "object" ? obj[target.key] : {}) as Record<string, unknown>;
		const hasCurrent = Object.hasOwn(bucket, MCP_SERVER_NAME);
		const presentLegacy = LEGACY_SERVER_NAMES.filter((name) => Object.hasOwn(bucket, name));
		const migratableLegacy = presentLegacy.filter((name) => jsonIsDefaultLegacy(bucket[name], target.key));
		const preservedLegacy = presentLegacy.filter((name) => !jsonIsDefaultLegacy(bucket[name], target.key));
		if (hasCurrent && !migratableLegacy.length) {
			skipped.push(target.name + " (existing configuration)");
			continue;
		}
		if (!hasCurrent && preservedLegacy.length) {
			skipped.push(target.name + " (existing custom or refused configuration preserved)");
			continue;
		}
		const browserOnly =
			migratableLegacy.length === 1 && migratableLegacy[0] === "local-studio-browser";
		for (const legacy of migratableLegacy) {
			delete bucket[legacy];
		}
		if (!hasCurrent) {
			const mcpArgs = argsFor(browserOnly);
			if (target.key === "mcp") {
				bucket[MCP_SERVER_NAME] = {
					type: "local",
					command: [cmd, ...mcpArgs],
					enabled: true,
				};
			} else {
				bucket[MCP_SERVER_NAME] = {
					command: cmd,
					args: mcpArgs,
				};
			}
		}
		obj[target.key] = bucket;

		save(target.name, target.configPath, `${JSON.stringify(obj, null, 2)}\n`);
	}

	if (opts.json) {
		process.stdout.write(`${JSON.stringify({ ok: !failures.length, updated, skipped }, null, 2)}\n`);
		return failures.length ? 1 : 0;
	}

	process.stdout.write(`${banner("Setup")}\n`);
	if (updated.length) {
		for (const u of updated) process.stdout.write(`  ${sym.ok} Configured ${u}\n`);
	} else {
		process.stdout.write(`  ${sym.dot} No harness config directories updated.\n`);
	}
	for (const failure of failures) process.stdout.write(`  ${sym.warn} ${failure}\n`);
	return failures.length ? 1 : 0;
}
