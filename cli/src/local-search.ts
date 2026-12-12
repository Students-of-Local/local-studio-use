/** The user's optional Local Studio Search service. A call never chooses a destination. */
import type { SearchHit, SearchResult } from "./searx.ts";

const NO_ANSWER = "Local Studio Search did not answer. Check that lss serve is running at LOCAL_STUDIO_BROWSER_LSS_URL.";
const MAX_BYTES = 1024 * 1024;
const BAD_REPLY = "Local Studio Search returned an invalid reply. Check that the configured service supports POST /v1/search.";

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function hit(row: unknown): SearchHit | undefined {
	if (!object(row) || typeof row.title !== "string" || !row.title.trim() || typeof row.url !== "string") return;
	let url: URL;
	try {
		url = new URL(row.url);
	} catch {
		return;
	}
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096) return;
	return {
		title: row.title.trim().slice(0, 300),
		url: url.href,
		content: typeof row.snippet === "string" ? row.snippet.slice(0, 1200) : undefined,
		engine: typeof row.source === "string" ? row.source.slice(0, 80) : undefined,
	};
}

async function readReply(response: Response): Promise<unknown> {
	if (!response.body) throw new Error(BAD_REPLY);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read().catch(() => {
			throw new Error(NO_ANSWER);
		});
		if (done) break;
		bytes += value.byteLength;
		if (bytes > MAX_BYTES) {
			await reader.cancel();
			throw new Error("Local Studio Search returned over 1 MiB. Try a smaller limit.");
		}
		chunks.push(value);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new Error(BAD_REPLY);
	}
}

export async function localSearch(
	origin: string,
	args: { query: string; limit?: number; categories?: string; language?: string },
	timeoutMs = 15_000,
): Promise<SearchResult> {
	if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/.test(origin) || !URL.canParse(origin))
		throw new Error("Set LOCAL_STUDIO_BROWSER_LSS_URL to a loopback origin such as http://127.0.0.1:8787.");
	const query = args.query.trim();
	if (!query) throw new Error("search needs a non-empty query.");
	if (args.categories !== undefined || args.language !== undefined)
		throw new Error("Local Studio Search takes query and limit here. Omit categories and language or put the filter in the query.");
	const limit = Math.min(50, Math.max(1, args.limit ?? 10));
	const signal = AbortSignal.timeout(timeoutMs);
	let response: Response;
	try {
		response = await fetch(new URL("/v1/search", origin), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ query, limit }),
			signal,
			redirect: "error",
		});
	} catch {
		throw new Error(NO_ANSWER);
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Local Studio Search returned HTTP ${response.status}. Check the local service and retry.`);
	}
	const body = await readReply(response);
	if (!object(body) || !Array.isArray(body.hits)) throw new Error(BAD_REPLY);
	const results: SearchHit[] = [];
	for (const row of body.hits) {
		const item = hit(row);
		if (item) results.push(item);
		if (results.length === limit) break;
	}
	if (body.hits.length && !results.length) throw new Error(BAD_REPLY);
	if (!results.length && Array.isArray(body.diagnostics) && body.diagnostics.length && body.diagnostics.every((d) => object(d) && d.ok === false))
		throw new Error("Local Studio Search could not reach any sources. Check the local service's search sources and retry.");
	return { query, results };
}
