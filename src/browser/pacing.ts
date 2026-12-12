/**
 * Per-origin adaptive pacing and anti-ban guardrail for browser automation.
 *
 * Keeps automation polite on ban-sensitive and rate-limited sites without adding any overhead to
 * local pages (localhost, 127.0.0.1, ::1, file:), non-paced domains, or the first action on a host.
 * Detects soft rate limits, captchas, account warnings, and login walls so agents back off or hand
 * the tab to the user with `tabs_show` instead of looping or attempting to bypass protections.
 */

export type PaceMode = "auto" | "none";

export type PacedAction = "navigate" | "scroll" | "click" | "type" | "extract" | "other";

export type AccessGuardKind = "rate_limit" | "captcha" | "login_wall" | "account_warning";

export interface AccessGuardSignal {
	kind: AccessGuardKind;
	/** Short label naming the matched signal. */
	signal: string;
	/** Suggested wait before retrying a rate limit, in ms. */
	retryAfterMs?: number;
	/** Whether the agent should hand the tab to the user or stop after backing off. */
	handoff: "tabs_show" | "backoff_then_stop";
	/** Actionable, safe next step for the agent. */
	advice: string;
}

export interface AccessGuardInput {
	url?: string;
	title?: string;
	text?: string;
	status?: number;
}

export interface PacingDecision {
	host?: string;
	paced: boolean;
	delayMs: number;
	recentCount: number;
	cooldownMs: number;
	reason: "opt_out" | "bypassed" | "unpaced_host" | "first_action" | "already_spaced" | "paced" | "cooldown";
}

export interface RateLimitBackoff {
	host: string;
	strikes: number;
	backoffMs: number;
	cooldownUntil: number;
}

export interface PacingGuardOptions {
	/** Replace the default paced host list. */
	pacedHosts?: readonly string[];
	/** Additional hostnames to pace alongside the defaults. */
	customHosts?: readonly string[];
	/** Rolling rate-tracking window in ms (default 60s). */
	windowMs?: number;
	/** Hard cap on a single pacing sleep so tool calls stay responsive (default 8s). */
	maxDelayMs?: number;
	/** Maximum cooldown recorded after repeated rate-limit signals (default 120s). */
	maxCooldownMs?: number;
	/** Clock override for deterministic tests. */
	now?: () => number;
	/** Sleep override for deterministic tests. */
	sleep?: (ms: number) => Promise<void>;
	/** Random source in [0, 1) for deterministic jitter in tests. */
	rng?: () => number;
}

export interface PaceWaitOptions {
	mode?: PaceMode;
	aborted?: () => boolean;
}

/** Sensitive or rate-limited sites where rapid interaction bursts trigger account locks or IP blocks. */
export const DEFAULT_PACED_HOSTS: readonly string[] = [
	"x.com",
	"twitter.com",
	"reddit.com",
	"instagram.com",
	"linkedin.com",
	"facebook.com",
	"tiktok.com",
	"amazon.com",
	"youtube.com",
	"threads.net",
	"pinterest.com",
	"glassdoor.com",
	"indeed.com",
	"zillow.com",
	"yelp.com",
	"quora.com",
];

/** Base polite minimum spacing between consecutive actions on a paced host, in ms. */
const BASE_INTERVAL_MS: Record<PacedAction, number> = {
	scroll: 1400,
	navigate: 1600,
	click: 700,
	type: 500,
	extract: 400,
	other: 600,
};

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_DELAY_MS = 8_000;
const DEFAULT_MAX_COOLDOWN_MS = 120_000;
const STRIKE_DECAY_MS = 5 * 60_000;

/** Deterministic Mulberry32 PRNG in [0, 1) for reproducible tests. */
export function createRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** Normalize a hostname for matching: lowercase, strip IPv6 brackets and trailing dot. */
function normalizeHostname(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
}

/** Extract the normalized hostname from an http(s) URL, or undefined for non-web or invalid URLs. */
export function extractWebHostname(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		const host = normalizeHostname(parsed.hostname);
		return host || undefined;
	} catch {
		return undefined;
	}
}

/** True for loopback, private LAN IPs, local test TLDs, and non-http(s) URLs (file:, about:, chrome:). */
export function isBypassedUrl(url: string | undefined): boolean {
	const host = extractWebHostname(url);
	if (!host) return true;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "127.0.0.1" ||
		host === "::1" ||
		host === "0.0.0.0"
	)
		return true;
	if (host.endsWith(".local") || host.endsWith(".test") || host.endsWith(".internal")) return true;
	if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
	if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
	if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
	if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
	const rfc172 = /^172\.(\d{1,2})\.\d{1,3}\.\d{1,3}$/.exec(host);
	if (rfc172) {
		const second = Number(rfc172[1]);
		if (second >= 16 && second <= 31) return true;
	}
	return false;
}

