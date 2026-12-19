/**
 * Bounds on what MCP tools hand an outside agent so one large page or screenshot tree
 * never blows the caller's context window.
 */

export const OUTPUT_CAP = 100_000;
export const VALUE_CHARS = 50_000;
export const MARKDOWN_CHARS = 40_000;

const fmt = (n: number) => n.toLocaleString("en-US");

export function encodedLength(text: string): number {
	return JSON.stringify(text).length - 2;
}

export function encodedHead(text: string, maxEncoded: number): string {
	if (encodedLength(text) <= maxEncoded) return text;
	let lo = 0;
	let hi = Math.min(text.length, maxEncoded);
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (encodedLength(text.slice(0, mid)) <= maxEncoded) lo = mid;
		else hi = mid - 1;
	}
	return text.slice(0, lo);
}

/** Head and tail of `text` within `max`, with a clear note of what was left out. */
export function capOutput(text: string, max = OUTPUT_CAP, hint = "Ask for a smaller part: a selector, a range, an offset or a filter."): string {
	if (text.length <= max) return text;
	const notice = (dropped: number) => `\n\n[Local Studio left out ${fmt(dropped)} of ${fmt(text.length)} characters here. ${hint}]\n\n`;
	const room = Math.max(0, max - notice(text.length).length);
	const head = Math.ceil(room * 0.7);
	const tail = room - head;
	return `${text.slice(0, head)}${notice(text.length - head - tail)}${tail ? text.slice(-tail) : ""}`;
}

/** Serialize a JSON value within `max`, trimming longest strings and arrays first while staying valid JSON. */
export function capJson(value: unknown, max = OUTPUT_CAP): string {
	let json = JSON.stringify(value) ?? "null";
	if (json.length <= max) return json;
	const copy = JSON.parse(json) as unknown;
	type Slot = { holder: Record<string, unknown> | unknown[]; key: string | number; size: number };
	const largest = (want: "string" | "array"): Slot | undefined => {
		let best: Slot | undefined;
		const visit = (v: unknown) => {
			if (!v || typeof v !== "object") return;
			const holder = v as Record<string, unknown> | unknown[];
			for (const [k, child] of Object.entries(holder)) {
				const key = Array.isArray(holder) ? Number(k) : k;
				const size = want === "string" ? (typeof child === "string" ? encodedLength(child) : -1) : Array.isArray(child) ? child.length : -1;
				if (size > (best?.size ?? 0)) best = { holder, key, size };
				visit(child);
			}
		};
		if (want === "array" && Array.isArray(copy) && copy.length > (best?.size ?? 0)) best = { holder: [copy], key: 0, size: copy.length };
		visit(copy);
		return best;
	};
	for (let round = 0; round < 200 && json.length > max; round++) {
		const over = json.length - max;
		const str = largest("string");
		if (str && str.size > 300) {
			const text = (str.holder as Record<string | number, string>)[str.key];
			const kept = encodedHead(text, Math.max(100, str.size - over - 120));
			(str.holder as Record<string | number, unknown>)[str.key] = `${kept} [cut: ${fmt(text.length - kept.length)} more characters, to fit the result]`;
		} else {
			const arr = largest("array");
			if (!arr || arr.size < 2) break;
			const list = (arr.holder as Record<string | number, unknown[]>)[arr.key];
			const keep = Math.max(1, Math.floor(list.length / 2));
			list.splice(keep, list.length - keep, `[${fmt(list.length - keep)} more items left out, to fit the result]`);
		}
		json = JSON.stringify(copy);
	}
	return json.length <= max ? json : capOutput(json, max);
}

export function sliceText(text: string, offset: number | undefined, max: number, again: string, encoded = false): string {
	const from = Math.max(0, Math.floor(offset ?? 0));
	if (from >= text.length && from > 0) return `[offset ${fmt(from)} is past the end: there are ${fmt(text.length)} characters.]`;
	const part = encoded ? encodedHead(text.slice(from, from + max), max) : text.slice(from, from + max);
	const end = from + part.length;
	const head = from ? `[Characters ${fmt(from)} to ${fmt(end)} of ${fmt(text.length)}.]\n` : "";
	const tail = end < text.length ? `\n\n[Cut at character ${fmt(end)} of ${fmt(text.length)}. For the rest, ${again} ${end}.]` : "";
	return `${head}${part}${tail}`;
}
