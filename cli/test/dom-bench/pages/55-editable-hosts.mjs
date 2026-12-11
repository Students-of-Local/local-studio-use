export default {
	id: "editable-hosts",
	title: "Discover editable hosts and fill a plain text editor by ref",
	html: `<!doctype html><meta charset="utf-8"><title>Notes</title>
<style>div{min-height:28px;margin:6px;border:1px solid}</style>
<div contenteditable aria-label="Draft"><span aria-label="Child">Draft text</span></div>
<div contenteditable="" aria-label="Subject"></div>
<div contenteditable="true" aria-label="Message"></div>
<h1 contenteditable="TrUe" aria-label="Title">Meeting draft</h1>
<div contenteditable="plaintext-only" aria-label="Summary" id="summary"></div>
<div contenteditable="PlainText-Only" aria-label="Notes" tabindex="0"></div>
<div contenteditable="false" aria-label="Locked">Locked</div>
<div contenteditable="invalid" aria-label="Invalid">Invalid</div>
<div contenteditable="false" tabindex="0" aria-label="Locked tab stop">Locked</div>
<div contenteditable="invalid" tabindex="0" aria-label="Invalid tab stop">Invalid</div>
<div contenteditable role="searchbox" aria-label="Search"></div>
<button>Save</button>`,
	task: 'Enter "Lunch at noon" in the Summary editor.',
	async solve(t) {
		const { nodes } = await t.read("interactive");
		const editors = ["Draft", "Subject", "Message", "Title", "Summary", "Notes"];
		const expected = [...editors.map((name) => `textbox ${name}`), "generic Locked tab stop", "generic Invalid tab stop", "searchbox Search", "button Save"];
		const found = nodes.map((n) => `${n.role} ${n.name}`);
		t.assert.deepEqual(found.sort(), expected.sort(), `Interactive controls: ${found.join(", ")}`);
		const summary = nodes.find((n) => n.name === "Summary");
		await t.tool("fill", { ref: summary.ref, value: "Lunch at noon" });
	},
	check: async (page) => (await page.eval("document.getElementById('summary').innerText")) === "Lunch at noon",
};
