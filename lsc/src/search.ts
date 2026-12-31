import type { ZeroExtPage, ZeroExtBrowser } from "./browser.ts";

type Page = Pick<ZeroExtPage, "targetId" | "eval">;
type Hit = { text: string; heading: string; clipped: boolean; phrase: boolean };

// One DOM traversal per tab. Keep at most K hits per rank in the renderer.
// No document text or caller input is interpreted as a selector or a program.
function expression(query: string, limit: number, url?: string) {
	return String.raw`(() => {
		${url ? `if (location.href !== ${JSON.stringify(url)}) throw Error("Document changed");` : ""}
		const query = ${JSON.stringify(query)};
		const limit = ${limit};
		const words = [...new Set(query.split(' '))];
		const matches = (node, selector) => Element.prototype.matches.call(node, selector);
		const isHeading = node => matches(node, 'h1,h2,h3,h4,h5,h6,[role=heading]');
		const exact = [], loose = [];
		const low = (text, i) => /[\uDC00-\uDFFF]/.test(text.charAt(i));
		function excerpt(text, start, length) {
			const end = start + length;
			return text.slice(start + Number(low(text,start)), end - Number(low(text,end)));
		}
		let total = 0, heading = '', current = null, parts = [];
		function flush() {
			const text = parts.join('').replace(/\s+/g, ' ').trim();
			parts = [];
			if (!text) return;
			if (current && isHeading(current)) heading = text;
			const lower = text.toLowerCase();
			const at = lower.indexOf(query);
			if (at < 0 && !words.every(w => lower.includes(w))) return;
			total++;
			const list = at < 0 ? loose : exact;
			if (list.length === limit) return;
			let focus = at < 0 ? lower.indexOf(words[0]) : at;
			if (lower.length !== text.length) {
				let offset = 0, folded = 0;
				for (const c of text) {
					if ((folded += c.toLowerCase().length) > focus) break;
					offset += c.length;
				}
				focus = offset;
			}
			const start = Math.max(0, Math.min(text.length - 360, focus - 80));
			list.push({text:excerpt(text,start,360), heading:excerpt(heading,0,100),
				clipped:text.length > 360 || heading.length > 100, phrase:at >= 0});
		}
		const omit = 'input,textarea,select,option,output,script,style,noscript,template,canvas,iframe,video,audio,object,datalist,[hidden],[inert],[aria-hidden=true i],' +
			'textbox searchbox combobox spinbutton listbox slider'.split(' ').map(r=>'[role~="'+r+'" i]').join(',');
		const stack = [[document.documentElement,null,null,null]];
		const range = document.createRange();
		// A clip can bisect a text node. Discard whole hidden ranges and only
		// subdivide straddling ones. Bound layout reads even on fragmented pages.
		function visibleText(node, clip) {
			const text = node.data;
			if (!text.trim()) return ' ';
			let budget = 192;
			function part(from, to) {
				if (--budget < 0) return ' ';
				range.setStart(node,from);
				range.setEnd(node,to);
				const r = range.getBoundingClientRect();
				if (!r.width || !r.height) return ' ';
				if (!clip || (r.left >= clip.left && r.right <= clip.right &&
					r.top >= clip.top && r.bottom <= clip.bottom)) return text.slice(from,to);
				if (r.right <= clip.left || r.left >= clip.right || r.bottom <= clip.top || r.top >= clip.bottom) return ' ';
				let mid = Math.floor((from+to)/2);
				if (low(text,mid)) mid++;
				if (mid <= from || mid >= to) return ' ';
				return part(from,mid) + part(mid,to);
			}
			return part(0,text.length);
		}
		const transparent = color => /(?:,\s*|\/\s*)0(?:\.0+)?%?\)$/.test(color) && !/^rgb\(/.test(color);
		function painted(style) {
			if (style.visibility !== 'visible' || style.fontSize === '0px' ||
				(style.webkitTextSecurity && style.webkitTextSecurity !== 'none')) return false;
			if (!transparent(style.webkitTextFillColor || style.color)) return true;
			return parseFloat(style.webkitTextStrokeWidth) > 0 && !transparent(style.webkitTextStrokeColor);
		}
		while (stack.length) {
			let [node, parent, clip, inherited] = stack.pop();
			if (node instanceof Text) {
				if (!painted(inherited)) continue;
				if (current !== parent) { flush(); current = parent; }
				parts.push(visibleText(node,clip));
				continue;
			}
			// Named form controls can mask native properties, even matches and childNodes.
			if (!(node instanceof Element) || matches(node,omit) ||
				(node instanceof HTMLElement && Reflect.get(HTMLElement.prototype,'isContentEditable',node))) continue;
			const style = getComputedStyle(node);
			if (style.display === 'none' || style.opacity === '0' || /\bopacity\(0(?:\.0+)?%?\)/.test(style.filter) ||
				style.contentVisibility === 'hidden' || style.clipPath !== 'none' || style.clip !== 'auto') continue;
			if (matches(node,'br')) { parts.push(' '); continue; }
			const x = /^(hidden|clip)$/.test(style.overflowX), y = /^(hidden|clip)$/.test(style.overflowY);
			if (x || y) {
				const r = Element.prototype.getBoundingClientRect.call(node);
				const client = key => Reflect.get(Element.prototype,key,node);
				const scale = (size,key) => node instanceof HTMLElement ? size / (Reflect.get(HTMLElement.prototype,key,node) || 1) : 1;
				const sx = scale(r.width,'offsetWidth'), sy = scale(r.height,'offsetHeight');
				const left = r.left + client('clientLeft') * sx, top = r.top + client('clientTop') * sy;
				clip = {
					left: Math.max(clip?.left ?? -Infinity, x ? left : -Infinity),
					right: Math.min(clip?.right ?? Infinity, x ? left + client('clientWidth') * sx : Infinity),
					top: Math.max(clip?.top ?? -Infinity, y ? top : -Infinity),
					bottom: Math.min(clip?.bottom ?? Infinity, y ? top + client('clientHeight') * sy : Infinity),
				};
				if (clip.left >= clip.right || clip.top >= clip.bottom) continue;
			}
			const inline = style.display.startsWith('inline') || style.display === 'contents';
			const block = inline && !isHeading(node) ? parent : node;
			if (block !== parent) { flush(); current = block; }
			const slotted = node instanceof HTMLSlotElement && node.assignedNodes();
			const root = Reflect.get(Element.prototype,'shadowRoot',node) || node;
			const children = matches(node,'details:not([open])') ? [node.querySelector(':scope > summary')] :
				slotted?.length ? slotted : Reflect.get(Node.prototype,'childNodes',root);
			for (let i = children.length - 1; i >= 0; i--) stack.push([children[i],block,clip,style]);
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
			return {text, heading, clipped, phrase};
		});
		return {matches,total:result.total};
	} finally {
		clearTimeout(timer);
	}
}

export async function searchPages(ids: string[], connect: (id: string) => Promise<Page>, query: string, limit = 5) {
	if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length ||
		ids.some(id => typeof id !== "string" || !id.trim())) throw new Error("Choose 1 to 8 distinct open tabs");
	query = normalize(query, limit);
	const ordered = [...ids].sort();
	const pages = await Promise.all(ordered.map(connect));
	if (pages.some((page,i) => page.targetId !== ordered[i])) throw new Error("Tab changed before search");
	const script = expression(query, limit);
	return rank(ordered, await Promise.allSettled(pages.map(page => read(page, script, limit))), limit,
		(tab, hit) => ({tab, ...hit}));
}

function normalize(query: string, limit: number) {
	if (typeof query !== "string" || !query.trim() || query.trim().length > 200) throw new Error("Use 1 to 200 query characters");
	if (!Number.isInteger(limit) || limit < 1 || limit > 12) throw new Error("Use a result limit from 1 to 12");
	return query.trim().replace(/\s+/g, " ").toLowerCase();
}

type Result = Awaited<ReturnType<typeof read>>;
function rank<T, M extends Hit>(sources: T[], replies: PromiseSettledResult<Result>[], limit: number,
	tag: (source: T, hit: Hit) => M) {
	const failed: T[] = [];
	let total = 0;
	const hits = replies.flatMap((reply, i) => {
		if (reply.status === "rejected") { failed.push(sources[i]); return []; }
		total += reply.value.total;
		return reply.value.matches.map(hit => tag(sources[i], hit));
	});
	const matches = hits.sort((a,b) => Number(b.phrase) - Number(a.phrase)).slice(0,limit);
	return {matches, total, truncated:total > matches.length, partial:failed.length > 0, failed};
}

export class TemporaryTabCleanupError extends Error {
	constructor() { super("Temporary search tab cleanup failed. Restart the browser session."); }
}

export async function searchUrls(browser: Pick<ZeroExtBrowser, "openTab">, urls: string[], query: string,
	limit = 5, signal: AbortSignal) {
	query = normalize(query, limit);
	if (!Array.isArray(urls) || urls.length < 1 || urls.length > 8) throw new Error("Choose 1 to 8 URLs");
	const addresses = urls.map(raw => {
		// Check the literal authority before URL strips tabs, newlines and empty userinfo.
		const authority = typeof raw === "string" && raw.length <= 4096 && !/[\t\r\n\\]/.test(raw)
			? /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1] : undefined;
		const url = authority && !authority.includes("@") && URL.canParse(raw) ? new URL(raw) : null;
		if (!url || url.username || url.password) {
			throw new Error("Use approved HTTP(S) URLs without credentials, up to 4096 characters each");
		}
		return url;
	});
	if (new Set(addresses.map(a => a.href)).size !== addresses.length) throw new Error("Use distinct URLs");
	const replies = await Promise.allSettled(addresses.map(async address => {
		signal.throwIfAborted();
		const page = await browser.openTab("about:blank", true, signal);
		try {
			signal.throwIfAborted();
			let result: Result | undefined;
			await page.inDocument(address, true, signal, () => {}, async doc => {
				signal.throwIfAborted();
				result = await read(doc, expression(query, limit, address.href), limit);
			}, true);
			if (!result) throw new Error("Search incomplete");
			return result;
		} finally {
			try { await page.close(); } catch { throw new TemporaryTabCleanupError(); }
		}
	}));
	for (const reply of replies) {
		if (reply.status === "rejected" && reply.reason instanceof TemporaryTabCleanupError) throw reply.reason;
	}
	signal.throwIfAborted();
	return rank(addresses.map((_, i) => i), replies, limit, (source, hit) => ({source, ...hit}));
}
