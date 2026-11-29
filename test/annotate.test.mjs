import assert from "node:assert/strict";
import test from "node:test";
import { formatAnnotationsLegend } from "../src/bridge/format.ts";
import { computeAnnotationBoxes, MAX_ANNOTATIONS } from "../src/browser/annotate.ts";

const VIEWPORT = { width: 1280, height: 800, scrollX: 0, scrollY: 400, pageHeight: 2400 };

test("computeAnnotationBoxes projects visible viewport nodes into scaled screenshot pixels", () => {
	const nodes = [
		{ ref: "e1", role: "button", name: "Sign in", x: 200, y: 100, width: 120, height: 40, visible: true },
		{ ref: "e2", role: "textbox", name: "Hidden", x: 100, y: 50, width: 80, height: 30, visible: false },
		{ ref: "e3", role: "link", name: "Offscreen", x: 200, y: 1200, width: 100, height: 20, visible: true },
		{ ref: "fk3z9e4", role: "button", name: "Pay", x: 640, y: 400, width: 160, height: 40, visible: true },
	];
	// Half-width downscaled screenshot (640x400 for 1280x800 CSS viewport).
	const { boxes, annotations } = computeAnnotationBoxes(nodes, VIEWPORT, {
		width: 640,
		height: 400,
		cssWidth: 1280,
		cssHeight: 800,
	});
	assert.deepEqual(
		boxes.map((b) => b.ref),
		["e1", "fk3z9e4"],
	);
	assert.deepEqual(annotations[0], { ref: "e1", role: "button", name: "Sign in", x: 100, y: 50, width: 60, height: 20 });
	assert.deepEqual(annotations[1], { ref: "fk3z9e4", role: "button", name: "Pay", x: 320, y: 200, width: 80, height: 20 });
});

test("computeAnnotationBoxes offsets by scroll position for fullPage and clip captures", () => {
	const nodes = [
		// Viewport y=100 while scrollY=400 -> document y=500.
		{ ref: "e1", role: "button", name: "Save", x: 300, y: 100, width: 100, height: 40, visible: true },
	];
	const full = computeAnnotationBoxes(
		nodes,
		VIEWPORT,
		{ width: 1280, height: 2400, cssWidth: 1280, cssHeight: 2400 },
		{ fullPage: true },
	);
	assert.equal(full.annotations.length, 1);
	assert.equal(full.annotations[0].y, 500);

	const clipped = computeAnnotationBoxes(
		nodes,
		VIEWPORT,
		{ width: 400, height: 300, cssWidth: 400, cssHeight: 300 },
		{ clip: { x: 200, y: 450, width: 400, height: 300 } },
	);
	assert.equal(clipped.annotations.length, 1);
	assert.deepEqual(
		{ x: clipped.annotations[0].x, y: clipped.annotations[0].y },
		{ x: 100, y: 50 },
	);
});

test("computeAnnotationBoxes caps at MAX_ANNOTATIONS and formatAnnotationsLegend formats compactly", () => {
	const nodes = Array.from({ length: MAX_ANNOTATIONS + 25 }, (_, i) => ({
		ref: `e${i + 1}`,
		role: "button",
		name: `Item ${i + 1}`,
		x: 50 + (i % 10) * 100,
		y: 50 + Math.floor(i / 10) * 40,
		width: 80,
		height: 30,
		visible: true,
	}));
	const { annotations } = computeAnnotationBoxes(nodes, VIEWPORT, {
		width: 1280,
		height: 800,
		cssWidth: 1280,
		cssHeight: 800,
	});
	assert.equal(annotations.length, MAX_ANNOTATIONS);
	const legend = formatAnnotationsLegend(annotations.slice(0, 2));
	assert.match(legend, /Annotated elements \(2, use ref with click\/fill\/type\):/);
	assert.match(legend, /e1 button "Item 1" \(50, 50\)/);
	assert.equal(formatAnnotationsLegend([]), "");
});
