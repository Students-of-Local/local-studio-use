// Deterministic tests for per-origin adaptive pacing and access-guard detection (src/browser/pacing.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createRng,
	DEFAULT_PACED_HOSTS,
	detectAccessGuard,
	extractWebHostname,
	isBypassedUrl,
	matchPacedHost,
	PacingGuard,
} from "../src/browser/pacing.ts";

test("bypassed URLs include localhost, loopback, private LANs, and non-web schemes", () => {
	const bypassed = [
		"",
		undefined,
		"about:blank",
		"chrome://extensions",
		"file:///tmp/index.html",
		"http://localhost:3000/",
		"http://app.localhost:8080/page",
		"http://127.0.0.1:4173/dom-bench",
		"http://127.0.0.2/test",
		"http://[::1]:5173/",
		"http://0.0.0.0:8000/",
		"http://10.0.0.5/app",
		"http://192.168.1.42/admin",
		"http://172.16.0.1/status",
		"http://172.31.255.254/status",
		"http://169.254.1.1/",
		"http://fixture.test/page",
		"http://box.local/page",
		"http://service.internal/page",
	];
	for (const url of bypassed) {
		assert.equal(isBypassedUrl(url), true, `expected bypass for ${String(url)}`);
	}
	for (const url of ["https://x.com/home", "https://old.reddit.com/r/typescript", "https://172.32.0.1/", "https://example.com/"]) {
		assert.equal(isBypassedUrl(url), false, `expected non-bypass for ${url}`);
	}
	assert.equal(extractWebHostname("HTTPS://Old.Reddit.COM/r/programming"), "old.reddit.com");
	assert.equal(extractWebHostname("ftp://example.com/file"), undefined);
});

test("host matching matches bare paced hosts and subdomains without false prefix matches", () => {
	const set = new Set(DEFAULT_PACED_HOSTS);
	assert.equal(matchPacedHost("x.com", set), "x.com");
	assert.equal(matchPacedHost("mobile.x.com", set), "x.com");
	assert.equal(matchPacedHost("old.reddit.com", set), "reddit.com");
	assert.equal(matchPacedHost("www.youtube.com", set), "youtube.com");
	assert.equal(matchPacedHost("notx.com", set), undefined);
	assert.equal(matchPacedHost("myreddit.com", set), undefined);
	assert.equal(matchPacedHost("example.com", set), undefined);
});

test("first action on a paced host, localhost, unpaced hosts, and pace:'none' incur 0ms overhead", async () => {
	let now = 1_000_000;
	const sleeps = [];
	const guard = new PacingGuard({
		now: () => now,
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
		rng: createRng(42),
	});

	// Localhost and unpaced hosts always run at 0ms even under rapid bursts.
	for (let i = 0; i < 5; i++) {
		const local = await guard.wait("http://127.0.0.1:4173/case", "scroll");
		assert.equal(local.delayMs, 0);
		assert.equal(local.reason, "bypassed");
		const unpaced = await guard.wait("https://example.org/docs", "scroll");
		assert.equal(unpaced.delayMs, 0);
		assert.equal(unpaced.reason, "unpaced_host");
	}

	// First action on a paced host is 0ms.
	const first = await guard.wait("https://x.com/search?q=test", "scroll");
	assert.equal(first.paced, true);
	assert.equal(first.delayMs, 0);
	assert.equal(first.reason, "first_action");

	// Explicit pace:"none" skips pacing even on rapid repeat actions.
	const optOut = await guard.wait("https://x.com/search?q=test", "scroll", { mode: "none" });
	assert.equal(optOut.delayMs, 0);
	assert.equal(optOut.reason, "opt_out");
	assert.deepEqual(sleeps, []);
});

