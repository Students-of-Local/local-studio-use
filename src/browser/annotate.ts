/**
 * Set-of-marks annotation for screenshots: draws interactive element bounding boxes and ref badges
 * directly onto the captured bitmap in OffscreenCanvas inside the service worker, so the page DOM
 * is never mutated, strict CSP cannot block it, and cross-origin iframe refs appear cleanly.
 */
import type { ScreenshotAnnotation } from "../bridge/format.js";
import type { Snapshot, SnapshotNode } from "./page.js";

export type { ScreenshotAnnotation };

/** Max boxes drawn onto one screenshot so dense pages remain legible. */
export const MAX_ANNOTATIONS = 100;

export interface AnnotationBox {
	ref: string;
	role: string;
	name: string;
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface AnnotateClip {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface ShotGeometry {
	width: number;
	height: number;
	cssWidth: number;
	cssHeight: number;
}

/**
 * Project interactive snapshot nodes into screenshot pixel boxes and center coordinates.
 * Pure geometry so unit tests can verify viewport, fullPage, clip, and scaling directly.
 */
export function computeAnnotationBoxes(
	nodes: readonly SnapshotNode[],
	viewport: Snapshot["viewport"],
	shot: ShotGeometry,
	options: { fullPage?: boolean; clip?: AnnotateClip } = {},
): { boxes: AnnotationBox[]; annotations: ScreenshotAnnotation[] } {
	if (shot.width <= 0 || shot.height <= 0 || shot.cssWidth <= 0 || shot.cssHeight <= 0) {
		return { boxes: [], annotations: [] };
	}
	const sx = shot.width / shot.cssWidth;
	const sy = shot.height / shot.cssHeight;
	const boxes: AnnotationBox[] = [];
	const annotations: ScreenshotAnnotation[] = [];

	for (const node of nodes) {
		if (boxes.length >= MAX_ANNOTATIONS) break;
		if (!node.ref || node.width <= 0 || node.height <= 0) continue;
		if (!options.fullPage && !options.clip && !node.visible) continue;

		const nodeLeft = node.x - node.width / 2;
		const nodeTop = node.y - node.height / 2;
		let relLeft: number;
		let relTop: number;
		if (options.clip) {
			relLeft = nodeLeft + viewport.scrollX - options.clip.x;
			relTop = nodeTop + viewport.scrollY - options.clip.y;
		} else if (options.fullPage) {
			relLeft = nodeLeft + viewport.scrollX;
			relTop = nodeTop + viewport.scrollY;
		} else {
			relLeft = nodeLeft;
			relTop = nodeTop;
		}

		const pxLeft = relLeft * sx;
		const pxTop = relTop * sy;
		const pxRight = (relLeft + node.width) * sx;
		const pxBottom = (relTop + node.height) * sy;

		// Skip boxes completely outside the captured image.
		if (pxRight <= 0 || pxBottom <= 0 || pxLeft >= shot.width || pxTop >= shot.height) continue;

		const left = Math.max(0, pxLeft);
		const top = Math.max(0, pxTop);
		const right = Math.min(shot.width, pxRight);
		const bottom = Math.min(shot.height, pxBottom);
		const width = right - left;
		const height = bottom - top;
		if (width < 2 || height < 2) continue;

		const box: AnnotationBox = {
			ref: node.ref,
			role: node.role,
			name: node.name,
			left,
			top,
			width,
			height,
		};
		boxes.push(box);
		annotations.push({
			ref: node.ref,
			role: node.role,
			name: node.name,
			x: Math.round(left + width / 2),
			y: Math.round(top + height / 2),
			width: Math.round(width),
			height: Math.round(height),
		});
	}

	return { boxes, annotations };
}

function colorForRole(role: string): string {
	switch (role) {
		case "textbox":
		case "searchbox":
		case "combobox":
		case "spinbutton":
			return "#2563eb";
		case "checkbox":
		case "radio":
		case "switch":
		case "slider":
			return "#059669";
		case "button":
		case "link":
		case "tab":
		case "menuitem":
		case "option":
			return "#dc2626";
		default:
			return "#d97706";
	}
}

interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

function overlaps(a: Rect, b: Rect): boolean {
	return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Place a ref pill near the box's top-left without covering an earlier pill when space allows. */
function placeBadge(box: AnnotationBox, w: number, h: number, maxW: number, maxH: number, used: Rect[]): Rect {
	const clamp = (x: number, y: number): Rect => ({
		x: Math.max(0, Math.min(maxW - w, Math.round(x))),
		y: Math.max(0, Math.min(maxH - h, Math.round(y))),
		w,
		h,
	});
	const candidates: Rect[] = [
		clamp(box.left, box.top - h),
		clamp(box.left, box.top),
		clamp(box.left + box.width - w, box.top - h),
		clamp(box.left + box.width - w, box.top),
		clamp(box.left, box.top + box.height),
	];
	for (const c of candidates) {
		if (!used.some((u) => overlaps(c, u))) return c;
	}
	return candidates[0];
}

/**
 * Draw bounding boxes and ref badges onto a base64 screenshot image in OffscreenCanvas.
 * Leaves the image untouched when `boxes` is empty.
 */
export async function annotateImage(
	shot: { data: string; mimeType: string; width: number; height: number },
	boxes: readonly AnnotationBox[],
): Promise<{ data: string; mimeType: string; width: number; height: number }> {
	if (boxes.length === 0) return shot;
	const bytes = Uint8Array.from(atob(shot.data), (c) => c.charCodeAt(0));
	const bitmap = await createImageBitmap(new Blob([bytes], { type: shot.mimeType }));
	const width = bitmap.width;
	const height = bitmap.height;
	const canvas = new OffscreenCanvas(width, height);
	const ctx = canvas.getContext("2d");
	try {
		if (!ctx) throw new Error("Failed to get canvas context");
		ctx.drawImage(bitmap, 0, 0);
	} finally {
		bitmap.close();
	}

	const fontSize = 11;
	const padX = 3;
	const badgeH = fontSize + 4;
	ctx.font = `bold ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
	ctx.textBaseline = "middle";
	ctx.lineWidth = 2;

	// Draw boxes first, then badges on top so labels are never crossed by another box border.
	for (const box of boxes) {
		ctx.strokeStyle = colorForRole(box.role);
		ctx.strokeRect(
			Math.round(box.left) + 0.5,
			Math.round(box.top) + 0.5,
			Math.max(1, Math.round(box.width) - 1),
			Math.max(1, Math.round(box.height) - 1),
		);
	}

	const used: Rect[] = [];
	for (const box of boxes) {
		const textW = Math.ceil(ctx.measureText(box.ref).width);
		const badgeW = textW + padX * 2;
		const rect = placeBadge(box, badgeW, badgeH, width, height, used);
		used.push(rect);
		ctx.fillStyle = colorForRole(box.role);
		ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
		ctx.fillStyle = "#ffffff";
		ctx.fillText(box.ref, rect.x + padX, rect.y + rect.h / 2 + 0.5);
	}

	const blob = await canvas.convertToBlob({
		type: shot.mimeType,
		...(shot.mimeType === "image/jpeg" ? { quality: 0.85 } : {}),
	});
	const buffer = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	for (let i = 0; i < buffer.length; i += 0x8000) {
		binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
	}
	return { data: btoa(binary), mimeType: shot.mimeType, width, height };
}
