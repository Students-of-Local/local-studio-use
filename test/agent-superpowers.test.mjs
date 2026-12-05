import assert from "node:assert/strict";
import { test } from "node:test";
import { diffSnapshot, formatSnapshot } from "../src/bridge/format.ts";
import { normalizeStep } from "../src/bridge/tools.ts";
import { refPoint } from "../src/browser/page.ts";

function makeSnap(url, title, nodes, scrollY = 0) {
	return {
		url,
		title,
		viewport: { width: 1280, height: 800, scrollY, pageHeight: 2400 },
		nodes,
		text: "Body text",
	};
}

test("diffSnapshot reports unchanged page, compact deltas with >90% token savings, and falls back on navigation or heavy churn", () => {
	const baseNodes = Array.from({ length: 200 }, (_, i) => ({
		ref: `e${i + 1}`,
		role: i % 2 === 0 ? "button" : "textbox",
		name: `Control number ${i + 1}`,
		visible: true,
	}));
	const snap1 = makeSnap("https://app.example/dashboard", "Dashboard", baseNodes);
	const same = diffSnapshot(snap1, makeSnap("https://app.example/dashboard", "Dashboard", baseNodes));
	assert.match(same, /^Page unchanged: Dashboard \| https:\/\/app\.example\/dashboard/);

	// Mutate 1 control, add 1 control, remove 1 control out of 200.
	const updatedNodes = [
		...baseNodes.slice(0, 199).map((n) => (n.ref === "e2" ? { ...n, value: "Ada Lovelace" } : n)),
		{ ref: "e201", role: "button", name: "Confirm order", visible: true },
	];
	const snap2 = makeSnap("https://app.example/dashboard", "Dashboard", updatedNodes);
	const diff = diffSnapshot(snap1, snap2);
	assert.ok(diff, "expected compact diff");
	assert.match(diff, /unchanged: 198, added: 1, changed: 1, removed: 1/);
	assert.match(diff, /Added:\ne201 button "Confirm order"/);
	assert.match(diff, /Changed:\ne2 textbox "Control number 2" value="Ada Lovelace"/);
	assert.match(diff, /Removed:\ne200 textbox "Control number 200"/);
	const fullLen = formatSnapshot(snap2).length;
	assert.ok(diff.length < fullLen * 0.1, `diff (${diff.length} chars) should be <10% of full snapshot (${fullLen} chars)`);

	// Navigation to a different path falls back to full snapshot.
	assert.equal(diffSnapshot(snap1, makeSnap("https://app.example/settings", "Settings", updatedNodes)), undefined);

	// >60% churn on a large page falls back to full snapshot.
	const replaced = Array.from({ length: 50 }, (_, i) => ({
		ref: `e${i + 500}`,
		role: "button",
		name: `Fresh ${i}`,
		visible: true,
	}));
	assert.equal(diffSnapshot(snap1, makeSnap("https://app.example/dashboard", "Dashboard", replaced)), undefined);
});

test("normalizeStep accepts fill steps for multi-step actions batches", () => {
	assert.deepEqual(normalizeStep({ fill: { ref: "e1", value: "Ada" } }, 0), ["fill", { ref: "e1", value: "Ada" }]);
	assert.deepEqual(normalizeStep({ fill: { selector: "#email", value: "ada@example.com" } }, 1), [
		"fill",
		{ selector: "#email", value: "ada@example.com" },
	]);
});

test("refPoint includes covering overlay ref and dismiss button ref when blocked by a modal", () => {
	const closeBtn = {
		nodeType: 1,
		tagName: "BUTTON",
		textContent: "Close",
		getAttribute: (k) => (k === "aria-label" ? "Close" : null),
		matches: () => false,
	};
	const dialog = {
		nodeType: 1,
		tagName: "DIV",
		textContent: "Cookie preferences Close",
		getAttribute: (k) => (k === "role" ? "dialog" : null),
		matches: () => false,
		closest: () => dialog,
		querySelectorAll: () => [closeBtn],
		parentNode: null,
	};
	const refs = new Map([
		["e7", dialog],
		["e9", closeBtn],
	]);
	const doc = {
		defaultView: { __localStudioRefs: refs },
		location: { href: "https://shop.example/" },
		elementFromPoint: () => dialog,
	};
	const target = {
		nodeType: 1,
		tagName: "BUTTON",
		ownerDocument: doc,
		getRootNode: () => doc,
		getClientRects: () => [{ left: 10, top: 10, width: 100, height: 40 }],
		getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }),
		matches: () => false,
		parentNode: null,
	};
	const res = refPoint(target);
	assert.ok("cover" in res, JSON.stringify(res));
	assert.match(res.cover, /\[e7\]/);
	assert.match(res.cover, /\(dismiss with e9 "Close"\)/);
});