/** True when `host` equals or is a subdomain of an entry in `pacedHosts`. */
export function matchPacedHost(host: string, pacedHosts: ReadonlySet<string>): string | undefined {
	const clean = normalizeHostname(host);
	if (!clean) return undefined;
	if (pacedHosts.has(clean)) return clean;
	for (const paced of pacedHosts) {
		if (clean.endsWith(`.${paced}`)) return paced;
	}
	return undefined;
}

/** Adaptive multiplier as recent actions in the rolling window grow. */
function burstMultiplier(recentCount: number): number {
	if (recentCount <= 4) return 1;
	if (recentCount <= 9) return 1.5;
	if (recentCount <= 15) return 2.25;
	return 3;
}

interface OriginState {
	timestamps: number[];
	cooldownUntil: number;
	strikes: number;
	lastStrikeAt: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Tracks interaction bursts per paced origin and enforces polite jittered spacing.
 * First action on any origin and all local/unpaced origins return 0 ms with no timer.
 */
export class PacingGuard {
	private readonly pacedHosts: Set<string>;
	private readonly windowMs: number;
	private readonly maxDelayMs: number;
	private readonly maxCooldownMs: number;
	private readonly now: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly rng: () => number;
	private readonly origins = new Map<string, OriginState>();

	constructor(options: PacingGuardOptions = {}) {
		const base = options.pacedHosts ?? DEFAULT_PACED_HOSTS;
		this.pacedHosts = new Set<string>([
			...base.map(normalizeHostname).filter(Boolean),
			...(options.customHosts ?? []).map(normalizeHostname).filter(Boolean),
		]);
		this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
		this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
		this.maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
		this.now = options.now ?? (() => Date.now());
		this.sleep = options.sleep ?? defaultSleep;
		this.rng = options.rng ?? (() => Math.random());
	}

	/** Add a custom host to the paced set at runtime. */
	addHost(host: string): void {
		const clean = normalizeHostname(host);
		if (clean) this.pacedHosts.add(clean);
	}

	/** Resolve the canonical paced host bucket for a URL, or undefined if bypassed or unpaced. */
	bucketFor(url: string | undefined): { host?: string; bucket?: string; bypassed: boolean } {
		if (isBypassedUrl(url)) return { bypassed: true };
		const host = extractWebHostname(url);
		if (!host) return { bypassed: true };
		const bucket = matchPacedHost(host, this.pacedHosts);
		return { host, bucket, bypassed: false };
	}

	/** Pure inspection of what delay (if any) the next action should take without mutating state. */
	plan(url: string | undefined, action: PacedAction, mode: PaceMode = "auto"): PacingDecision {
		if (mode === "none") {
			return { paced: false, delayMs: 0, recentCount: 0, cooldownMs: 0, reason: "opt_out" };
		}
		const { host, bucket, bypassed } = this.bucketFor(url);
		if (bypassed || !host) {
			return { paced: false, delayMs: 0, recentCount: 0, cooldownMs: 0, reason: "bypassed" };
		}
		if (!bucket) {
			return { host, paced: false, delayMs: 0, recentCount: 0, cooldownMs: 0, reason: "unpaced_host" };
		}
		const now = this.now();
		const state = this.origins.get(bucket);
		const recent = state ? state.timestamps.filter((t) => now - t < this.windowMs) : [];
		const cooldownMs = state && state.cooldownUntil > now ? state.cooldownUntil - now : 0;
		if (cooldownMs > 0) {
			return {
				host: bucket,
				paced: true,
				delayMs: Math.min(Math.round(cooldownMs), this.maxDelayMs),
				recentCount: recent.length,
				cooldownMs,
				reason: "cooldown",
			};
		}
		if (recent.length === 0) {
			return {
				host: bucket,
				paced: true,
				delayMs: 0,
				recentCount: 0,
				cooldownMs: 0,
				reason: "first_action",
			};
		}
		const lastAt = recent[recent.length - 1];
		const elapsed = Math.max(0, now - lastAt);
		const target = BASE_INTERVAL_MS[action] * burstMultiplier(recent.length);
		if (elapsed >= target) {
			return {
				host: bucket,
				paced: true,
				delayMs: 0,
				recentCount: recent.length,
				cooldownMs: 0,
				reason: "already_spaced",
			};
		}
		const remaining = target - elapsed;
		// Human-like jitter in [0.85, 1.20) so intervals do not look metronomic.
		const factor = 0.85 + this.rng() * 0.35;
		const delayMs = Math.min(this.maxDelayMs, Math.max(1, Math.round(remaining * factor)));
		return {
			host: bucket,
			paced: true,
			delayMs,
			recentCount: recent.length,
			cooldownMs: 0,
			reason: "paced",
		};
	}

