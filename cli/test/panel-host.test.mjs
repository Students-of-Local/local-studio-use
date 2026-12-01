// `panel host set|clear`: a host's own panel sections and Settings layout (docs/host-contract.md, rules 14 to 19,
// cases 9 and 10). A frame that isn't loopback http, or any malformed field, exits 2 and saves nothing; hiding
// agents, sites or privacy is saved but ignored, and doctor names it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { machine, rmSync, tempRoot } from "./helpers/hub-fixture.mjs";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const root = tempRoot("local-studio-panel-host-");
after(() => rmSync(root, { recursive: true, force: true }));

/** The spec's own example (rule 14). */
const APP = {
	host: "local-studio-app",
	label: "Local Studio",
	settings: { hide: ["costs", "dictation"], order: ["agents", "sites", "providers"], rename: { providers: "Models" } },
	sections: [
		{ id: "app-threads", title: "Threads", kind: "frame", url: "http://127.0.0.1:18100/panel/threads" },
		{
			id: "app-help",
			title: "Local Studio",
			kind: "cards",
			cards: [{ title: "Open the app", body: "Your threads and models live there.", actions: [{ label: "Open", open: "localstudio://threads" }] }],
		},
	],
};

function setFrom(m, host, value) {
	const path = join(root, `${m.name}-${host}-${Math.random().toString(36).slice(2)}.json`);
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
	return m.run(["panel", "host", "set", "--host", host, "--file", path, "--json"]);
}

test("set saves one entry per host with the time it was set; panel host --json lists it; clear removes only that host's", () => {
	const m = machine(root, "roundtrip");
	const r = setFrom(m, "local-studio-app", APP);
	assert.equal(r.code, 0, r.out);
	assert.deepEqual(JSON.parse(r.stdout), { host: "local-studio-app", saved: true, sections: ["app-threads", "app-help"], ignored: [] });
	const stdin = spawnSync(process.execPath, [cli, "panel", "host", "set", "--host", "t3-plugin", "--stdin", "--json"], {
		env: m.env,
		input: JSON.stringify({ sections: [{ id: "t3", title: "T3", kind: "frame", url: "http://[::1]:4000/" }] }),
		encoding: "utf8",
	});
	assert.equal(stdin.status, 0, stdin.stderr);

	const file = JSON.parse(readFileSync(m.file("host-panel.json"), "utf8"));
	assert.deepEqual(file.hosts.map((h) => h.host), ["local-studio-app", "t3-plugin"]);
	assert.match(file.hosts[0].setAt, /^\d{4}-\d\d-\d\dT/);
	const listed = m.json(["panel", "host", "--json"]);
	assert.deepEqual(listed.hosts[0].settings, APP.settings);
	assert.deepEqual(listed.hosts[0].sections, APP.sections);
	assert.equal(listed.hosts[0].label, "Local Studio");

	// A second set replaces that host's entry and leaves the other.
	assert.equal(setFrom(m, "local-studio-app", { sections: [] }).code, 0);
	assert.deepEqual(m.json(["panel", "host", "--json"]).hosts.map((h) => [h.host, h.sections.length]), [["t3-plugin", 1], ["local-studio-app", 0]]);

	assert.deepEqual(m.json(["panel", "host", "clear", "--host", "local-studio-app", "--json"]), { host: "local-studio-app", removed: true });
	assert.deepEqual(m.json(["panel", "host", "--json"]).hosts.map((h) => h.host), ["t3-plugin"]);
	const again = m.run(["panel", "host", "clear", "--host", "local-studio-app", "--json"]);
	assert.equal(again.code, 1);
	assert.deepEqual(JSON.parse(again.stdout), { host: "local-studio-app", removed: false });
	assert.equal(m.run(["panel", "host", "clear", "--host", "t3-plugin"]).code, 0);
	assert.equal(existsSync(m.file("host-panel.json")), false, "the last clear removes the file");
});

