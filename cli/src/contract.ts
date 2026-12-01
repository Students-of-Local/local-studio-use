/**
 * What a host (the Local Studio app, the localstudio plugin, any other program that installs or styles this helper) can
 * rely on: docs/host-contract.md, rule 5. A host checks `contract` and the minimum version it needs before it relies on
 * anything else. Within one contract version, JSON outputs only gain fields; removing or renaming one is a new version.
 */

import { readRolledBack } from "./rolled-back.ts";
import { VERSION } from "./version.ts";

/** The contract version. Bump it only for a change a host built against the old one would break on. */
export const CONTRACT = 1;

/**
 * What this build can do for a host, in the order the contract lists them. A capability is added in the same change
 * that ships it: `host-theme` joined with the panel following host-theme.json, and `host-panel` with the panel drawing
 * host-panel.json.
 */
export const CAPABILITIES = ["mcp", "computer", "remote", "host-theme", "host-panel"] as const;

export interface ContractInfo {
	contract: number;
	version: string;
	capabilities: string[];
	/** Present only while the person's last change to the install was `update --rollback`: the version they left. */
	rolledBackFrom?: string;
}

export function contractInfo(): ContractInfo {
	const rolledBack = readRolledBack();
	return { contract: CONTRACT, version: VERSION, capabilities: [...CAPABILITIES], ...(rolledBack ? { rolledBackFrom: rolledBack.from } : {}) };
}

/** The line a person reads: `Host contract 1, version 1.4.1: mcp, computer, remote`. */
export function contractLine(info: ContractInfo = contractInfo()): string {
	const back = info.rolledBackFrom ? ` (rolled back from ${info.rolledBackFrom})` : "";
	return `Host contract ${info.contract}, version ${info.version}${back}: ${info.capabilities.join(", ")}`;
}
