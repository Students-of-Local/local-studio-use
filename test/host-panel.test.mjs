// A host's own panel sections and Settings layout (docs/host-contract.md, rules 15 to 19, cases 9, 11, 19 and 20): the pure
// layout and URL checks, and the panel drawing a frame sandboxed and sending it the theme on load and on change.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Window } from "happy-dom";
import { appearanceVariables } from "../src/appearance/tokens.ts";
import { parseLink, SECTIONS } from "../src/links/parse.ts";
import {
	activeLayout,
	checkHostPanel,
	checkSavedPanels,
	DEFAULT_SETTINGS_GROUPS,
	hostMenu,
	isLoopbackUrl,
	SETTINGS_SECTION_IDS,
	settingsLayout,
	themeMessage,
} from "../src/host-panel/model.ts";
import { installFakeChrome } from "./fake-chrome.mjs";

const layout = (settings) => ({ hide: [], order: [], rename: {}, ...settings });
const ids = (groups) => groups.map((g) => g.map((s) => s.id));

test("the loopback check takes http on 127.0.0.1, [::1] and localhost at any port, and nothing else", () => {
	for (const url of ["http://127.0.0.1:18100/x", "http://localhost/", "http://[::1]:9/a?b#c", "http://LOCALHOST:80/"])
		assert.equal(isLoopbackUrl(url), true, url);
	for (const url of [
		"https://example.com/x",
		"https://127.0.0.1/x",
		"http://127.0.0.1.example.com/",
		"http://localhost.example.com/",
		"http://user@127.0.0.1/",
		"http://10.0.0.1/",
		"ws://127.0.0.1/",
		"file:///etc/hosts",
		"javascript:alert(1)",
		"//127.0.0.1/",
		"",
		42,
	])
		assert.equal(isLoopbackUrl(url), false, String(url));
});

test("the Settings ids are the sections Settings draws and the ones a localstudio://settings link names", () => {
	assert.deepEqual(DEFAULT_SETTINGS_GROUPS.flat(), [...SETTINGS_SECTION_IDS]);
	assert.deepEqual(Object.keys(SECTIONS), [...SETTINGS_SECTION_IDS]);
	assert.deepEqual(ids(settingsLayout()), DEFAULT_SETTINGS_GROUPS.map((g) => [...g]), "no host: the panel's own groups");
});

test("case 9: hiding sites and costs hides costs and keeps sites; agents and privacy can't be hidden either", () => {
	const flat = (s) => ids(settingsLayout(layout(s))).flat();
	assert.ok(!flat({ hide: ["sites", "costs"] }).includes("costs"));
	assert.ok(flat({ hide: ["sites", "costs"] }).includes("sites"));
	const all = flat({ hide: [...SETTINGS_SECTION_IDS] });
	assert.deepEqual(all, ["agents", "sites", "privacy"]);
});

test("order puts the named sections first, the rest keep their groups; rename gives a title; unknown ids are ignored", () => {
	const out = settingsLayout(
		layout({ hide: ["costs", "dictation", "inbox"], order: ["agents", "sites", "providers", "agents", "inbox", "costs"], rename: { providers: "Models", threads: "Chats" } }),
	);
	assert.deepEqual(ids(out), [["agents", "sites", "providers"], ["connections"], ["skills"], ["privacy", "appearance", "about"]]);
	assert.deepEqual(out[0][2], { id: "providers", title: "Models" });
	assert.ok(out.flat().every((s) => s.id === "providers" || s.title === undefined));
});

test("case 19: renaming privacy to Legal shows it as Privacy; agents and sites keep their names too", () => {
	const raw = { rename: { privacy: "Legal", agents: "Bots", sites: "Pages", costs: "Spend" } };
	const { entry, ignored } = checkHostPanel({ settings: raw }, "local-studio-app");
	assert.deepEqual(entry.settings.rename, raw.rename, "saved as given, so doctor can name it");
	assert.deepEqual(ignored.map((i) => i.message), ['"privacy" holds safety controls and cannot be renamed', '"agents" holds safety controls and cannot be renamed', '"sites" holds safety controls and cannot be renamed']);
	const flat = settingsLayout(entry.settings).flat();
	for (const id of ["privacy", "agents", "sites"]) assert.deepEqual(flat.find((s) => s.id === id), { id }, `${id} keeps its own name`);
	assert.deepEqual(flat.find((s) => s.id === "costs"), { id: "costs", title: "Spend" });
});

test("case 20: a hand-edited frame URL https://example.com/x draws nothing for that section; the newest set's layout applies", () => {
	const entries = checkSavedPanels([
		{ host: "t3-plugin", setAt: "2026-12-01T10:00:00Z", settings: { hide: ["costs"] }, sections: [] },
		{
			host: "local-studio-app",
			label: "Local Studio",
			setAt: "2026-12-01T11:00:00Z",
			settings: { hide: ["about"] },
			sections: [
				{ id: "bad", title: "Bad", kind: "frame", url: "https://example.com/x" },
				{ id: "good", title: "Threads", kind: "frame", url: "http://127.0.0.1:18100/x" },
			],
		},
		{ host: "local-studio-app", sections: [{ id: "dup", title: "Dup", kind: "frame", url: "http://127.0.0.1/" }] },
		{ host: "Not An Id", sections: [{ id: "x", title: "X", kind: "frame", url: "http://127.0.0.1/" }] },
	]);
	assert.deepEqual(entries.map((e) => e.host), ["t3-plugin", "local-studio-app"]);
	assert.deepEqual(activeLayout(entries).hide, ["about"]);
	assert.deepEqual(hostMenu(entries), [{ host: "local-studio-app", label: "Local Studio", sections: [{ id: "good", title: "Threads", kind: "frame", url: "http://127.0.0.1:18100/x" }] }]);
	assert.equal(hostMenu(checkSavedPanels([{ host: "bare", sections: [{ id: "c", title: "C", kind: "cards", cards: [{ title: "T", body: "B" }] }] }]))[0].label, "bare");
	assert.equal(activeLayout([]), undefined);
	assert.deepEqual(themeMessage(true, { "--background": "#000000" }), { type: "local-studio-theme", mode: "dark", variables: { "--background": "#000000" } });
});

