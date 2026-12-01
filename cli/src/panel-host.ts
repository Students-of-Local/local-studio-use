/**
 * `local-studio-browser panel host`: the sections a host app writes into the side panel and its Settings layout
 * (docs/host-contract.md, rules 14 to 19). `<config dir>/host-panel.json` keeps one entry per host, with the time each
 * was set. Every input passes `checkHostPanel` (src/host-panel/model.ts) before anything is written: a malformed field,
 * or a frame that isn't loopback http, exits 2 and saves nothing.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkHostPanel, type DrawsLink, type HostPanelEntry, isHostId, type PanelIssue } from "../../src/host-panel/model.ts";
import { parseLink } from "../../src/links/parse.ts";
import type { Check } from "./doctor.ts";
import { withFileLock, writeJsonPrivate } from "./files.ts";
import { configDir } from "./oauth.ts";
import { COMMAND_NAME } from "./self.ts";
import { sym } from "./ui.ts";

export const hostPanelFile = () => join(configDir(), "host-panel.json");

/**
 * A card's `localstudio:` action must be a link the panel's parser draws as a button, and never a shortcut: a card's
 * action runs no commands (rule 18).
 */
export const panelDrawsLink: DrawsLink = (open) => {
	const link = parseLink(open);
	return link !== undefined && link.kind !== "shortcut";
};

export const PANEL_USAGE = `Usage: ${COMMAND_NAME} panel host [--json] | panel host set --host <id> (--file <path> | --stdin) [--json] | panel host clear --host <id> [--json]`;

export interface SavedHostPanels {
	hosts: HostPanelEntry[];
	/** Why the file could not be read; the panel then draws no host sections. */
	problem?: string;
}

/** The raw entries in the file. A missing file is no hosts; an unreadable one is no hosts and a problem. */
function readRaw(): { hosts: unknown[]; problem?: string } {
	if (!existsSync(hostPanelFile())) return { hosts: [] };
	try {
		const raw = JSON.parse(readFileSync(hostPanelFile(), "utf8")) as { hosts?: unknown };
		if (!Array.isArray(raw?.hosts)) return { hosts: [], problem: `${hostPanelFile()} has no "hosts" list` };
		return { hosts: raw.hosts };
	} catch (err) {
		return { hosts: [], problem: `${hostPanelFile()} is not readable JSON: ${err instanceof Error ? err.message : String(err)}` };
	}
}

/** Every host's checked entry, with what was refused or ignored in each (a hand-edited file can hold either). */
export function loadHostPanels(): SavedHostPanels & { issues: Array<{ host: string; refused: PanelIssue[]; ignored: PanelIssue[] }> } {
	const { hosts, problem } = readRaw();
	const entries: HostPanelEntry[] = [];
	const issues: Array<{ host: string; refused: PanelIssue[]; ignored: PanelIssue[] }> = [];
	const seen = new Set<string>();
	for (const raw of hosts) {
		const host = (raw as { host?: unknown } | null)?.host;
		if (!isHostId(host) || seen.has(host)) {
			issues.push({ host: String(host), refused: [{ field: "host", message: "missing, malformed or listed twice" }], ignored: [] });
			continue;
		}
		seen.add(host);
		const { entry, refused, ignored } = checkHostPanel(raw, host, panelDrawsLink);
		entries.push(entry);
		if (refused.length || ignored.length) issues.push({ host, refused, ignored });
	}
	return { hosts: entries, ...(problem ? { problem } : {}), issues };
}

export class PanelInputError extends Error {
	constructor(
		message: string,
		readonly refused: PanelIssue[] = [],
	) {
		super(message);
	}
}

/**
 * Save one host's entry in place of its old one. Throws PanelInputError, and writes nothing, on any refused field.
 * The read and write run under the file's lock, so two hosts setting at once both land (rule 5).
 */
export function setHostPanel(host: string, input: unknown, now = new Date()): { entry: HostPanelEntry; ignored: PanelIssue[] } {
	const { entry, refused, ignored } = checkHostPanel(input, host, panelDrawsLink);
	if (refused.length) throw new PanelInputError(refused.map((r) => `${r.field} ${r.message}`).join("; "), refused);
	const saved: HostPanelEntry = { ...entry, setAt: now.toISOString() };
	withFileLock(hostPanelFile(), () => {
		const others = readRaw().hosts.filter((h) => (h as { host?: unknown } | null)?.host !== host);
		writeJsonPrivate(hostPanelFile(), { hosts: [...others, saved] });
	});
	return { entry: saved, ignored };
}

