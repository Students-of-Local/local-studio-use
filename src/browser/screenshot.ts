import { cdpSend, ensureAttached, getCaptureCover, noteScreenshotScale, type ScreenshotOptions } from "./cdp.js";

/** Chrome caps a single capture surface; taller full-page shots are cut here. */
const MAX_CAPTURE_HEIGHT = 16384;
const SCREENSHOT_TIMEOUT_MS = 20000;

interface LayoutMetrics {
	cssContentSize: { width: number; height: number };
	cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
}

/** Read PNG IHDR or JPEG SOF dimensions without decoding pixels. */
export function imageDimensions(b: Uint8Array, mime: string): { width: number; height: number } | undefined {
	if (mime === "image/png" && b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
		const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
		return { width: v.getUint32(16), height: v.getUint32(20) };
	}
	if (mime !== "image/jpeg" || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
	for (let i = 2; i + 3 < b.length; ) {
		if (b[i++] !== 0xff) continue;
		while (i < b.length && b[i] === 0xff) i++;
		const m = b[i++];
		if (m === 0xd8 || m === 0xd9 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
		const len = (b[i] << 8) | b[i + 1];
		if (len < 2 || i + len > b.length) break;
		if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && len >= 7)
			return { height: (b[i + 3] << 8) | b[i + 4], width: (b[i + 5] << 8) | b[i + 6] };
		i += len;
	}
	return undefined;
}

async function resizeImage(
	base64: string,
	mimeType: string,
	maxWidth?: number,
): Promise<{ data: string; mimeType: string; width: number; height: number }> {
	const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
	// Fast path: CDP clip.scale already scaled the image in the renderer, so header dimensions suffice.
	const dims = imageDimensions(bytes, mimeType);
	if (dims && (!maxWidth || dims.width <= maxWidth)) {
		return { data: base64, mimeType, width: dims.width, height: dims.height };
	}
	const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
	try {
		const scale = maxWidth && bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
		if (scale === 1) return { data: base64, mimeType, width: bitmap.width, height: bitmap.height };
		const width = Math.round(bitmap.width * scale);
		const height = Math.round(bitmap.height * scale);
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Failed to get canvas context");
		ctx.drawImage(bitmap, 0, 0, width, height);
		const blob = await canvas.convertToBlob({ type: mimeType, quality: 0.85 });
		const buffer = new Uint8Array(await blob.arrayBuffer());
		let binary = "";
		for (let i = 0; i < buffer.length; i += 0x8000) {
			binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
		}
		return { data: btoa(binary), mimeType, width, height };
	} finally {
		bitmap.close?.();
	}
}

/**
 * Screenshot of a tab, active or not. Returns base64 without the data URL prefix.
 */
export async function captureScreenshot(
	tabId: number,
	options: ScreenshotOptions = {},
): Promise<{
	data: string;
	mimeType: string;
	width: number;
	height: number;
	/** Size of the captured area in CSS pixels (the units click/drag/hover take). */
	cssWidth: number;
	cssHeight: number;
}> {
	await ensureAttached(tabId);
	const format = options.format ?? "jpeg";
	let css = { width: 0, height: 0 };
	const timeoutMs = options.timeoutMs ?? SCREENSHOT_TIMEOUT_MS;
	const capture = async () => {
		const metrics = await cdpSend<LayoutMetrics>(tabId, "Page.getLayoutMetrics");
		const vv = metrics.cssVisualViewport;
		let rect: { x: number; y: number; width: number; height: number };
		if (options.clip) rect = options.clip;
		else if (options.fullPage)
			rect = {
				x: 0,
				y: 0,
				width: metrics.cssContentSize.width,
				height: Math.min(metrics.cssContentSize.height, MAX_CAPTURE_HEIGHT),
			};
		else rect = { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
		css = { width: rect.width, height: rect.height };
		// clip.scale is relative to CSS pixels: the image is rect.width * scale wide on any DPR.
		const maxWidth = options.maxWidth ?? Math.min(rect.width, 1280);
		const scale = rect.width > maxWidth ? maxWidth / rect.width : 1;
		const params: Record<string, unknown> = {
			format,
			fromSurface: true,
			optimizeForSpeed: true,
			captureBeyondViewport: options.fullPage === true || options.clip !== undefined,
			clip: { ...rect, scale },
		};
		if (format === "jpeg") params.quality = options.quality ?? 75;
		return (await cdpSend<{ data: string }>(tabId, "Page.captureScreenshot", params)).data;
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					new Error(
						`Screenshot timed out after ${Math.round(timeoutMs / 1000)} s: the browser did not paint this background tab. ` +
							"Read the page with read_page / get_page_text instead, or retry.",
					),
				),
			timeoutMs,
		);
	});
	const cover = getCaptureCover();
	let concealed = false;
	try {
		if (cover) {
			await cover.conceal(tabId, "shot", true);
			concealed = true;
		}
		const data = await Promise.race([capture(), timeout]);
		const mimeType = format === "png" ? "image/png" : "image/jpeg";
		const img = await resizeImage(data, mimeType, options.maxWidth ?? Math.min(css.width, 1280));
		if (!options.clip && !options.fullPage && img.width > 0) noteScreenshotScale(tabId, css.width / img.width);
		return { ...img, cssWidth: Math.round(css.width), cssHeight: Math.round(css.height) };
	} finally {
		clearTimeout(timer);
		if (concealed) void cover?.conceal(tabId, "shot", false).catch(() => undefined);
	}
}