test("case 11: a loopback frame draws sandboxed and gets local-studio-theme on load and on every theme change", async () => {
	const page = new Window({ url: "https://panel.example/", settings: { disableIframePageLoading: true } });
	globalThis.document = page.document;
	globalThis.window ??= page;
	// The panel always has localStorage; painting reads and caches the mode there (src/appearance/mode.ts).
	globalThis.localStorage ??= page.localStorage;
	globalThis.MutationObserver ??= page.MutationObserver;
	installFakeChrome();
	const hosts = [
		{
			host: "local-studio-app",
			label: "Local Studio",
			sections: [
				{ id: "app-threads", title: "Threads", kind: "frame", url: "http://127.0.0.1:18100/x" },
				{
					id: "app-help",
					title: "Help",
					kind: "cards",
					cards: [
						{
							title: "Open the app",
							body: "Line one.\nLine two.",
							actions: [
								{ label: "Page", open: "http://localhost:18100/help" },
								{ label: "Costs", open: "localstudio://settings/costs" },
								{ label: "Run", open: "localstudio://shortcut/Anything" },
							],
						},
					],
				},
			],
		},
	];
	// The helper's answer to the panel's hostPanel request, through the background relay's port.
	globalThis.chrome.runtime.connect = ({ name }) => {
		assert.equal(name, "local-studio-connect");
		const listeners = [];
		return {
			onMessage: { addListener: (fn) => listeners.push(fn) },
			onDisconnect: { addListener() {} },
			postMessage: (m) => {
				assert.equal(m.method, "hostPanel");
				setTimeout(() => listeners.forEach((fn) => fn({ id: m.id, result: { hosts } })), 0);
			},
		};
	};
	const { render } = await import("lit");
	const { previewAppearance } = await import("../src/appearance/apply.ts");
	const { request } = await import("../src/connect/client.ts");
	const panel = await import("../src/host-panel/panel.ts");
	let draws = 0;
	await panel.start(() => draws++, { parseLink, request });
	assert.equal(draws, 1);

	const items = panel.menu();
	assert.deepEqual(items.map((i) => [i.label, i.separator, i.heading?.values]), [["Threads", true, ["Local Studio"]], ["Help", undefined, undefined]]);
	assert.equal(panel.view(), undefined, "nothing open yet");
	items[0].run();
	const main = page.document.createElement("main");
	page.document.body.append(main);
	render(panel.view(), main);
	const frame = main.querySelector("iframe");
	assert.equal(frame.getAttribute("sandbox"), "allow-scripts allow-forms", "scripts and forms only: no allow-same-origin");
	assert.equal(frame.getAttribute("src"), "http://127.0.0.1:18100/x");
	// The chat stays mounted after the section, as the panel draws it, and app.css hides it while the section is open.
	const chat = page.document.createElement("pi-chat-panel");
	main.append(chat);
	assert.equal(main.querySelector("[data-host-section] ~ pi-chat-panel"), chat);
	assert.match(readFileSync(new URL("../src/app.css", import.meta.url), "utf8"), /\[data-host-section\] ~ pi-chat-panel \{\s*display: none;/);
	assert.match(readFileSync(new URL("../src/sidepanel.ts", import.meta.url), "utf8"), /\$\{hostUi\?\.view\(\) \?\? \(showRuns[^\n]*\n(?:\s*<!--[^\n]*\n)?\s*\$\{chatPanel\}/);
	chat.remove();

	const posted = [];
	Object.defineProperty(frame, "contentWindow", { value: { postMessage: (message, target) => posted.push({ message, target }) } });
	frame.dispatchEvent(new page.Event("load"));
	assert.equal(posted.length, 1, "on load");
	assert.equal(posted[0].target, "*");
	assert.deepEqual(posted[0].message, themeMessage(false, panel.paintedTheme().variables));
	const tick = () => new Promise((r) => setTimeout(r, 0));
	previewAppearance({ preset: "forest" });
	await tick();
	assert.ok(posted.length >= 2, "on a theme change");
	const changed = posted.at(-1).message;
	assert.equal(changed.type, "local-studio-theme");
	// The variables the panel painted for the new choice, the same appearanceVariables gives it.
	// In the mode the panel drew: with no saved mode it follows the pages, and this page names none.
	assert.deepEqual(changed.variables, appearanceVariables({ preset: "forest" }, page.document.documentElement.classList.contains("dark")));
	assert.notDeepEqual(changed.variables, posted[0].message.variables);
	page.document.documentElement.classList.add("dark");
	previewAppearance({ preset: "forest" });
	await tick();
	assert.equal(posted.at(-1).message.mode, "dark");
	assert.deepEqual(posted.at(-1).message.variables, appearanceVariables({ preset: "forest" }, true));

	// Cards: text only, a loopback action as a button, a settings link through the panel's own link button, no Shortcut.
	items[1].run();
	render(panel.view(), main);
	assert.equal(main.querySelector("iframe"), null);
	assert.equal(main.querySelector("h3").textContent, "Open the app");
	assert.equal(main.querySelector("p").textContent, "Line one.\nLine two.");
	assert.deepEqual([...main.querySelectorAll("button.tk-link")].map((b) => b.textContent.trim()), ["Page"]);
	assert.equal(main.querySelectorAll("local-studio-link").length, 1);
});