test("case 10: a frame URL that isn't loopback http exits 2, names the field and saves nothing", () => {
	const m = machine(root, "refused");
	assert.equal(setFrom(m, "local-studio-app", APP).code, 0);
	const before = readFileSync(m.file("host-panel.json"), "utf8");
	for (const url of [
		"https://example.com/x",
		"https://127.0.0.1:18100/x",
		"http://example.com/x",
		"http://127.0.0.1.example.com/x",
		"http://user:pw@127.0.0.1/x",
		"http://10.0.0.2:80/x",
		"file:///etc/passwd",
		"javascript:alert(1)",
	]) {
		const r = setFrom(m, "local-studio-app", { sections: [{ id: "x", title: "X", kind: "frame", url }] });
		assert.equal(r.code, 2, url);
		const json = JSON.parse(r.stdout);
		assert.equal(json.saved, false);
		assert.deepEqual(json.refused.map((x) => x.field), ["sections[0].url"], url);
		assert.equal(readFileSync(m.file("host-panel.json"), "utf8"), before, `${url}: nothing saved`);
	}
	for (const url of ["http://127.0.0.1:18100/x", "http://localhost:9/", "http://[::1]:65535/a?b=c"])
		assert.equal(setFrom(m, "other", { sections: [{ id: "x", title: "X", kind: "frame", url }] }).code, 0, url);
	// Without --json the refusal is on stderr and names the field.
	const path = join(root, "plain.json");
	writeFileSync(path, JSON.stringify({ sections: [{ id: "x", title: "X", kind: "frame", url: "https://example.com/x" }] }));
	const plain = m.run(["panel", "host", "set", "--host", "local-studio-app", "--file", path]);
	assert.equal(plain.code, 2);
	assert.match(plain.out, /sections\[0\]\.url must be http on 127\.0\.0\.1, \[::1\] or localhost\. Nothing was saved\./);
});

test("every malformed field is refused with exit 2 and named; nothing is saved", () => {
	const m = machine(root, "malformed");
	const card = (extra) => ({ id: "c", title: "C", kind: "cards", cards: [{ title: "T", body: "B", ...extra }] });
	const action = (open) => ({ label: "Go", open });
	const cases = [
		[{ host: "someone-else" }, "host"],
		[{ label: "" }, "label"],
		[{ settings: { hide: "costs" } }, "settings.hide"],
		[{ settings: { order: [1] } }, "settings.order"],
		[{ settings: { rename: { providers: "" } } }, "settings.rename.providers"],
		[{ sections: {} }, "sections"],
		[{ sections: [{ id: "Bad Id", title: "X", kind: "frame", url: "http://127.0.0.1/" }] }, "sections[0].id"],
		[{ sections: [{ id: "x", title: "", kind: "frame", url: "http://127.0.0.1/" }] }, "sections[0].title"],
		[{ sections: [{ id: "x", title: "X", kind: "script", url: "http://127.0.0.1/" }] }, "sections[0].kind"],
		[{ sections: [{ id: "x", title: "X", kind: "frame", url: "http://127.0.0.1/" }, { id: "x", title: "Y", kind: "frame", url: "http://127.0.0.1/" }] }, "sections[1].id"],
		[{ sections: [{ id: "c", title: "C", kind: "cards", cards: [] }] }, "sections[0].cards"],
		[{ sections: [card({ body: 3 })] }, "sections[0].cards[0].body"],
		[{ sections: [card({ actions: [action("localstudio:a"), action("localstudio:b"), action("localstudio:c"), action("localstudio:d")] })] }, "sections[0].cards[0].actions"],
		[{ sections: [card({ actions: [action("https://example.com")] })] }, "sections[0].cards[0].actions[0].open"],
		[{ sections: [card({ actions: [action("javascript:alert(1)")] })] }, "sections[0].cards[0].actions[0].open"],
		[{ sections: [card({ actions: [{ label: "", open: "localstudio:x" }] })] }, "sections[0].cards[0].actions[0].label"],
		[[], "(input)"],
	];
	for (const [input, field] of cases) {
		const r = setFrom(m, "local-studio-app", input);
		assert.equal(r.code, 2, `${field}: ${r.out}`);
		assert.ok(JSON.parse(r.stdout).refused.some((x) => x.field === field), `${field}: ${r.stdout}`);
	}
	assert.equal(setFrom(m, "local-studio-app", "{not json").code, 2);
	assert.equal(existsSync(m.file("host-panel.json")), false, "nothing was ever saved");
	// Card actions take up to three, each a loopback page or a localstudio: link.
	const ok = setFrom(m, "local-studio-app", { sections: [card({ actions: [action("localstudio://threads"), action("http://localhost:8/x"), action("LocalStudio:settings")] })] });
	assert.equal(ok.code, 0, ok.out);
});

