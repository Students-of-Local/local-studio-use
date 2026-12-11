// The end-to-end check of `remote setup` on the relay route (cli/src/relay-verify.ts), against local servers.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { loadTs } from "./helpers/bundle-ts.mjs";

const mod = await loadTs(`export { verify } from "@src/relay-verify.ts";`);

/** A local stand-in for the relay's two health answers. */
async function healthServer({ connected = true, health = 200 } = {}) {
	const seen = [];
	const srv = createServer((req, res) => {
		seen.push(req.url);
		res.setHeader("content-type", "application/json");
		if (req.url === "/_relay/health") return res.end(JSON.stringify({ ok: true, connected }));
		res.statusCode = health;
		res.end(JSON.stringify({ ok: health === 200 }));
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => srv.close(r)) };
}

test("verify waits for the connector, then needs /v1/health back from serve", async () => {
	const good = await healthServer();
	const none = await healthServer({ connected: false });
	const down = await healthServer({ health: 502 });
	try {
		assert.deepEqual(await mod.verify(good.url, Date.now() + 1000, 10), { ok: true });
		assert.deepEqual(good.seen, ["/_relay/health", "/v1/health"]);
		const waiting = await mod.verify(none.url, Date.now() + 60, 10);
		assert.equal(waiting.code, "relay_connector");
		assert.ok(!none.seen.includes("/v1/health"), "no health check before the connector is there");
		const broken = await mod.verify(down.url, Date.now() + 60, 10);
		assert.equal(broken.code, "relay_health");
		assert.match(broken.message, /answered 502/);
	} finally {
		await Promise.all([good.close(), none.close(), down.close()]);
	}
});

test("a connector that drops after it was seen is the relay's report, not serve's", async () => {
	let asked = 0;
	const fetch = async (url) => (url.endsWith("/_relay/health") ? Response.json({ ok: true, connected: ++asked === 1 }) : new Response("", { status: 502 }));
	const gone = await mod.verify("https://relay.test", Date.now() + 500, 10, { fetch });
	assert.equal(gone.code, "relay_connector");
	assert.ok(asked > 1);
});

test("it keeps trying through a name that doesn't resolve yet and a connector that isn't there yet, and says what stopped it", async () => {
	const down = async () => {
		throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND relay.test"), { code: "ENOTFOUND" }) });
	};
	const answers = [down, async () => Response.json({ connected: true }, { status: 503 }), async () => Response.json({ connected: false }), async () => Response.json({ connected: true }), async () => Response.json({ page: 1 }), async () => Response.json({ connected: true }), async () => Response.json({ ok: true })];
	assert.deepEqual(await mod.verify("https://relay.test", Date.now() + 5_000, 1, { fetch: () => answers.shift()() }), { ok: true });
	assert.equal(answers.length, 0);
	const never = await mod.verify("https://relay.test", Date.now() + 20, 10, { fetch: down });
	assert.equal(never.code, "relay_connector");
	assert.match(never.message, /ENOTFOUND/);
});

test("verification shares one deadline between connector and serve, even across a slow response", async (t) => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	const timeout = t.mock.method(AbortSignal, "timeout");
	const probes = [];
	const fetch = async (url) => {
		probes.push(url);
		now += 9500;
		return Response.json({ connected: true, ok: true });
	};
	const verify = (deadline) => mod.verify("https://relay.test", deadline, 5000, { fetch });
	assert.equal((await verify(now)).code, "relay_connector");
	assert.equal(probes.length, 0);
	assert.equal((await verify(now + 9500)).code, "relay_health");
	assert.equal(probes.length, 1);
	assert.equal((await verify(now + 11_000)).code, "relay_health");
	assert.deepEqual(timeout.mock.calls.map((call) => call.arguments[0]), [9500, 10_000, 1500]);
});

test("a stalled health body is aborted and reported as a serve timeout", { timeout: 5000 }, async () => {
	const srv = createServer((req, res) => {
		if (req.url === "/_relay/health") return res.end('{"connected":true}');
		res.write('{"ok":');
	});
	await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
	try {
		const result = await mod.verify(`http://127.0.0.1:${srv.address().port}`, Date.now() + 1000, 5000);
		assert.equal(result.code, "relay_health");
		assert.match(result.message, /timed out/i);
	} finally {
		srv.closeAllConnections();
		srv.close();
	}
});

test("a DNS failure at the last retry boundary returns immediately with its cause", async (t) => {
	t.mock.method(Date, "now", () => 5000);
	const wait = t.mock.method(globalThis, "setTimeout", () => {
		throw new Error("no time left for a retry");
	});
	const fetch = async () => {
		throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
	};
	const failure = await mod.verify("https://relay.test", 5010, 10, { fetch });
	assert.equal(failure.code, "relay_connector");
	assert.match(failure.message, /ENOTFOUND/);
	assert.equal(wait.mock.callCount(), 0);
});

test("an unfinished last retry preserves the most recent health diagnosis", async (t) => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	let asks = 0;
	const fetch = async () => {
		if (++asks === 1) return Response.json({ connected: true });
		if (asks === 2) return new Response("", { status: 502 });
		now = 2000;
		throw new Error("verification timed out");
	};
	const result = await mod.verify("https://relay.test", 2000, 1, { fetch });
	assert.equal(asks, 3);
	assert.equal(result.code, "relay_health");
	assert.match(result.message, /answered 502/);
});

test("a recovered connector leaves a stalled health check as the failure", async (t) => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	let asks = 0;
	const fetch = async () => {
		if (++asks < 3) return Response.json({ connected: asks === 2 });
		now = 2000;
		throw new Error("verification timed out");
	};
	const result = await mod.verify("https://relay.test", 2000, 1, { fetch });
	assert.equal(result.code, "relay_health");
	assert.match(result.message, /timed out/);
});

test("a connector probe hitting its cap before the deadline keeps the last health response", async (t) => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	t.mock.method(AbortSignal, "timeout", () => now > 1000 ? AbortSignal.abort() : new AbortController().signal);
	let asks = 0;
	const fetch = async (_url, { signal }) => {
		if (++asks === 1) return Response.json({ connected: true });
		if (asks === 2) {
			now++;
			return new Response("", { status: 502 });
		}
		now += 10_000;
		signal.throwIfAborted();
	};
	const result = await mod.verify("https://relay.test", 11_002, 2, { fetch });
	assert.equal(asks, 3);
	assert.equal(result.code, "relay_health");
	assert.match(result.message, /answered 502/);
});
