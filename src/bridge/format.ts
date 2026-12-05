/**
 * How a page read looks to a model: one compact line per element, then the text. The MCP server
 * (cli/src/mcp.ts) and the side panel's own tools (src/bridge/page-tools.ts) print reads with these,
 * so both models see the same refs in the same words.
 */

export interface SnapNode {
	ref: string;
	role: string;
	name: string;
	value?: string;
	href?: string;
	visible: boolean;
	/** expanded, pressed, selected, checked, disabled, ... */
	states?: string[];
	/** The same-origin frame the element is in. */
	frame?: string;
}

export interface Snapshot {
	url: string;
	title: string;
	viewport: { width: number; height: number; scrollY: number; pageHeight: number };
	nodes: SnapNode[];
	text: string;
}

/** Page-supplied text on one line: a URL or frame label can't start a fake element line. */
export const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, " ");

/** One line per element; same-origin links shortened to their path. */
export function formatNodes(nodes: SnapNode[], pageUrl: string): string {
	let origin = "";
	try {
		origin = new URL(pageUrl).origin;
	} catch {
		/* no origin */
	}
	return nodes
		.map((n) => {
			let line = `${n.ref} ${oneLine(n.role)} ${JSON.stringify(oneLine(n.name))}`;
			if (n.value) line += ` value=${JSON.stringify(oneLine(n.value))}`;
			if (n.states?.length) line += ` [${oneLine(n.states.join(", "))}]`;
			if (n.href)
				line += ` -> ${oneLine(origin && n.href.startsWith(origin) ? n.href.slice(origin.length) || "/" : n.href)}`;
			if (n.frame) line += ` (in frame ${JSON.stringify(oneLine(n.frame))})`;
			if (!n.visible) line += " (offscreen)";
			return line;
		})
		.join("\n");
}

/** read_page as compact text: a fraction of the tokens of pretty JSON, same information. */
export function formatSnapshot(snap: Snapshot, actWith = "click/type/fill/scroll"): string {
	const v = snap.viewport;
	const parts = [
		`Page: ${snap.title} | ${snap.url}`,
		`Viewport ${v.width}x${v.height}, scrollY ${v.scrollY} of ${v.pageHeight}`,
		`Elements (${snap.nodes.length}; use the ref with ${actWith}):`,
		formatNodes(snap.nodes, snap.url),
	];
	if (snap.text) parts.push("", "Text:", snap.text);
	return parts.join("\n");
}

function sameDocPath(a: string, b: string): boolean {
	try {
		const ua = new URL(a);
		const ub = new URL(b);
		return ua.origin === ub.origin && ua.pathname === ub.pathname;
	} catch {
		return a === b;
	}
}

/**
 * Compact diff between two snapshots of the same page path (`read_page({ since: "last" })`).
 * Returns undefined when the page navigated to a different path or more than 60% of controls
 * turned over, so the caller falls back to a full snapshot automatically.
 */
export function diffSnapshot(prev: Snapshot, next: Snapshot, actWith = "click/type/fill/scroll"): string | undefined {
	if (!sameDocPath(prev.url, next.url)) return undefined;
	const formatOne = (n: SnapNode, url: string) => formatNodes([n], url);
	const prevMap = new Map<string, string>();
	for (const n of prev.nodes) prevMap.set(n.ref, formatOne(n, prev.url));
	const nextMap = new Map<string, string>();
	const added: string[] = [];
	const changed: string[] = [];
	let unchanged = 0;
	for (const n of next.nodes) {
		const line = formatOne(n, next.url);
		nextMap.set(n.ref, line);
		const before = prevMap.get(n.ref);
		if (before === undefined) added.push(line);
		else if (before !== line) changed.push(line);
		else unchanged++;
	}
	const removed: string[] = [];
	for (const [ref, line] of prevMap) {
		if (!nextMap.has(ref)) removed.push(line);
	}
	const churn = added.length + changed.length + removed.length;
	const total = Math.max(prev.nodes.length, next.nodes.length, 1);
	if (next.nodes.length > 10 && churn / total > 0.6) return undefined;

	const titleChanged = prev.title !== next.title;
	const urlChanged = prev.url !== next.url;
	const scrollChanged = prev.viewport.scrollY !== next.viewport.scrollY;
	if (churn === 0 && !titleChanged && !urlChanged && !scrollChanged) {
		return `Page unchanged: ${next.title} | ${next.url} (${next.nodes.length} elements; refs from last read_page still apply).`;
	}
	const parts = [
		`Page diff: ${next.title} | ${next.url} (unchanged: ${unchanged}, added: ${added.length}, changed: ${changed.length}, removed: ${removed.length}; use refs with ${actWith})`,
	];
	if (scrollChanged)
		parts.push(
			`Viewport ${next.viewport.width}x${next.viewport.height}, scrollY ${next.viewport.scrollY} of ${next.viewport.pageHeight}`,
		);
	if (added.length) parts.push("", "Added:", ...added);
	if (changed.length) parts.push("", "Changed:", ...changed);
	if (removed.length) parts.push("", "Removed:", ...removed);
	return parts.join("\n");
}

export interface ScreenshotAnnotation {
	ref: string;
	role: string;
	name: string;
	/** Center in screenshot pixels (matching click/hover/drag coordinates). */
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Compact legend appended to an annotated screenshot's text note so the model can act by ref at once. */
export function formatAnnotationsLegend(annotations: readonly ScreenshotAnnotation[]): string {
	if (annotations.length === 0) return "";
	const lines = annotations.map((a) => {
		const label = a.name ? ` ${JSON.stringify(oneLine(a.name).slice(0, 80))}` : "";
		return `${a.ref} ${a.role}${label} (${a.x}, ${a.y})`;
	});
	return `\n\nAnnotated elements (${annotations.length}, use ref with click/fill/type):\n${lines.join("\n")}`;
}
