import type { DrawnTheme } from "./host-theme.js";

/** What Appearance says about a host theme (docs/host-contract.md, rule 9): "Following Local Studio", or the way back to it after a pick. */
export function hostNote(drawn: DrawnTheme): { following: string } | { offer: string } | undefined {
	if (!drawn.host) return undefined;
	return drawn.from === "host"
		? { following: `Following ${drawn.host.label}` }
		: { offer: `Use ${drawn.host.label}'s colors` };
}
