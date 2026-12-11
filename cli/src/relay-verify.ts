/** The last step of `remote setup` on the relay route (relay.ts): that what was set up answers from the public address. */
import { HEALTH_PATH } from "./relay.ts";
import { sleep } from "./service.ts";
import { USER_AGENT } from "./version.ts";

export interface VerifySeam {
	fetch?: typeof fetch;
}

/**
 * The end-to-end check: the relay reports the connector, then GET /v1/health through it comes back from serve as {"ok":true}.
 * A new subdomain can take minutes to resolve and the connector a few seconds to dial, so it retries until `deadline`.
 */
export async function verify(url: string, deadline: number, every: number, seam: VerifySeam = {}): Promise<{ ok: true } | { ok: false; code: "relay_connector" | "relay_health"; message: string }> {
	const get = seam.fetch ?? fetch;
	const headers = { "user-agent": USER_AGENT };
	const timedOut = new Error("verification timed out");
	const probe = async (path: string) => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw timedOut;
		const signal = AbortSignal.timeout(Math.min(10_000, remaining));
		try {
			const res = await get(`${url}${path}`, { headers, signal });
			const body = (await res.json().catch(() => undefined)) as { connected?: unknown; ok?: unknown } | undefined;
			signal.throwIfAborted();
			return { res, body };
		} catch (err) {
			if (signal.aborted) throw timedOut;
			throw err;
		}
	};
	let last: { connected: boolean; detail: string } | undefined;
	while (Date.now() < deadline) {
		let connected = false;
		try {
			// Asked every time: a connector that dropped after the first answer isn't serve's fault.
			const { res: relay, body: said } = await probe("/_relay/health");
			connected = relay.ok && said?.connected === true;
			if (!connected) {
				last = { connected, detail: relay.ok ? "the relay answers but no connector is connected" : `the relay answered ${relay.status}` };
			} else {
				if (!last?.connected) last = undefined;
				const { res, body } = await probe(HEALTH_PATH);
				if (Date.now() >= deadline) throw timedOut;
				if (res.status === 200 && body?.ok === true) return { ok: true };
				last = { connected, detail: `${HEALTH_PATH} through the relay answered ${res.status}${res.status === 200 ? ' without {"ok":true}' : ""}` };
			}
		} catch (err) {
			// fetch says only "fetch failed"; a name that doesn't resolve yet or a refused connection is in its cause.
			const { code, message } = (err instanceof Error ? (err.cause ?? err) : { message: String(err) }) as { code?: unknown; message?: unknown };
			// An unfinished retry has no new diagnosis. A successful connector already cleared any stale connector error.
			if (!last || (err !== timedOut && Date.now() < deadline)) last = { connected, detail: String(code || message) };
		}
		if (Date.now() + every >= deadline) break;
		await sleep(every);
	}
	const detail = last?.detail ?? timedOut.message;
	return last?.connected
		? { ok: false, code: "relay_health", message: `The relay reaches this computer, but serve didn't answer ${HEALTH_PATH} through it (${detail}).` }
		: { ok: false, code: "relay_connector", message: `The relay at ${url} didn't report this computer's connector (${detail}).` };
}
