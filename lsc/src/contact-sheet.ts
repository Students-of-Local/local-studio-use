import { PNG } from "pngjs";
import type { ZeroExtPage } from "./browser.ts";

type Preview = Pick<ZeroExtPage, "targetId" | "thumbnail">;
const gap = 12, band = 36;
const digits = [
	[4, 12, 4, 4, 4, 4, 14], [14, 17, 1, 2, 4, 8, 31], [30, 1, 1, 14, 1, 1, 30],
	[2, 6, 10, 18, 31, 2, 2], [31, 16, 16, 30, 1, 1, 30], [6, 8, 16, 30, 17, 17, 14],
];

// Local pixel labels keep browser content out of the trusted margin. No system fonts needed.
function label(sheet: PNG, x: number, y: number, index: number, count: number) {
	const rect = (left: number, top: number, w: number, h: number, color: string) => {
		const rgba = Buffer.from(color, "hex");
		for (let row = 0; row < h; row++) {
			const offset = ((y - band + top + row) * sheet.width + x + left) * 4;
			sheet.data.fill(rgba, offset, offset + w * 4);
		}
	};
	rect(0, 1, 31, 31, "3266e5ff");
	digits[index].forEach((bits, row) => {
		for (let col = 0; col < 5; col++) if (bits & (16 >> col)) rect(8 + col * 3, 6 + row * 3, 3, 3, "ffffffff");
	});
	for (let i = 0; i < count; i++) rect(44 + i * 18, 15, 13, 3, i === index ? "90afffff" : "41506aff");
}

function decode(data: string, width: number, height: number) {
	if (data.length > 2_000_000) throw new Error("Oversized tab preview");
	const bytes = Buffer.from(data, "base64");
	if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR" ||
		bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height || bytes[24] !== 8) {
		throw new Error("Unexpected tab preview dimensions or format");
	}
	return PNG.sync.read(bytes);
}

export async function contactSheet(tabs: string[], connect: (id: string) => Promise<Preview>, signal: AbortSignal) {
	if (!Array.isArray(tabs) || tabs.length < 2 || tabs.length > 6 || new Set(tabs).size !== tabs.length ||
		tabs.some(id => typeof id !== "string" || !id.trim() || id.length > 128)) {
		throw new Error("Select 2 to 6 distinct tab IDs from browse_tabs.");
	}
	signal.throwIfAborted();
	const pages = await Promise.all(tabs.map(id => connect(id)));
	if (pages.some((p, i) => p.targetId !== tabs[i])) throw new Error("Tab identity changed. Check browse_tabs.");
	const cols = tabs.length > 4 ? 3 : 2;
	const rows = Math.ceil(tabs.length / cols);
	const scale = cols === 3 ? 0.375 : 0.5;
	const width = 1280 * scale, height = 800 * scale;
	signal.throwIfAborted();
	// Drain the entire bounded group before the MCP handler releases its exclusive browser gate.
	const results = await Promise.allSettled(pages.map(async p => p.thumbnail(scale, signal)));
	signal.throwIfAborted();
	const sheet = new PNG({ width: cols * (width + gap) + gap, height: rows * (height + band + gap) + gap });
	sheet.data.fill(Buffer.from("101928ff", "hex"));
	const tiles = results.map((result, i) => {
		if (result.status === "rejected") throw new Error(`Preview ${i + 1} failed. Refresh browse_tabs before retrying.`);
		const frame = decode(result.value, width, height);
		const row = Math.floor(i / cols);
		const offset = row === rows - 1 && tabs.length % cols ? (width + gap) / 2 : 0;
		const x = gap + (i % cols) * (width + gap) + offset;
		const y = gap + band + row * (height + band + gap);
		PNG.bitblt(frame, sheet, 0, 0, width, height, x, y);
		label(sheet, x, y, i, tabs.length);
		return { number: i + 1, tab: tabs[i], x, y, width, height };
	});
	// Preserve RGBA to skip a full image conversion. RLE balloons flat non-gray backgrounds.
	const png = PNG.sync.write(sheet, { deflateLevel: 2, deflateStrategy: 0, filterType: 0 });
	if (png.length > 6 * 1024 * 1024) throw new Error("Contact sheet too large. Select fewer tabs.");
	return { base64: png.toString("base64"), tiles };
}
