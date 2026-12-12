/**
 * The record of a person's rollback (docs/host-contract.md, rule 5): `<install folder>/rolled-back.json`, `{from, to, at}`.
 * `update --rollback` writes it when it goes back to an older version (update.ts, swapBack); the next install of a version
 * newer than `to` removes it (update.ts, noteInstalled). While it is there, `contract --json` carries `rolledBackFrom`, so
 * a host whose minimum is above the version in use leaves the choice to the person instead of undoing the rollback.
 * The install folder is the one `update --rollback` swaps in: dataDir(), `~/.local/share/local-studio-browser`.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir, writeJsonPrivate } from "./files.ts";

export interface RolledBack {
	/** The version the person left. */
	from: string;
	/** The version the rollback put in place. */
	to: string;
	/** When, as an ISO 8601 time. */
	at: string;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function rolledBackFile(): string {
	return join(dataDir(), "rolled-back.json");
}

/** The record, or undefined when the file is missing, isn't JSON, or doesn't name two versions. */
export function readRolledBack(): RolledBack | undefined {
	const file = rolledBackFile();
	if (!existsSync(file)) return undefined;
	try {
		const r = JSON.parse(readFileSync(file, "utf8")) as Partial<RolledBack> | null;
		if (typeof r?.from !== "string" || typeof r.to !== "string" || !VERSION.test(r.from) || !VERSION.test(r.to)) return undefined;
		return { from: r.from, to: r.to, at: typeof r.at === "string" ? r.at : "" };
	} catch {
		return undefined;
	}
}

export function writeRolledBack(from: string, to: string): void {
	writeJsonPrivate(rolledBackFile(), { from, to, at: new Date().toISOString() });
}

export function removeRolledBack(): void {
	rmSync(rolledBackFile(), { force: true });
}