	/** Wait if needed for polite pacing, then record the action in the origin's rolling window. */
	async wait(url: string | undefined, action: PacedAction, options: PaceWaitOptions = {}): Promise<PacingDecision> {
		const decision = this.plan(url, action, options.mode ?? "auto");
		if (!decision.paced || !decision.host) return decision;
		if (decision.delayMs > 0 && !options.aborted?.()) {
			await this.sleep(decision.delayMs);
		}
		this.recordAction(decision.host);
		return decision;
	}

	/** Record an action timestamp for a paced bucket and prune expired entries. */
	private recordAction(bucket: string): void {
		const now = this.now();
		let state = this.origins.get(bucket);
		if (!state) {
			state = { timestamps: [], cooldownUntil: 0, strikes: 0, lastStrikeAt: 0 };
			this.origins.set(bucket, state);
		}
		state.timestamps = state.timestamps.filter((t) => now - t < this.windowMs);
		state.timestamps.push(now);
	}

	/**
	 * Record a rate-limit signal for `url` and compute an exponential cooldown window.
	 * Uses `retryAfterMs` when provided (clamped to [5s, maxCooldownMs]).
	 */
	recordRateLimit(url: string | undefined, retryAfterMs?: number): RateLimitBackoff | undefined {
		const host = extractWebHostname(url);
		if (!host || isBypassedUrl(url)) return undefined;
		const bucket = matchPacedHost(host, this.pacedHosts) ?? host;
		const now = this.now();
		let state = this.origins.get(bucket);
		if (!state) {
			state = { timestamps: [], cooldownUntil: 0, strikes: 0, lastStrikeAt: 0 };
			this.origins.set(bucket, state);
		}
		if (state.lastStrikeAt > 0 && now - state.lastStrikeAt > STRIKE_DECAY_MS) {
			state.strikes = 0;
		}
		state.strikes += 1;
		state.lastStrikeAt = now;
		const exponential = 15_000 * 2 ** (state.strikes - 1);
		const rawBackoff = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? retryAfterMs : exponential;
		const backoffMs = Math.max(5_000, Math.min(this.maxCooldownMs, Math.round(rawBackoff)));
		state.cooldownUntil = Math.max(state.cooldownUntil, now + backoffMs);
		return { host: bucket, strikes: state.strikes, backoffMs, cooldownUntil: state.cooldownUntil };
	}

