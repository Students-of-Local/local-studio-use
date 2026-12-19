import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findChromiumBinaries } from "./browser.ts";
import { COMMAND_NAME, HANDS_COMMAND, type ComputerReport, computerReport, handsHowTo } from "./computer.ts";
import { banner, c, sym } from "./ui.ts";

export interface HarnessEntry {
	name: string;
	configPath: string;
	format: "json" | "toml";
	configured: boolean;
	exists: boolean;
}

export interface DoctorResult {
	ok: boolean;
	node: string;
	platform: NodeJS.Platform;
	arch: string;
	computer: ComputerReport;
	browsers: { name: string; path: string }[];
	harnesses: HarnessEntry[];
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

function isConfigured(path: string, format: "json" | "toml"): boolean {
	if (!existsSync(path)) return false;
	try {
		const raw = readFileSync(path, "utf8");
		if (format === "toml") {
			return /\[mcp_servers\.["']?local-studio-computer["']?\]/.test(raw);
		}
		const obj = JSON.parse(raw) as Record<string, Record<string, unknown>>;
		return Boolean(obj.mcpServers?.["local-studio-computer"] || obj.mcp?.["local-studio-computer"]);
	} catch {
		return false;
	}
}

export async function runDoctor(opts: { json?: boolean } = {}): Promise<number> {
	const [computer, browsers] = await Promise.all([computerReport(), Promise.resolve(findChromiumBinaries())]);
	const harnesses: HarnessEntry[] = harnessTargets().map((t) => ({
		name: t.name,
		configPath: t.configPath,
		format: t.format,
		exists: existsSync(t.configPath),
		configured: isConfigured(t.configPath, t.format),
	}));

	const ok = Boolean(computer.helper && computer.answered && computer.missing.length === 0);
	const report: DoctorResult = {
		ok,
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		computer,
		browsers,
		harnesses,
	};

	if (opts.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return ok ? 0 : 1;
	}

	process.stdout.write(`${banner("Doctor")}\n`);
	process.stdout.write(`  ${sym.ok} Runtime: Node ${report.node} (${report.platform}/${report.arch})\n`);

	if (!computer.helper) {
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
		if (computer.missing.length) {
			process.stdout.write(`    ${c.cobalt(`Run '${COMMAND_NAME} grant' to grant OS permissions.`)}\n`);
		}
	}

	if (browsers.length) {
		process.stdout.write(`  ${sym.ok} Zero-extension browsers (${browsers.length}): ${browsers.map((b) => b.name).join(", ")}\n`);
	} else {
		process.stdout.write(`  ${sym.warn} Zero-extension CDP browsers: none found (OS computer use still drives Safari/Firefox)\n`);
	}

	const configured = harnesses.filter((h) => h.configured).map((h) => h.name);
	const detected = harnesses.filter((h) => h.exists).map((h) => h.name);
	if (configured.length) {
		process.stdout.write(`  ${sym.ok} MCP configured in: ${configured.join(", ")}\n`);
	} else if (detected.length) {
		process.stdout.write(`  ${sym.warn} MCP not yet wired into: ${detected.join(", ")} (run '${COMMAND_NAME} setup')\n`);
	} else {
		process.stdout.write(`  ${sym.dot} MCP harnesses: run '${COMMAND_NAME} setup' to register local-studio-computer\n`);
	}

	return ok ? 0 : 1;
}

export function runSetup(opts: { json?: boolean; command?: string } = {}): number {
	const cmd = opts.command ?? COMMAND_NAME;
	const updated: string[] = [];
	const skipped: string[] = [];

	for (const target of harnessTargets()) {
		const dir = dirname(target.configPath);
		if (!existsSync(dir)) {
			skipped.push(target.name);
			continue;
		}
		if (target.format === "toml") {
			let raw = existsSync(target.configPath) ? readFileSync(target.configPath, "utf8") : "";
			const block = `\n[mcp_servers.local-studio-computer]\ncommand = ${JSON.stringify(cmd)}\nargs = ["mcp"]\n`;
			if (raw.includes("local-studio-computer")) {
				skipped.push(target.name + " (existing configuration)");
				continue;
			}
			raw = raw.trimEnd() + "\n" + block;
			writeFileSync(target.configPath, raw);
			updated.push(`${target.name} (${target.configPath})`);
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
			(target.key in obj && (!obj[target.key] || typeof obj[target.key] !== "object" || Array.isArray(obj[target.key]) ||
			"local-studio-computer" in (obj[target.key] as object)))) {
			skipped.push(target.name + " (existing or unsupported configuration)");
			continue;
		}
		if (target.key === "mcp") {
			const mcp = (obj.mcp && typeof obj.mcp === "object" ? obj.mcp : {}) as Record<string, unknown>;
			mcp["local-studio-computer"] = {
				type: "local",
				command: [cmd, "mcp"],
				enabled: true,
			};
			obj.mcp = mcp;
		} else {
			const servers = (obj[target.key] && typeof obj[target.key] === "object" ? obj[target.key] : {}) as Record<string, unknown>;
			servers["local-studio-computer"] = {
				command: cmd,
				args: ["mcp"],
			};
			obj[target.key] = servers;
		}

		writeFileSync(target.configPath, `${JSON.stringify(obj, null, 2)}\n`);
		updated.push(`${target.name} (${target.configPath})`);
	}

	if (opts.json) {
		process.stdout.write(`${JSON.stringify({ ok: true, updated, skipped }, null, 2)}\n`);
		return 0;
	}

	process.stdout.write(`${banner("Setup")}\n`);
	if (updated.length) {
		for (const u of updated) process.stdout.write(`  ${sym.ok} Configured ${u}\n`);
	} else {
		process.stdout.write(`  ${sym.dot} No harness config directories found yet.\n`);
	}
	return 0;
}
