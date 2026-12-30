import type { ZeroExtPage } from "./browser.ts";

type Page = Pick<ZeroExtPage, "targetId" | "eval">;
type Hit = { text: string; heading: string; clipped: boolean; phrase: boolean };

// One DOM traversal per tab. Keep at most K hits per rank in the renderer.
// No document text or caller input is interpreted as a selector or a program.
function expression(query: string, limit: number) {
	return String.raw`(() => {
		const query = ${JSON.stringify(query)};
		const limit = ${limit};
		const words = [...new Set(query.split(' '))];
		const exact = [], loose = [];
		let total = 0, heading = '', current = null, parts = [];
		function flush() {
			const text = parts.join('').replace(/\s+/g, ' ').trim();
			parts = [];
			if (!text) return;
			if (current?.matches('h1,h2,h3,h4,h5,h6,[role=heading]')) heading = text;
			const lower = text.toLowerCase();
			const at = lower.indexOf(query);
			if (at < 0 && !words.every(w => lower.includes(w))) return;
			total++;
			const list = at < 0 ? loose : exact;
			if (list.length === limit) return;
			const focus = at < 0 ? lower.indexOf(words[0]) : at;
			const start = Math.max(0, Math.min(text.length - 360, focus - 80));
			list.push({text:text.slice(start,start+360), heading:heading.slice(0,100),
				clipped:text.length > 360 || heading.length > 100, phrase:at >= 0});
		}
		const omit = 'input,textarea,select,option,output,script,style,noscript,template,[hidden],[inert],[aria-hidden=true i],' +
			'textbox searchbox combobox spinbutton listbox slider'.split(' ').map(r=>'[role~="'+r+'" i]').join(',');
		const stack = document.body ? [[document.body,null]] : [];
		while (stack.length) {
			const [node, parent] = stack.pop();
			if (node.nodeType === 3) {
				if (current !== parent) { flush(); current = parent; }
				parts.push(node.data);
				continue;
			}
			if (node.nodeType !== 1 || node.isContentEditable || node.matches(omit)) continue;
			const style = getComputedStyle(node);
			if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0' ||
				style.contentVisibility === 'hidden' || style.clipPath === 'inset(100%)') continue;
			if (node.localName === 'br') { parts.push(' '); continue; }
			const block = style.display === 'inline' || style.display === 'contents' ? parent : node;
			const slotted = node.localName === 'slot' && node.assignedNodes?.();
			const children = slotted?.length ? slotted : (node.shadowRoot || node).childNodes;
			for (let i = children.length - 1; i >= 0; i--) stack.push([children[i],block]);
		}
		flush();
		return {total, hits:exact.concat(loose).slice(0,limit)};
	})()`;
}

async function read(page: Page, script: string, limit: number) {
	let timer: NodeJS.Timeout | undefined;
	try {
		const result = await Promise.race([
			page.eval<{total:number; hits:Hit[]}>(script, 3000),
			new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Search deadline")), 3000); }),
		]);
		if (!Number.isSafeInteger(result.total) || result.total < 0 || !Array.isArray(result.hits) ||
			result.hits.length !== Math.min(result.total, limit)) throw new Error("Incomplete page search");
		const matches = result.hits.map(({text,heading,clipped,phrase}) => {
			if (typeof text !== "string" || text.length > 360 || typeof heading !== "string" || heading.length > 100 ||
				typeof clipped !== "boolean" || typeof phrase !== "boolean") throw new Error("Invalid passage");
			return {tab:page.targetId, text, heading, clipped, phrase};
		});
		return {matches,total:result.total};
	} finally {
		clearTimeout(timer);
	}
}

export async function searchPages(ids: string[], connect: (id: string) => Promise<Page>, query: string, limit = 5) {
	if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length ||
		ids.some(id => typeof id !== "string" || !id.trim())) throw new Error("Choose 1 to 8 distinct open tabs");
	if (typeof query !== "string" || !query.trim() || query.trim().length > 200) throw new Error("Use 1 to 200 query characters");
	if (!Number.isInteger(limit) || limit < 1 || limit > 12) throw new Error("Use a result limit from 1 to 12");
	const ordered = [...ids].sort();
	const pages = await Promise.all(ordered.map(connect));
	if (pages.some((page,i) => page.targetId !== ordered[i])) throw new Error("Tab changed before search");
	const script = expression(query.trim().replace(/\s+/g, " ").toLowerCase(), limit);
	const replies = await Promise.allSettled(pages.map(page => read(page, script, limit)));
	const failed: string[] = [];
	let total = 0;
	const hits = replies.flatMap((reply, i) => {
		if (reply.status === "rejected") { failed.push(ordered[i]); return []; }
		total += reply.value.total;
		return reply.value.matches;
	});
	const matches = hits.sort((a,b) => Number(b.phrase) - Number(a.phrase)).slice(0,limit);
	return {matches, total, truncated:total > matches.length, partial:failed.length > 0, failed};
}
