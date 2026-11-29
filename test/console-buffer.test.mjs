// Console capture after a gap: Runtime.enable replays the page's history, and the buffer must keep
// what it has, add what it missed (marked replayed), and not bring back what was read and cleared.
import assert from "node:assert/strict";
import test from "node:test";
import { ConsoleBuffer, MAX_ENTRIES } from "../src/browser/console-buffer.ts";

const e = (text, timestamp, contextId = 1, level = "log") => ({ text, timestamp, contextId, level });
const texts = (entries) => entries.map((x) => x.text);

test("a replayed entry already in the buffer (same time and document) is not added twice", () => {
	const b = new ConsoleBuffer();
	b.add(e("one", 100));
	b.startReplay(1000, true);
	b.add(e("one", 100));
	b.add(e("two", 200));
	const out = b.read(false, 2000);
	assert.deepEqual(texts(out), ["one", "two"]);
	assert.equal(out[0].replayed, undefined);
	assert.equal(out[1].replayed, true);
	assert.equal(out[1].timestamp, 200, "the page's time, not the replay's");
});

test("the same text from a new page during the gap is kept, not mistaken for the old entry", () => {
	const b = new ConsoleBuffer();
	b.add(e("ready", 100, 1));
	b.startReplay(1000, true);
	b.add(e("ready", 500, 2));
	assert.deepEqual(
		b.read(false, 2000).map((x) => [x.text, x.contextId === undefined, x.replayed]),
		[["ready", true, undefined], ["ready", true, true]],
	);
});

test("messages that were read and cleared do not come back in a replay", () => {
	const b = new ConsoleBuffer();
	b.add(e("old", 100));
	assert.deepEqual(texts(b.read(true, 150)), ["old"]);
	b.startReplay(1000, true);
	b.add(e("old", 100));
	b.add(e("during-gap", 300));
	assert.deepEqual(texts(b.read(false, 2000)), ["during-gap"]);
});

test("history older than the capped buffer is not added back as if from the gap", () => {
	const b = new ConsoleBuffer();
	for (let i = 1; i <= MAX_ENTRIES + 10; i++) b.add(e(`m${i}`, i));
	b.startReplay(10_000, true);
	for (let i = 1; i <= 10; i++) b.add(e(`m${i}`, i));
	const out = b.read(false, 20_000);
	assert.equal(out.length, MAX_ENTRIES);
	assert.equal(out[0].text, "m11");
	assert.ok(out.every((x) => !x.replayed));
});

test("after a restart the buffer is empty and everything replayed is marked replayed", () => {
	const b = new ConsoleBuffer();
	b.startReplay(1000, true);
	b.add(e("before-restart", 100));
	b.add(e("also-before", 200));
	assert.ok(b.read(false, 2000).every((x) => x.replayed === true));
});

test("the first start keeps history unmarked, and live entries after it are plain", () => {
	const b = new ConsoleBuffer();
	b.startReplay(1000, false);
	b.add(e("history", 100));
	b.add(e("live", 1500));
	const out = b.read(false, 2000);
	assert.deepEqual(texts(out), ["history", "live"]);
	assert.ok(out.every((x) => x.replayed === undefined));
});

test("the context id is internal: reads do not show it", () => {
	const b = new ConsoleBuffer();
	b.add(e("x", 1, 7));
	assert.equal("contextId" in b.read(false, 2)[0], false);
});

test("multi-stream OOPIF replay keeps chronological order, trims oldest globally, and strips raw URLs and internal fields", () => {
	const b = new ConsoleBuffer();
	b.startReplay(5000, false);
	// Top document logs 299 entries at t = 2001..2299, then two OOPIFs replay older boot logs at t = 1500 and t = 1000.
	for (let i = 1; i < MAX_ENTRIES; i++) b.add(e(`top-${i}`, 2000 + i));
	b.add({
		level: "log",
		text: "oof-b",
		timestamp: 1500,
		contextId: 1,
		targetId: "t-b",
		frameUrl: "https://b.example/embed?token=secret",
		ancestorUrls: ["https://parent.example/host"],
	});
	b.add({
		level: "log",
		text: "oof-a",
		timestamp: 1000,
		contextId: 1,
		targetId: "t-a",
		frameUrl: "https://a.example/embed?token=secret",
	});
	const out = b.read(false, 6000);
	assert.equal(out.length, MAX_ENTRIES);
	// Globally oldest (oof-a at t=1000) was trimmed; oof-b at t=1500 is preserved first, followed by top-1..299.
	assert.equal(out[0].text, "oof-b");
	assert.equal(out[0].frame, "https://b.example");
	assert.equal("frameUrl" in out[0], false);
	assert.equal("ancestorUrls" in out[0], false);
	assert.equal("targetId" in out[0], false);
	assert.equal(out[1].text, "top-1");
});

test("per-stream replay windows isolate OOPIF cutoff and markReplayed, and readFiltered fails closed on incomplete framed records", async () => {
	const b = new ConsoleBuffer();
	// Top stream had a gap replay, setting markReplayed=true for top only.
	b.startReplay(1000, true);
	b.add({ level: "log", text: "top-gap", timestamp: 900, contextId: 1 });
	b.add({
		level: "log",
		text: "oof-cleared",
		timestamp: 1200,
		contextId: 2,
		targetId: "t-1",
		frameUrl: "https://a.example/x",
	});
	// Clear advances cutoff to 1500.
	b.read(true, 1500);
	// Re-enabling the OOPIF later without a gap replays history up to 2000: cleared entry <= 1500 is dropped,
	// newer history (1600) is kept WITHOUT inheriting top's stale markReplayed=true.
	b.startReplay(2000, false, "t-1");
	b.add({
		level: "log",
		text: "oof-cleared",
		timestamp: 1200,
		contextId: 2,
		targetId: "t-1",
		frameUrl: "https://a.example/x",
	});
	b.add({
		level: "log",
		text: "oof-fresh",
		timestamp: 1600,
		contextId: 2,
		targetId: "t-1",
		frameUrl: "https://a.example/x",
	});
	// Malformed framed record with targetId but empty frameUrl must fail closed in readFiltered and read(..., false).
	b.add({ level: "log", text: "malformed-framed", timestamp: 1700, contextId: 3, targetId: "t-bad", frameUrl: "" });
	b.add({ level: "log", text: "top-live", timestamp: 1800, contextId: 1 });

	const topOnly = b.read(false, 2500, false);
	assert.deepEqual(
		topOnly.map((e) => e.text),
		["top-live"],
	);
	const filtered = await b.readFiltered(false, 2500, () => true);
	assert.deepEqual(
		filtered.map((e) => ({ text: e.text, replayed: e.replayed })),
		[
			{ text: "oof-fresh", replayed: undefined },
			{ text: "top-live", replayed: undefined },
		],
	);
});
