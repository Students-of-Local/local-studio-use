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
	/** Available option labels for a <select> control (first 8). */
	options?: string[];
	/** Compact row context attached only when multiple controls share the same role and name. */
	context?: string;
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
			if (n.options?.length) line += ` options=${JSON.stringify(n.options.map(oneLine))}`;
			if (n.states?.length) line += ` [${oneLine(n.states.join(", "))}]`;
			if (n.context) line += ` (in ${JSON.stringify(oneLine(n.context))})`;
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
