/**
 * Terminal output styled with Local Studio cobalt (#346BF1 / ANSI 69).
 * Emits color only on a TTY (never with NO_COLOR or TERM=dumb).
 */

function colorEnabled(stream: NodeJS.WriteStream): boolean {
	if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
	if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0") return true;
	if (process.env.TERM === "dumb") return false;
	return Boolean(stream.isTTY);
}

const useColor = colorEnabled(process.stdout);
const wrap = (open: string, close: string) => (s: string) => (useColor ? `\x1b[${open}m${s}\x1b[${close}m` : s);

export const c = {
	bold: wrap("1", "22"),
	dim: wrap("2", "22"),
	red: wrap("31", "39"),
	green: wrap("32", "39"),
	// Local Studio cobalt (#346BF1 -> 256-color 69, crisp on light and dark terminals).
	cobalt: wrap("38;5;69", "39"),
	amber: wrap("38;5;173", "39"),
	cyan: wrap("36", "39"),
};

export const sym = {
	ok: c.green("✓"),
	fail: c.red("✗"),
	warn: c.amber("!"),
	dot: c.dim("·"),
	arrow: c.cobalt("→"),
};

export function banner(title: string): string {
	return `${c.cobalt("●")} ${c.bold("Local Studio Computer")} ${c.dim(title)}`;
}
