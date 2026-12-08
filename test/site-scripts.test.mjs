// Deterministic tests for zero-CDP-first read-only site scripts (src/browser/site-scripts.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildExtractorCode,
	capExtractResult,
	EXTRACT_CSP,
	EXTRACT_WORLD_ID,
	executeReadOnlyScript,
	extractFromTab,
	selectSiteExtractor,
	UNTRUSTED_DATA_NOTICE,
} from "../src/browser/site-scripts.ts";

test("selectSiteExtractor picks site-aware extractors for X, Reddit, HN, GitHub, YouTube and generic kinds elsewhere", () => {
	assert.deepEqual(selectSiteExtractor("https://x.com/search?q=ai", "auto"), {
		id: "x_feed",
		resolvedKind: "feed",
		site: "x.com",
	});
	assert.deepEqual(selectSiteExtractor("https://twitter.com/home", "feed"), {
		id: "x_feed",
		resolvedKind: "feed",
		site: "x.com",
	});
	assert.deepEqual(selectSiteExtractor("https://old.reddit.com/r/LocalLLaMA/", "auto"), {
		id: "reddit_feed",
		resolvedKind: "feed",
		site: "reddit.com",
	});
	assert.deepEqual(selectSiteExtractor("https://www.reddit.com/r/rust/", "feed"), {
		id: "reddit_feed",
		resolvedKind: "feed",
		site: "reddit.com",
	});
	assert.deepEqual(selectSiteExtractor("https://news.ycombinator.com/", "auto"), {
		id: "hn_feed",
		resolvedKind: "feed",
		site: "news.ycombinator.com",
	});
	assert.deepEqual(selectSiteExtractor("https://github.com/org/repo", "auto"), {
		id: "github_page",
		resolvedKind: "article",
		site: "github.com",
	});
	assert.deepEqual(selectSiteExtractor("https://www.youtube.com/results?search_query=test", "auto"), {
		id: "youtube_page",
		resolvedKind: "feed",
		site: "youtube.com",
	});

	// Explicit generic kinds override site-specific feed selection.
	assert.equal(selectSiteExtractor("https://x.com/home", "table").id, "generic_table");
	assert.equal(selectSiteExtractor("https://old.reddit.com/r/all", "links").id, "generic_links");
	assert.equal(selectSiteExtractor("https://github.com/org/repo", "metadata").id, "generic_metadata");
	assert.equal(selectSiteExtractor("https://news.ycombinator.com/", "article").id, "generic_article");

	// Unknown sites fall back to generic extractors.
	assert.equal(selectSiteExtractor("https://docs.example.org/guide", "auto").id, "generic_article");
	assert.equal(selectSiteExtractor("https://blog.example.org/posts", "feed").id, "generic_feed");
});