test("--host must be an id; set needs exactly one of --file and --stdin; clear takes only --host", () => {
	const m = machine(root, "usage");
	const path = join(root, "usage.json");
	writeFileSync(path, "{}");
	for (const args of [
		["panel"],
		["panel", "host", "set", "--file", path],
		["panel", "host", "set", "--host", "Local Studio", "--file", path],
		["panel", "host", "set", "--host", "a".repeat(41), "--file", path],
		["panel", "host", "set", "--host", "app"],
		["panel", "host", "set", "--host", "app", "--file", path, "--stdin"],
		["panel", "host", "clear", "--host", "app", "--file", path],
		["panel", "host", "remove", "--host", "app"],
		["panel", "host", "--host", "app"],
		["panel", "host", "set", "--host", "app", "--file", path, "--label", "x"],
	])
		assert.equal(m.run(args).code, 2, args.join(" "));
	assert.equal(existsSync(m.file("host-panel.json")), false);
});

test("case 9: hiding sites is saved but ignored, and doctor warns about sites; unknown ids warn too", () => {
	const m = machine(root, "doctor");
	const r = setFrom(m, "local-studio-app", { settings: { hide: ["sites", "costs"], order: ["agents", "inbox"], rename: { threads: "Chats" } } });
	assert.equal(r.code, 0, r.out);
	assert.deepEqual(
		JSON.parse(r.stdout).ignored.map((i) => i.field),
		["settings.hide", "settings.order", "settings.rename"],
	);
	assert.deepEqual(m.json(["panel", "host", "--json"]).hosts[0].settings.hide, ["sites", "costs"], "saved as given, so doctor can name it");
	const checks = JSON.parse(m.run(["doctor", "--json"]).stdout).checks.filter((c) => c.id.startsWith("host-panel"));
	const labels = checks.map((c) => c.label);
	assert.ok(checks.every((c) => c.status === "warn"), labels.join("\n"));
	assert.ok(labels.some((l) => /"sites" holds safety controls and cannot be hidden/.test(l)), labels.join("\n"));
	assert.ok(!labels.some((l) => /"costs"/.test(l)), "hiding costs is allowed");
	assert.ok(labels.some((l) => /"inbox" is not a Settings section/.test(l)));
	assert.ok(labels.some((l) => /"threads" is not a Settings section/.test(l)));
});

test("doctor names a host-panel.json that isn't JSON, and a hand-edited frame that isn't loopback", () => {
	const m = machine(root, "hand-edited");
	assert.equal(setFrom(m, "local-studio-app", APP).code, 0);
	const file = JSON.parse(readFileSync(m.file("host-panel.json"), "utf8"));
	file.hosts[0].sections[0].url = "https://example.com/x";
	writeFileSync(m.file("host-panel.json"), JSON.stringify(file));
	const listed = m.json(["panel", "host", "--json"]);
	assert.deepEqual(listed.hosts[0].sections.map((s) => s.id), ["app-help"], "the edited frame is left out");
	let labels = JSON.parse(m.run(["doctor", "--json"]).stdout).checks.map((c) => c.label);
	assert.ok(labels.some((l) => /local-studio-app\): sections\[0\]\.url must be http/.test(l)), labels.join("\n"));

	writeFileSync(m.file("host-panel.json"), "{not json");
	assert.deepEqual(m.json(["panel", "host", "--json"]).hosts, []);
	labels = JSON.parse(m.run(["doctor", "--json"]).stdout).checks.map((c) => c.label);
	assert.ok(labels.some((l) => /Host panel: the file can't be read/.test(l)), labels.join("\n"));
});
