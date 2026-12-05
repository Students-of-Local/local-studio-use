import assert from "node:assert/strict";
import { test } from "node:test";
import { rankMatches } from "../src/bridge/find.ts";
import { formatNodes } from "../src/bridge/format.ts";
import { normalizeStep } from "../src/bridge/tools.ts";

test("normalizeStep accepts fill steps for batched form filling", () => {
	assert.deepEqual(normalizeStep({ fill: { ref: "e1", value: "Ada Lovelace" } }, 0), [
		"fill",
		{ ref: "e1", value: "Ada Lovelace" },
	]);
});

test("formatNodes renders select options and duplicate row context", () => {
	const out = formatNodes(
		[
			{
				ref: "e1",
				role: "combobox",
				name: "Plan",
				value: "Free",
				options: ["Free", "Team", "Enterprise"],
				visible: true,
			},
			{
				ref: "e2",
				role: "button",
				name: "Approve",
				context: "Invoice #3307 $420",
				visible: true,
			},
		],
		"https://app.example/billing",
	);
	assert.match(out, /e1 combobox "Plan" value="Free" options=\["Free","Team","Enterprise"\]/);
	assert.match(out, /e2 button "Approve" \(in "Invoice #3307 \$420"\)/);
});

test("rankMatches disambiguates repeated row buttons by row context", () => {
	const nodes = [
		{ ref: "e1", role: "button", name: "Approve", context: "Invoice #3305 $110", visible: true },
		{ ref: "e2", role: "button", name: "Approve", context: "Invoice #3307 $420", visible: true },
		{ ref: "e3", role: "button", name: "Approve", context: "Invoice #3309 $90", visible: true },
	];
	const hits = rankMatches(nodes, "approve 3307", 5);
	assert.equal(hits[0]?.ref, "e2");
});
