/**
 * One tab's console capture buffer. Turning Runtime back on after a gap makes the browser replay
 * the page's whole console history, so the buffer has to tell a replayed entry from a live one and
 * from one it already holds, using what the browser stamps on each message: its time, target, and
 * execution context (the page document) it came from. Text alone cannot: pages repeat "ready".
 */

export const MAX_ENTRIES = 300;

export interface ConsoleEntry {
	level: string;
	text: string;
	/** When the page logged it (the browser's timestamp, ms), also for a replayed entry. */
	timestamp: number;
	/** Origin of the out-of-process iframe that logged this entry, omitted for the top document. */
	frame?: string;
	/** The browser replayed it from the page's console history after capture had stopped. */
	replayed?: boolean;
}

/** Internal capture record kept inside ConsoleBuffer; raw URLs and IDs never leave the buffer. */
export interface ConsoleCaptureRecord {
	level: string;
	text: string;
	timestamp: number;
	contextId?: number;
	/** Stable OOPIF targetId for replay dedup, omitted for the top document. */
	targetId?: string;
	/** Raw iframe URL at capture time, sanitized to origin before returning. */
	frameUrl?: string;
	/** Raw ancestor iframe URLs above `frameUrl` for read-time guard checks. */
	ancestorUrls?: string[];
	replayed?: boolean;
}

const isWebUrl = (url: string) => /^(https?|file):/i.test(url);

export function formatFrameOrigin(url: string): string {
	try {
		const parsed = new URL(url);
		return parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//`;
	} catch {
		return url;
	}
}

function toPublicEntry(e: ConsoleCaptureRecord): ConsoleEntry {
	const out: ConsoleEntry = {
		level: e.level,
		text: e.text,
		timestamp: e.timestamp,
	};
	if (e.frameUrl) out.frame = formatFrameOrigin(e.frameUrl);
	if (e.replayed) out.replayed = true;
	return out;
}

const TOP_STREAM = "";

export class ConsoleBuffer {
	private items: ConsoleCaptureRecord[] = [];
	/**
	 * Entries logged at or before this time were already read and cleared, or trimmed to stay
	 * under the cap: a replay must not bring them back.
	 */
	private cutoff = 0;
	/** Per-stream replay horizon keyed by targetId (`""` for the top document). */
	private replayWindows = new Map<string, { until: number; markReplayed: boolean }>();

	/**
	 * Capture is about to be turned on for `targetId` (omitted for the top document).
	 * Whatever the browser sends stamped at or before `now` on that stream is history.
	 * `afterGap`: the buffer missed time (a detach, a restart), so history it adds is marked replayed.
	 */
	startReplay(now: number, afterGap: boolean, targetId?: string): void {
		this.replayWindows.set(targetId ?? TOP_STREAM, { until: now, markReplayed: afterGap });
	}

	add(entry: ConsoleCaptureRecord): void {
		let record = entry;
		const win = this.replayWindows.get(entry.targetId ?? TOP_STREAM);
		if (win && entry.timestamp <= win.until) {
			if (entry.timestamp <= this.cutoff) return;
			// Already held: the same message of the same target and document at the same instant.
			const held = this.items.some(
				(e) =>
					e.timestamp === entry.timestamp &&
					e.targetId === entry.targetId &&
					e.contextId === entry.contextId &&
					e.level === entry.level &&
					e.text === entry.text,
			);
			if (held) return;
			if (win.markReplayed) record = { ...entry, replayed: true };
		}
		// Keep entries in oldest-first timestamp order across top-document and OOPIF streams.
		let at = this.items.length;
		while (at > 0 && this.items[at - 1].timestamp > record.timestamp) at--;
		this.items.splice(at, 0, record);
		this.trim();
	}

	private trim(): void {
		if (this.items.length <= MAX_ENTRIES) return;
		const dropped = this.items.splice(0, this.items.length - MAX_ENTRIES);
		for (const e of dropped) this.cutoff = Math.max(this.cutoff, e.timestamp);
	}

	/**
	 * The entries, oldest first, origin-sanitized and stripped of internal metadata.
	 * With `clear`, they are forgotten and a replay will not bring them back.
	 * Set `includeFrames = false` to fail closed on framed entries when no frame policy is supplied.
	 */
	read(clear: boolean, now: number, includeFrames = true): ConsoleEntry[] {
		const out = (includeFrames ? this.items : this.items.filter((e) => !isFramedRecord(e))).map(toPublicEntry);
		if (clear) {
			this.items = [];
			this.cutoff = Math.max(this.cutoff, now);
		}
		return out;
	}

	/**
	 * Like `read`, additionally evaluating `allowUrl` across every framed entry's URL and ancestor chain
	 * before returning origin-sanitized entries. Fails closed on missing/invalid URLs or thrown checks.
	 */
	async readFiltered(
		clear: boolean,
		now: number,
		allowUrl: (url: string) => boolean | Promise<boolean>,
	): Promise<ConsoleEntry[]> {
		const snapshot = this.items.slice();
		if (clear) {
			this.items = [];
			this.cutoff = Math.max(this.cutoff, now);
		}
		const out: ConsoleEntry[] = [];
		for (const e of snapshot) {
			if (isFramedRecord(e)) {
				if (!e.frameUrl) continue;
				const chain = [e.frameUrl, ...(e.ancestorUrls ?? [])];
				let ok = true;
				for (const u of chain) {
					if (!isWebUrl(u)) {
						ok = false;
						break;
					}
					try {
						if (!(await allowUrl(u))) {
							ok = false;
							break;
						}
					} catch {
						ok = false;
						break;
					}
				}
				if (!ok) continue;
			}
			out.push(toPublicEntry(e));
		}
		return out;
	}
}

function isFramedRecord(e: ConsoleCaptureRecord): boolean {
	return e.targetId !== undefined || e.frameUrl !== undefined || (e.ancestorUrls?.length ?? 0) > 0;
}
