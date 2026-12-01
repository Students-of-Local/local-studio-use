/**
 * A host's own sections in the side panel (docs/host-contract.md, rules 16 to 19): under the host's label in the More
 * menu, each opening in place of the chat. A `frame` is the host's loopback page in a sandboxed iframe with no
 * same-origin access, sent the panel's colors on load and on every theme change; `cards` are text with link buttons.
 * Nothing a host wrote runs in the extension.
 */

import { icon } from "@mariozechner/mini-lit";
import { html, nothing, type TemplateResult } from "lit";
import type { IconNode } from "lucide";
import type { HeaderMenuItem } from "../components/HeaderMenu.js";
import type { request } from "../connect/client.js";
import type { Link } from "../links/parse.js";
import {
	activeLayout,
	checkSavedPanels,
	type HostAction,
	type HostPanelEntry,
	type HostSection,
	type HostSettingsLayout,
	hostMenu,
	isLoopbackUrl,
	themeMessage,
} from "./model.js";

/**
 * What this module uses from the panel's first file, passed in rather than imported: an import from here would split
 * the chunks the panel opens with and push it over its size budget (test/panel-size.test.mjs).
 */
export interface PanelParts {
	/** src/links/parse.ts */
	parseLink: (text: string) => Link | undefined;
	/** src/connect/client.ts */
	request: typeof request;
}

/**
 * lucide's ArrowLeft and PanelsTopLeft (v0.544), copied: importing lucide from here splits the panel's opening chunk
 * of lit and icons in two, which costs about 340 bytes at open (test/panel-size.test.mjs).
 */
const ArrowLeft: IconNode = [
	["path", { d: "m12 19-7-7 7-7" }],
	["path", { d: "M19 12H5" }],
];
const PanelsTopLeft: IconNode = [
	["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
	["path", { d: "M3 9h18" }],
	["path", { d: "M9 21V9" }],
];

let entries: HostPanelEntry[] = [];
let parts: PanelParts | undefined;
let redraw = () => {};
let shown: { host: string; label: string; section: HostSection } | undefined;

/**
 * Read host-panel.json through the helper. No helper, or one from before host panels: no host sections. `rerender`
 * redraws the panel, here and when a host section opens or closes.
 */
export async function start(rerender: () => void, from: PanelParts): Promise<void> {
	parts = from;
	redraw = rerender;
	followTheme();
	try {
		// host-panel.json as the helper read it, `{hosts: [...]}`, checked again here.
		entries = checkSavedPanels((await from.request<{ hosts: unknown[] }>("hostPanel")).hosts);
	} catch {
		entries = [];
	}
	redraw();
}

/** The Settings layout the newest host set, for src/dialogs/settings-sections.ts. */
export const hostSettingsLayout = (): HostSettingsLayout | undefined => activeLayout(entries);

/** The menu rows: each host's sections under its label. */
export function menu(): HeaderMenuItem[] {
	return hostMenu(entries).flatMap(({ host, label, sections }) =>
		sections.map(
			(section, i): HeaderMenuItem => ({
				label: section.title,
				icon: PanelsTopLeft,
				...(i === 0 ? { separator: true, heading: html`<div class="tk-menu-heading">${label}</div>` } : {}),
				run: () => {
					shown = { host, label, section };
					redraw();
				},
			}),
		),
	);
}

/** The colors the panel shows: src/appearance/apply.ts paints them inline on <html>, and nothing else writes there. */
export function paintedTheme(): { dark: boolean; variables: Record<string, string> } {
	const root = document.documentElement;
	const variables: Record<string, string> = {};
	for (let i = 0; i < root.style.length; i++) {
		const name = root.style.item(i);
		variables[name] = root.style.getPropertyValue(name);
	}
	return { dark: root.classList.contains("dark"), variables };
}

function postTheme(frame: HTMLIFrameElement): void {
	const { dark, variables } = paintedTheme();
	// The frame's origin is opaque (no allow-same-origin), so "*" is the only target that reaches it; colors are all it gets.
	frame.contentWindow?.postMessage(themeMessage(dark, variables), "*");
}

/** Every paint (a new choice, a preview, the light or dark switch) changes <html>'s style or class: frames follow. */
let watching = false;
function followTheme(): void {
	if (watching) return;
	watching = true;
	new MutationObserver(() => {
		for (const frame of document.querySelectorAll<HTMLIFrameElement>("iframe[data-host-frame]")) postTheme(frame);
	}).observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
}

function action(a: HostAction): TemplateResult | typeof nothing {
	if (isLoopbackUrl(a.open))
		return html`<button type="button" class="tk-link" @click=${() => void chrome.tabs.create({ url: a.open })}>
			<span class="min-w-0 truncate">${a.label}</span>
		</button>`;
	// A localstudio: link is drawn by the panel's own link button (registered by src/links/LinkButton.ts at start), which
	// names what it does. A Shortcut runs a command,
	// which rule 18 forbids, and anything the panel doesn't know as a link draws nothing.
	const link = parts?.parseLink(a.open);
	return link && link.kind !== "shortcut" ? html`<local-studio-link .link=${link}></local-studio-link>` : nothing;
}

function body(section: HostSection): TemplateResult {
	if (section.kind === "frame")
		return isLoopbackUrl(section.url)
			? html`<iframe
					data-host-frame
					class="flex-1 min-h-0 w-full border-0"
					sandbox="allow-scripts allow-forms"
					referrerpolicy="no-referrer"
					title=${section.title}
					src=${section.url}
					@load=${(e: Event) => postTheme(e.target as HTMLIFrameElement)}
				></iframe>`
			: html``;
	return html`<div class="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
		${section.cards.map(
			(card) => html`<div class="rounded-md border border-border bg-card p-3">
				<h3 class="text-sm font-semibold">${card.title}</h3>
				<p class="mt-1 text-sm text-muted-foreground whitespace-pre-line">${card.body}</p>
				${card.actions.length ? html`<div class="mt-2 flex flex-wrap gap-1.5">${card.actions.map(action)}</div>` : nothing}
			</div>`,
		)}
	</div>`;
}

/**
 * The open host section, drawn in place of the chat; undefined when none is open. The chat stays mounted after it and
 * src/app.css hides it (`[data-host-section] ~ pi-chat-panel`), which costs the panel's first file nothing.
 */
export function view(): TemplateResult | undefined {
	if (!shown) return undefined;
	const { label, section } = shown;
	const close = () => {
		shown = undefined;
		redraw();
	};
	return html`<section class="flex-1 min-h-0 flex flex-col" aria-label=${`${label}: ${section.title}`} data-testid="host-section" data-host-section>
		<div class="flex items-center gap-1 px-2 h-10 border-b border-border shrink-0">
			<button type="button" class="tk-icon-btn" aria-label="Back to chat" data-tip="Back to chat" @click=${close}>
				${icon(ArrowLeft, "sm")}
			</button>
			<h2 class="text-sm font-semibold truncate">${section.title}</h2>
			<span class="text-xs text-muted-foreground truncate">${label}</span>
		</div>
		${body(section)}
	</section>`;
}