/** Remove one host's entry, and the file when it was the last, under the file's lock. True when there was one. */
export function clearHostPanel(host: string): boolean {
	return withFileLock(hostPanelFile(), () => {
		const all = readRaw().hosts;
		const others = all.filter((h) => (h as { host?: unknown } | null)?.host !== host);
		if (others.length === all.length) return false;
		if (others.length) writeJsonPrivate(hostPanelFile(), { hosts: others });
		else rmSync(hostPanelFile(), { force: true });
		return true;
	});
}

/** `doctor`'s rows: nothing without a file; a warning per unreadable file, refused part or ignored id (rules 15 and 16). */
export function hostPanelChecks(): Check[] {
	if (!existsSync(hostPanelFile())) return [];
	const { hosts, problem, issues } = loadHostPanels();
	if (problem) return [{ id: "host-panel", status: "warn", label: "Host panel: the file can't be read, so no host sections are drawn", detail: problem }];
	const checks: Check[] = issues.flatMap(({ host, refused, ignored }) => [
		...refused.map((r, i): Check => ({ id: `host-panel:${host}:refused:${i}`, status: "warn", label: `Host panel (${host}): ${r.field} ${r.message}; not drawn`, detail: hostPanelFile() })),
		...ignored.map((r, i): Check => ({ id: `host-panel:${host}:ignored:${i}`, status: "warn", label: `Host panel (${host}): ${r.field}: ${r.message}; ignored`, detail: hostPanelFile() })),
	]);
	return checks.length ? checks : [{ id: "host-panel", status: "ok", label: `Host panel: ${hosts.map((h) => h.host).join(", ") || "no hosts"}` }];
}

export interface PanelArgs {
	positional: string[];
	host?: string;
	file?: string;
	stdin: boolean;
	json: boolean;
}

/**
 * Run `panel host [set|clear]`. Returns the exit code: 0 done, 1 nothing to clear, 2 a usage error or a refused input
 * (nothing saved). `readStdin` is the whole of standard input.
 */
export function runPanel(args: PanelArgs, readStdin: () => string = () => readFileSync(0, "utf8")): number {
	const out = (value: unknown) => console.log(JSON.stringify(value));
	const usage = (message: string) => {
		if (args.json) out({ error: message });
		else console.error(`${sym.fail} ${message}\n${PANEL_USAGE}`);
		return 2;
	};
	const [area, action] = args.positional;
	if (area !== "host") return usage(area ? `Unknown panel command "${area}".` : "Name what to change: panel host.");
	if (action === undefined) {
		if (args.host || args.file || args.stdin) return usage("--host, --file and --stdin go with set or clear.");
		const { hosts, problem } = loadHostPanels();
		if (args.json) out({ hosts, ...(problem ? { problem } : {}) });
		else {
			if (problem) console.log(`${sym.warn} ${problem}`);
			if (!hosts.length) console.log(`${sym.dot} No host has panel sections.`);
			for (const h of hosts) {
				const hidden = h.settings.hide.length ? `; hides ${h.settings.hide.join(", ")}` : "";
				console.log(`${sym.ok} ${h.host}${h.label ? ` (${h.label})` : ""}: ${h.sections.map((s) => s.title).join(", ") || "no sections"}${hidden}`);
			}
		}
		return 0;
	}
	if (action !== "set" && action !== "clear") return usage(`Unknown action "${action}": use set or clear.`);
	if (!isHostId(args.host)) return usage("--host must be an id of 1 to 40 characters: a-z, 0-9 and -.");
	if (action === "clear") {
		if (args.file || args.stdin) return usage("clear takes only --host.");
		const removed = clearHostPanel(args.host);
		if (args.json) out({ host: args.host, removed });
		else console.log(removed ? `${sym.ok} Removed ${args.host}'s panel sections.` : `${sym.dot} ${args.host} had no panel sections.`);
		return removed ? 0 : 1;
	}
	if (Boolean(args.file) === args.stdin) return usage("Give the input with --file <path> or --stdin, one of them.");
	let input: unknown;
	try {
		input = JSON.parse(args.file ? readFileSync(args.file, "utf8") : readStdin());
	} catch (err) {
		return usage(`The input is not readable JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
	try {
		const { entry, ignored } = setHostPanel(args.host, input);
		if (args.json) out({ host: entry.host, saved: true, sections: entry.sections.map((s) => s.id), ignored });
		else {
			console.log(`${sym.ok} Saved ${entry.host}'s panel: ${entry.sections.length} section${entry.sections.length === 1 ? "" : "s"}.`);
			for (const i of ignored) console.log(`${sym.warn} Ignored ${i.field}: ${i.message}.`);
		}
		return 0;
	} catch (err) {
		if (!(err instanceof PanelInputError)) throw err;
		if (args.json) out({ host: args.host, saved: false, refused: err.refused });
		else for (const r of err.refused) console.error(`${sym.fail} ${r.field} ${r.message}. Nothing was saved.`);
		return 2;
	}
}
