/**
 * `local-studio-browser theme host`: a host (the Local Studio app, the localstudio plugin) sets the panel's theme
 * (docs/host-contract.md, rules 7, 8, 11 to 13). `host-theme.json` in the config dir keeps one entry per host with the
 * time it was set; the newest applies. The checks and repairs are src/appearance/host-theme.ts, which the panel shares.
 */

import { existsSync, type FSWatcher, mkdirSync, readFileSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import {
	checkHostTheme,
	HostThemeError,
	isHostId,
	type HostThemeEntry,
	type HostThemeRepair,
	newestHostTheme,
	parseHostThemeFile,
} from "../../src/appearance/host-theme.ts";
import type { HostThemeMessage } from "../../src/bridge/protocol.ts";
import type { Check } from "./doctor.ts";
import { configDir, withFileLock, writeJsonPrivate } from "./files.ts";
import { COMMAND_NAME } from "./self.ts";

export const hostThemeFile = () => join(configDir(), "host-theme.json");

export interface HostThemes {
	entries: HostThemeEntry[];
	/** Why the file, or an entry in it, can't be used. Absent when the file is missing or every entry is good. */
	problem?: string;
}

/** The saved host themes. A missing file is none; an unreadable one is none with the problem named (rule 13). */
export function loadHostThemes(): HostThemes {
	const file = hostThemeFile();
	if (!existsSync(file)) return { entries: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		return { entries: [], problem: `${file} is not JSON (${err instanceof Error ? err.message : String(err)})` };
	}
	const { entries, problems } = parseHostThemeFile(raw);
	return problems.length ? { entries, problem: `${file}: ${problems.join("; ")}` } : { entries };
}

/** Save one host's theme, replacing its earlier one. Throws HostThemeError naming the field; nothing is written then. */
export function setHostTheme(raw: unknown, host: unknown, label: unknown, now = new Date()): { entry: HostThemeEntry; repairs: HostThemeRepair[] } {
	const { theme, repairs } = checkHostTheme(raw, { host, label });
	const entry: HostThemeEntry = { ...theme, setAt: now.toISOString() };
	withFileLock(hostThemeFile(), () => {
		// An unreadable file holds nothing usable: this set starts it again.
		const others = loadHostThemes().entries.filter((e) => e.host !== theme.host);
		writeJsonPrivate(hostThemeFile(), { hosts: [...others, entry] });
	});
	return { entry, repairs };
}

/** Remove one host's theme and only that one (rule 11). True when it had one. */
export function clearHostTheme(host: string): boolean {
	return withFileLock(hostThemeFile(), () => {
		const { entries } = loadHostThemes();
		const rest = entries.filter((e) => e.host !== host);
		if (rest.length === entries.length) return false;
		if (rest.length) writeJsonPrivate(hostThemeFile(), { hosts: rest });
		else rmSync(hostThemeFile(), { force: true });
		return true;
	});
}

/** `doctor`'s row: nothing when no host set a theme, a warning naming the file when it can't be read (rule 13). */
export function hostThemeCheck(): Check | undefined {
	const { entries, problem } = loadHostThemes();
	if (problem)
		return {
			id: "host-theme",
			status: "warn",
			label: "Host theme file can't be used; the panel draws its own colors",
			detail: problem,
			fix: `Set the theme again from the host (${COMMAND_NAME} theme host set replaces the file)`,
		};
	const active = newestHostTheme(entries);
	return active ? { id: "host-theme", status: "ok", label: `Panel follows ${active.label}'s theme (${active.host})` } : undefined;
}

/** What the native host tells the extension: the host theme that applies, or null (rule 10). */
export function hostThemeMessage(): HostThemeMessage {
	return { type: "host-theme", theme: newestHostTheme(loadHostThemes().entries) ?? null };
}

/**
 * Watch host-theme.json and send the extension the theme that applies each time it changes, so an open panel follows
 * within a second (rule 10). The folder is watched, not the file: `set` replaces the file by rename. Returns a stop.
 */
export function watchHostTheme(send: (message: HostThemeMessage) => void, settleMs = 50): () => void {
	let last = JSON.stringify(hostThemeMessage());
	let timer: ReturnType<typeof setTimeout> | undefined;
	const check = () => {
		const message = hostThemeMessage();
		const key = JSON.stringify(message);
		if (key === last) return;
		last = key;
		send(message);
	};
	let watcher: FSWatcher;
	try {
		mkdirSync(configDir(), { recursive: true, mode: 0o700 });
		watcher = watch(configDir(), (_event, name) => {
			if (name && name !== "host-theme.json") return;
			clearTimeout(timer);
			timer = setTimeout(check, settleMs);
		});
	} catch {
		// No folder to watch: the panel keeps the theme it was sent at connect, and the bridge works as before.
		return () => {};
	}
	// A folder that goes away ends the watch; the next connect starts another.
	watcher.on("error", () => watcher.close());
	watcher.unref();
	return () => {
		clearTimeout(timer);
		watcher.close();
	};
}

/** The `theme host --json` shape (contract 1): the host whose theme applies, every saved entry, and a problem if any. */
function snapshot(): { file: string; active: string | null; hosts: HostThemeEntry[]; problem?: string } {
	const { entries, problem } = loadHostThemes();
	return { file: hostThemeFile(), active: newestHostTheme(entries)?.host ?? null, hosts: entries, ...(problem ? { problem } : {}) };
}

export interface ThemeHostOptions {
	host?: string;
	label?: string;
	file?: string;
	stdin: boolean;
	json: boolean;
	/** Reads standard input; tests pass their own. */
	readStdin?: () => string;
}

const USAGE = `Usage: ${COMMAND_NAME} theme host [--json] | theme host set --host <id> --label <text> (--file <path> | --stdin) [--json] | theme host clear --host <id> [--json]`;

/** A refused theme: exit 2 with the field named, on stdout as JSON for a host that asked for it. */
function refuse(field: string, message: string, json: boolean): number {
	if (json) console.log(JSON.stringify({ error: message, field }));
	console.error(message);
	return 2;
}

/** `local-studio-browser theme host [set|clear]`. Returns the exit code. */
export function runThemeHost(sub: string | undefined, options: ThemeHostOptions): number {
	const { json } = options;
	if (sub === undefined) {
		const state = snapshot();
		if (json) console.log(JSON.stringify(state, null, 2));
		else {
			const active = state.hosts.find((e) => e.host === state.active);
			console.log(active ? `The panel follows ${active.label}'s theme (${active.host}, set ${active.setAt}).` : "No host has set a theme.");
			for (const e of state.hosts) if (e !== active) console.log(`  ${e.host}: ${e.label}, set ${e.setAt}`);
			if (state.problem) console.error(state.problem);
		}
		return 0;
	}
	if (sub === "set") {
		if (!options.file === !options.stdin) return refuse("theme", `Give the theme with --file <path> or --stdin, one of them. ${USAGE}`, json);
		let text: string;
		try {
			text = options.file ? readFileSync(options.file, "utf8") : (options.readStdin ?? (() => readFileSync(0, "utf8")))();
		} catch (err) {
			return refuse("theme", `Couldn't read the theme: ${err instanceof Error ? err.message : String(err)}`, json);
		}
		let raw: unknown;
		try {
			raw = JSON.parse(text);
		} catch {
			return refuse("theme", "theme: the theme is not JSON", json);
		}
		try {
			const { entry, repairs } = setHostTheme(raw, options.host, options.label);
			const active = snapshot().active;
			if (json) console.log(JSON.stringify({ saved: entry, repairs, active }, null, 2));
			else {
				console.log(`Saved ${entry.label}'s theme (${entry.host}).${active === entry.host ? " The panel follows it unless the person picked their own colors." : ""}`);
				for (const r of repairs) console.log(`  repaired ${r.field} ${r.from} -> ${r.to}: ${r.reason}`);
			}
			return 0;
		} catch (err) {
			if (err instanceof HostThemeError) return refuse(err.field, err.message, json);
			throw err;
		}
	}
	if (sub === "clear") {
		if (!isHostId(options.host)) return refuse("host", `host: give the id the host set its theme with (--host <id>). ${USAGE}`, json);
		const cleared = clearHostTheme(options.host);
		const active = snapshot().active;
		if (json) console.log(JSON.stringify({ cleared, active }));
		else console.log(cleared ? `Cleared ${options.host}'s theme.${active ? ` ${active}'s applies now.` : ""}` : `${options.host} had no theme saved.`);
		return 0;
	}
	console.error(USAGE);
	return 2;
}