	/** Clear tracked state for one host or all hosts. */
	reset(host?: string): void {
		if (!host) {
			this.origins.clear();
			return;
		}
		const clean = normalizeHostname(host);
		this.origins.delete(clean);
		const bucket = matchPacedHost(clean, this.pacedHosts);
		if (bucket) this.origins.delete(bucket);
	}
}

/** Shared service-worker pacing guard instance. */
export const defaultPacingGuard = new PacingGuard();

const ACCOUNT_WARNING_RE: ReadonlyArray<[RegExp, string]> = [
	[/\baccount (?:has been )?(?:locked|suspended|restricted)\b/i, "account locked or suspended"],
	[/\bsuspicious activity\b/i, "suspicious activity warning"],
	[/\baction blocked\b/i, "action blocked"],
	[/\bautomated behavior\b/i, "automated behavior warning"],
	[/\bunusual login activity\b/i, "unusual login activity"],
	[/\bwe noticed unusual activity\b/i, "unusual activity notice"],
];

const CAPTCHA_RE: ReadonlyArray<[RegExp, string]> = [
	[/\bverify (?:that )?you(?:'re| are) (?:a )?human\b/i, "human verification prompt"],
	[/\bconfirm you(?:'re| are) not a (?:bot|robot)\b/i, "bot verification prompt"],
	[/\bare you a robot\b/i, "robot check"],
	[/\bunusual traffic\b/i, "unusual traffic check"],
	[/\bcomplete the security check\b/i, "security check"],
	[/\bsecurity challenge\b/i, "security challenge"],
	[/\bchecking your browser\b/i, "browser verification interstitial"],
	[/\bjust a moment\.\.\./i, "interstitial challenge"],
	[/\b(?:re)?captcha\b/i, "captcha challenge"],
	[/\bcloudflare ray id\b/i, "edge challenge"],
];

const RATE_LIMIT_RE: ReadonlyArray<[RegExp, string]> = [
	[/\brate limit(?:ed| exceeded)?\b/i, "rate limit exceeded"],
	[/\btoo many requests\b/i, "too many requests"],
	[/\bhttp\s*429\b|\berror\s*429\b/i, "HTTP 429"],
	[/\bsomething went wrong[.,]?\s*try reloading\b/i, "soft rate-limit reload wall"],
	[/\bplease wait a few minutes before you try again\b/i, "temporary cooldown notice"],
	[/\bwhoa there,\s*pardner\b/i, "Reddit request block"],
	[/\byou(?:'ve| have) been blocked by network security\b/i, "network security rate block"],
	[/\btry again later\b/i, "try again later notice"],
];

const LOGIN_URL_RE = /\/(?:i\/flow\/login|accounts\/login|login\/?(?:\?|$)|checkpoint|authwall)(?:[/?#]|$)/i;

const LOGIN_WALL_TEXT_RE: ReadonlyArray<[RegExp, string]> = [
	[/\bsign in to (?:x|twitter|continue|view|confirm)\b/i, "sign-in wall"],
	[/\blog in to (?:x|twitter|reddit|instagram|facebook|continue)\b/i, "login wall"],
	[/\byou must log in to continue\b/i, "login required wall"],
	[/\bjoin linkedin\b/i, "LinkedIn auth wall"],
];

/**
 * Detect soft rate limits, captchas, account warnings, and login walls from lightweight page metadata.
 * Never attempts to solve or bypass any protection; returns a structured handoff or backoff hint.
 */
export function detectAccessGuard(input: AccessGuardInput): AccessGuardSignal | undefined {
	const url = input.url ?? "";
	const title = (input.title ?? "").slice(0, 400);
	const text = (input.text ?? "").slice(0, 4000);
	const combined = `${title}\n${text}`;

	if (input.status === 429) {
		return {
			kind: "rate_limit",
			signal: "HTTP 429 Too Many Requests",
			retryAfterMs: 30_000,
			handoff: "backoff_then_stop",
			advice:
				"Rate limited (HTTP 429). Stop rapid calls, wait at least 30 seconds before one retry, or report what you already collected.",
		};
	}

	for (const [pattern, label] of ACCOUNT_WARNING_RE) {
		if (pattern.test(combined)) {
			return {
				kind: "account_warning",
				signal: label,
				handoff: "tabs_show",
				advice:
					"Account warning detected. Stop immediately, call tabs_show so the user can inspect the account, and do not retry.",
			};
		}
	}

	for (const [pattern, label] of CAPTCHA_RE) {
		if (pattern.test(combined)) {
			return {
				kind: "captcha",
				signal: label,
				handoff: "tabs_show",
				advice:
					"Verification challenge detected. Call tabs_show and ask the user to complete it. Never attempt to solve or bypass it.",
			};
		}
	}

	for (const [pattern, label] of RATE_LIMIT_RE) {
		if (pattern.test(combined)) {
			return {
				kind: "rate_limit",
				signal: label,
				retryAfterMs: 30_000,
				handoff: "backoff_then_stop",
				advice:
					"Rate limit detected. Wait at least 30 seconds before trying once more; if it repeats, stop and report partial results.",
			};
		}
	}

	if (LOGIN_URL_RE.test(url)) {
		return {
			kind: "login_wall",
			signal: "login redirect URL",
			handoff: "tabs_show",
			advice:
				"Login wall detected. Call tabs_show and ask the user to sign in. Never enter passwords or try to bypass the wall.",
		};
	}

	// Only treat login-wall copy as a wall when the page body is short (avoids false positives on normal articles mentioning login).
	if (text.trim().length < 1200) {
		for (const [pattern, label] of LOGIN_WALL_TEXT_RE) {
			if (pattern.test(combined)) {
				return {
					kind: "login_wall",
					signal: label,
					handoff: "tabs_show",
					advice:
						"Login wall detected. Call tabs_show and ask the user to sign in. Never enter passwords or try to bypass the wall.",
				};
			}
		}
	}

	return undefined;
}