test("generated extractor code is strictly read-only and avoids layout-thrashing APIs", () => {
	const ids = [
		"x_feed",
		"reddit_feed",
		"hn_feed",
		"github_page",
		"youtube_page",
		"generic_feed",
		"generic_article",
		"generic_table",
		"generic_links",
		"generic_metadata",
	];
	for (const id of ids) {
		const code = buildExtractorCode(id, { maxItems: 20, maxText: 300 });
		assert.doesNotMatch(code, /\binnerText\b/, `${id} must not use layout-thrashing innerText`);
		assert.doesNotMatch(code, /\bgetBoundingClientRect\b/, `${id} must not call getBoundingClientRect`);
		assert.doesNotMatch(code, /\bgetComputedStyle\b/, `${id} must not call getComputedStyle`);
		assert.doesNotMatch(code, /\bfetch\s*\(/, `${id} must not issue network requests`);
		assert.doesNotMatch(code, /\bdocument\.cookie\b/, `${id} must not touch cookies`);
		assert.doesNotMatch(code, /\blocalStorage\b|\bsessionStorage\b/, `${id} must not read web storage`);
		// Must parse cleanly as valid JavaScript syntax.
		assert.doesNotThrow(() => new Function(`return ${code};`), `${id} syntax should be valid`);
	}
});

test("executeReadOnlyScript prefers chrome.userScripts with messaging:false and zero debugger fallback", async () => {
	const configured = [];
	const executed = [];
	let fallbackCalls = 0;

	const fakeApi = {
		async configureWorld(cfg) {
			configured.push(cfg);
		},
		async execute(req) {
			executed.push(req);
			return [{ result: { title: "HN", items: [{ title: "Story 1" }], sampleText: "Story 1" } }];
		},
	};

	const out = await executeReadOnlyScript(42, "(() => 1)()", {
		getUserScriptsApi: () => fakeApi,
		fallbackInject: async () => {
			fallbackCalls++;
			return { title: "fallback" };
		},
	});

	assert.equal(out.execution, "user_scripts");
	assert.equal(fallbackCalls, 0);
	assert.deepEqual(configured, [{ worldId: EXTRACT_WORLD_ID, messaging: false, csp: EXTRACT_CSP }]);
	assert.equal(executed.length, 1);
	assert.equal(executed[0].world, "USER_SCRIPT");
	assert.equal(executed[0].worldId, EXTRACT_WORLD_ID);
	assert.equal(executed[0].target.tabId, 42);
});

test("executeReadOnlyScript falls back cleanly to isolated-world CDP when userScripts is missing or gated", async () => {
	let fallbackCalls = 0;
	const missing = await executeReadOnlyScript(7, "(() => 2)()", {
		getUserScriptsApi: () => undefined,
		fallbackInject: async () => {
			fallbackCalls++;
			return { title: "From fallback" };
		},
	});
	assert.equal(missing.execution, "cdp_isolated_world");
	assert.equal(missing.value.title, "From fallback");
	assert.equal(fallbackCalls, 1);

	const gatedApi = {
		async configureWorld() {
			throw new Error("User Scripts API requires Allow User Scripts toggle");
		},
		async execute() {
			throw new Error("should not reach execute");
		},
	};
	const gated = await executeReadOnlyScript(8, "(() => 3)()", {
		getUserScriptsApi: () => gatedApi,
		fallbackInject: async () => {
			fallbackCalls++;
			return { title: "Gated fallback" };
		},
	});
	assert.equal(gated.execution, "cdp_isolated_world");
	assert.equal(gated.value.title, "Gated fallback");
	assert.equal(fallbackCalls, 2);
});

test("extractFromTab frames untrusted data, caps large outputs cleanly, attaches access guard, and rejects restricted URLs", async () => {
	const items = Array.from({ length: 40 }, (_, i) => ({
		url: `https://x.com/user/status/${1000 + i}`,
		author: "@user",
		text: `Post ${i} `.repeat(25),
	}));
	const fakeApi = {
		async configureWorld() {},
		async execute() {
			return [
				{
					result: {
						title: "Search / X",
						items,
						sampleText: "Something went wrong. Try reloading.",
					},
				},
			];
		},
	};

	const result = await extractFromTab(
		11,
		{ kind: "auto", maxItems: 40, maxChars: 1500 },
		{
			getTab: async () => ({ url: "https://x.com/search?q=test", title: "Search / X" }),
			getUserScriptsApi: () => fakeApi,
		},
	);

	assert.equal(result.untrustedData, UNTRUSTED_DATA_NOTICE);
	assert.equal(result.extractor, "x_feed");
	assert.equal(result.execution, "user_scripts");
	assert.equal(result.truncated, true);
	assert.ok(JSON.stringify(result).length <= 1500, `output ${JSON.stringify(result).length} exceeded 1500`);
	assert.equal(result.itemCount, result.items.length);
	assert.equal(result.guard?.kind, "rate_limit");
	assert.equal(result.guard?.handoff, "backoff_then_stop");

	// Restricted browser URLs fail fast without running any script.
	await assert.rejects(
		() =>
			extractFromTab(
				12,
				{ kind: "auto" },
				{
					getTab: async () => ({ url: "chrome://settings" }),
					getUserScriptsApi: () => fakeApi,
				},
			),
		/Cannot extract from chrome:\/\/settings/,
	);
});

test("capExtractResult preserves valid JSON and trims long data fields when no items exist", () => {
	const base = {
		untrustedData: UNTRUSTED_DATA_NOTICE,
		url: "https://example.org/article",
		title: "Long Article",
		kind: "article",
		extractor: "generic_article",
		site: null,
		execution: "user_scripts",
		itemCount: 1,
		truncated: false,
		data: { text: "Word ".repeat(1000) },
	};
	const capped = capExtractResult(base, 900);
	assert.equal(capped.truncated, true);
	assert.ok(JSON.stringify(capped).length <= 900);
	assert.ok(capped.data.text.endsWith("..."));
});