test("rapid repeat actions on paced hosts apply deterministic jittered spacing and escalate under bursts", async () => {
	let now = 5_000_000;
	const sleeps = [];
	const guard = new PacingGuard({
		customHosts: ["strict.example.com"],
		now: () => now,
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
		rng: createRng(1337),
	});

	// First scroll on old.reddit.com has 0ms delay.
	assert.equal((await guard.wait("https://old.reddit.com/r/all", "scroll")).delayMs, 0);
	// Second scroll 100ms later on www.reddit.com shares the reddit.com bucket and gets jittered delay.
	now += 100;
	const second = await guard.wait("https://www.reddit.com/r/all", "scroll");
	assert.equal(second.host, "reddit.com");
	assert.equal(second.reason, "paced");
	assert.ok(second.delayMs >= 1000 && second.delayMs <= 1800, `unexpected delay ${second.delayMs}`);

	// Rapid burst pushes recentCount past 4 and scales up the interval.
	for (let i = 0; i < 6; i++) {
		await guard.wait("https://old.reddit.com/r/all", "scroll");
	}
	const afterBurst = guard.plan("https://old.reddit.com/r/all", "scroll");
	assert.equal(afterBurst.reason, "paced");
	assert.ok(afterBurst.recentCount >= 5);
	assert.ok(afterBurst.delayMs > second.delayMs, `burst delay ${afterBurst.delayMs} should exceed initial ${second.delayMs}`);

	// Custom paced host works identically.
	assert.equal((await guard.wait("https://sub.strict.example.com/feed", "navigate")).delayMs, 0);
	const customSecond = guard.plan("https://sub.strict.example.com/feed", "navigate");
	assert.equal(customSecond.host, "strict.example.com");
	assert.ok(customSecond.delayMs > 0);
});

test("rate-limit backoff escalates exponentially and respects Retry-After cap", () => {
	let now = 2_000_000;
	const guard = new PacingGuard({ now: () => now, rng: createRng(7) });

	const s1 = guard.recordRateLimit("https://x.com/search");
	assert.equal(s1?.host, "x.com");
	assert.equal(s1?.strikes, 1);
	assert.equal(s1?.backoffMs, 15_000);

	const planDuringCooldown = guard.plan("https://x.com/search", "scroll");
	assert.equal(planDuringCooldown.reason, "cooldown");
	assert.equal(planDuringCooldown.cooldownMs, 15_000);
	// Single call sleep is still capped at maxDelayMs (8s) so calls stay responsive.
	assert.equal(planDuringCooldown.delayMs, 8_000);

	const s2 = guard.recordRateLimit("https://x.com/search");
	assert.equal(s2?.strikes, 2);
	assert.equal(s2?.backoffMs, 30_000);

	const s3 = guard.recordRateLimit("https://x.com/search");
	assert.equal(s3?.strikes, 3);
	assert.equal(s3?.backoffMs, 60_000);

	// Explicit Retry-After is clamped to maxCooldownMs (120s).
	const s4 = guard.recordRateLimit("https://x.com/search", 999_000);
	assert.equal(s4?.backoffMs, 120_000);

	// Localhost never records cooldowns.
	assert.equal(guard.recordRateLimit("http://127.0.0.1:8080/api"), undefined);
});

test("detectAccessGuard classifies 429, rate limits, captchas, account warnings, and login walls", () => {
	const r429 = detectAccessGuard({ url: "https://x.com/search", status: 429 });
	assert.equal(r429?.kind, "rate_limit");
	assert.equal(r429?.handoff, "backoff_then_stop");

	const xReload = detectAccessGuard({
		url: "https://x.com/search?q=test",
		title: "X",
		text: "Something went wrong. Try reloading.",
	});
	assert.equal(xReload?.kind, "rate_limit");
	assert.equal(xReload?.handoff, "backoff_then_stop");

	const redditBlock = detectAccessGuard({
		url: "https://old.reddit.com/r/programming",
		title: "Blocked",
		text: "Whoa there, pardner! Your request has been blocked due to network security.",
	});
	assert.equal(redditBlock?.kind, "rate_limit");

	const captcha = detectAccessGuard({
		url: "https://example.com/check",
		title: "Just a moment...",
		text: "Checking your browser before accessing. Verify you are human.",
	});
	assert.equal(captcha?.kind, "captcha");
	assert.equal(captcha?.handoff, "tabs_show");
	assert.match(captcha?.advice ?? "", /tabs_show/);

	const warning = detectAccessGuard({
		url: "https://x.com/account/access",
		title: "Account locked",
		text: "We noticed unusual activity. Your account has been locked.",
	});
	assert.equal(warning?.kind, "account_warning");
	assert.equal(warning?.handoff, "tabs_show");

	const loginUrl = detectAccessGuard({
		url: "https://x.com/i/flow/login?redirect_after_login=%2Fsearch",
		title: "Log in to X",
		text: "Sign in to X",
	});
	assert.equal(loginUrl?.kind, "login_wall");
	assert.equal(loginUrl?.handoff, "tabs_show");

	// Long normal article mentioning "sign in to continue" does not false-positive as a login wall.
	const normalArticle = detectAccessGuard({
		url: "https://blog.example.org/post",
		title: "Authentication UX Patterns",
		text: `${"Paragraph discussing authentication flows and user experience. ".repeat(30)} Some apps show sign in to continue.`,
	});
	assert.equal(normalArticle, undefined);
});
