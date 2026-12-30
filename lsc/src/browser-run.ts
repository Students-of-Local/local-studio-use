import { setTimeout as delay } from "node:timers/promises";
import type { ZeroExtPage } from "./browser.ts";

export const RUN_EXAMPLE = 'fill "Title" "Draft" click "Save" wait "Saved" read "#status"';
type Step = { verb: "fill" | "click" | "wait" | "read"; target: string; value: string };
const syntax = "Use 1 to 32 steps. Example: " + RUN_EXAMPLE;

export function parseRun(url: string, tokens: string[]) {
	const address = URL.canParse(url) ? new URL(url) : null;
	if (!address || !["http:", "https:"].includes(address.protocol) || address.username || address.password) {
		throw new Error("Supply the approved HTTP(S) URL without credentials. " + syntax);
	}
	const steps: Step[] = [];
	for (let i = 0; i < tokens.length;) {
		const verb = tokens[i++], target = tokens[i++], value = verb === "fill" ? tokens[i++] : "";
		if (steps.length >= 32 || (verb !== "fill" && verb !== "click" && verb !== "wait" && verb !== "read") ||
			!target?.trim() || typeof value !== "string" || (verb === "read" && !/^#[A-Za-z][A-Za-z0-9_-]*$/.test(target))) {
			throw new Error(`Invalid step ${steps.length + 1}. Read takes #id. ${syntax}`);
		}
		steps.push({ verb, target, value });
	}
	if (!steps.length) throw new Error(syntax);
	return { address, steps };
}

// A batch has exclusive use of the browser. Ordinary calls may still run concurrently.
export class BrowserGate {
	private active = 0;
	private batch = false;
	private halted = false;
	get stopped() { return this.halted; }

	enter(batch: boolean) {
		if (this.stopped) throw new Error("Browser stopped. Restart this MCP session and inspect state before retrying.");
		if (this.batch || (batch && this.active)) throw new Error("Browser busy. Wait for the current operation to finish.");
		this.active++;
		this.batch = batch;
		return () => {
			this.active--;
			this.batch = false;
		};
	}

	stop = () => { this.halted = true; };
}

export async function drive(page: ZeroExtPage, plan: ReturnType<typeof parseRun>, navigate: boolean,
	signal: AbortSignal, stop: () => void) {
	const reads: string[] = [];
	let done = 0, attempted = false, restart = false;
	try {
		await page.inDocument(plan.address, navigate, signal, () => { restart = true; stop(); }, async (doc) => {
			for (const { verb, target, value } of plan.steps) {
				signal.throwIfAborted();
				attempted = verb === "click" || verb === "fill";
				if (verb === "click") await doc.click(target);
				else if (verb === "fill") await doc.fill(target, value);
				else if (verb === "read") reads.push(await doc.read({ selector: target, maxChars: 2000 }));
				else {
					const end = performance.now() + 5000;
					const text = JSON.stringify(target);
					while (true) {
						if (performance.now() >= end) throw new Error("Text timed out");
						// The final probe may start with less than a millisecond left.
						// Keep its transport budget intact and check the match deadline on reply.
						const found = await doc.eval<boolean>(`Boolean(document.body &&
							(document.body.getClientRects().length || (getComputedStyle(document.body).display === "contents" &&
								document.documentElement.getClientRects().length)) && document.body.innerText.includes(${text}))`, 5000);
						const left = end - performance.now();
						if (left <= 0) throw new Error("Text timed out");
						if (found) break;
						await delay(Math.min(40, Math.ceil(left)), undefined, { signal });
					}
				}
				done++;
				attempted = false;
			}
		});
		return { ok: true, done, reads };
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const reason = restart ? "Browser state uncertain. Restart the session."
			: signal.aborted ? "Cancelled" : message.includes("Document changed") ? "Document changed"
			: message === "Text timed out" ? "Visible text did not appear"
			: message.startsWith("Ambiguous") ? "Multiple controls match. Use a unique target."
			: "Check the page and target with a snapshot.";
		return { ok: false, done, failedAt: done + 1, action: plan.steps[done]?.verb ?? "finish",
			reason, uncertainWrite: attempted, reads,
			next: (navigate || restart ? "Inspect persistent state in a fresh approved session." : "Inspect this tab.") +
				" Do not repeat an edit unless you confirm it did not take effect." };
	}
}
