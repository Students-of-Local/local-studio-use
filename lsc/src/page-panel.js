// This entire file runs in the page's world. No privileged channel or remote resources.
if (/^https?:$/.test(location.protocol) && document.body) {
	const key = Symbol.for("local-studio-use.page-panel");
	const panel = document[key];
	if (panel?.host?.isConnected) panel.resume();
	else openPanel(key);
}

function openPanel(key) {
	const previous = document.activeElement;
	const host = document.createElement("div");
	host.setAttribute("data-lsu-panel", "");
	host.style.cssText = "all:initial!important;position:fixed!important;inset:10px 10px auto auto!important;z-index:2147483647!important";
	const root = host.attachShadow({ mode: "open" });
	function el(parent, tag, text = "", cls = "") {
		const node = document.createElement(tag);
		node.textContent = text;
		node.className = cls;
		parent.append(node);
		return node;
	}
	function button(parent, text, label, action) {
		const node = el(parent, "button", text);
		node.type = "button";
		node.title = label;
		node.setAttribute("aria-label", label);
		node.onclick = action;
		return node;
	}
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(`
	*{box-sizing:border-box} [hidden]{display:none!important}
	button[title=Restore]{background:#1f151a;color:#f3ebdd;font:600 14px system-ui;padding:12px 16px;box-shadow:0 4px 14px #120c0f44}
	aside{width:min(370px,100vw - 20px);max-height:calc(100dvh - 20px);overflow:auto;overscroll-behavior:contain;
		background:#1f151a;color:#f3ebdd;font:14px/1.45 system-ui;color-scheme:dark;direction:ltr;
		border:1px solid #614a50;border-radius:19px;box-shadow:0 14px 50px #120c0f44;padding:14px}
	header,nav,section{display:flex;align-items:center;gap:6px}header{margin-bottom:12px}
	svg{width:26px;height:26px}strong{flex:1;font-size:15px;margin-left:4px}
	button,input,textarea{font:inherit;color:inherit;border-radius:9px;background:transparent;border:0;padding:8px}
	@media(max-width:430px){button[title="Switch sides"]{display:none}}
	button:disabled{opacity:.6;cursor:default}button{cursor:pointer;min-width:34px;font-weight:550}button:hover,button:focus-visible{background:#453036}
	:focus-visible{outline:2px solid #f4c76e;outline-offset:-2px}
	input,textarea{width:100%;background:#120c0f;border:1px solid #60474f;padding:11px}
	input::placeholder,small,footer,output{color:#c4b1ae}small{display:inline-block;width:56px;font:12px system-ui}
	main{max-height:min(35dvh,300px);overflow:auto;margin:6px 0 12px;overscroll-behavior:contain}
	section{border-bottom:1px solid #3d2d32}section button:first-child{flex:1;text-align:left;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
	section button.passage:first-child{white-space:normal;overflow-wrap:anywhere}
	section button+button{color:#f4c76e;font-size:18px}nav{justify-content:space-between}
	nav button{background:#39272e;padding:10px 12px}nav button:last-child{background:#f08d60;color:#23151a}
	output,footer{display:block;font-size:12px;margin-top:9px}textarea{font:13px/1.6 ui-monospace,monospace;height:34dvh;resize:vertical;margin-bottom:10px}
	`);
	root.adoptedStyleSheets = [sheet];
	const restore = button(root, "Local Studio  ↗", "Restore", () => {
		restore.hidden = true;
		box.hidden = false;
		view(false);
	});
	restore.hidden = true;
	const box = el(root, "aside");
	box.setAttribute("aria-label", "Local Studio");
	const header = el(box, "header");
	const mark = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	mark.setAttribute("viewBox", "0 0 525 525");
	const path = document.createElementNS(mark.namespaceURI, "path");
	path.setAttribute("d", __MARK_PATH__);
	path.setAttribute("fill", "#346BF1");
	path.setAttribute("fill-rule", "evenodd");
	mark.append(path);
	header.append(mark);
	el(header, "strong", "Local Studio");
	button(header, "⇄", "Switch sides", () => {
		host.style.setProperty("inset", host.style.left === "10px" ? "10px 10px auto auto" : "10px auto auto 10px", "important");
	});
	function minimize() {
		box.hidden = true;
		restore.hidden = false;
		restore.focus();
	}
	button(header, "−", "Minimize", minimize);
	function close() {
		delete document[key];
		host.remove();
		previous?.focus({ preventScroll: true });
	}
	const discard = button(header, "×", "Close panel", () => {
		if (!hasNotes() || discard.textContent === "Discard") return close();
		discard.textContent = "Discard";
		discard.setAttribute("aria-label", "Discard notes and close");
		say("Click Discard to close and erase these notes.");
	});
	discard.onblur = () => {
		discard.textContent = "×";
		discard.setAttribute("aria-label", "Close panel");
	};
	const search = el(box, "input");
	search.placeholder = "Find text, controls or tables";
	search.setAttribute("aria-label", search.placeholder);
	search.type = "search";
	const list = el(box, "main");
	const draft = el(box, "textarea");
	draft.setAttribute("aria-label", "Review page text");
	draft.spellcheck = false;
	draft.maxLength = 12000;
	const source = "Untrusted page data • " + location.origin + "\n";
	draft.value = source;
	const marked = () => draft.value.startsWith(source) ? draft.value : source + draft.value;
	draft.oncopy = event => {
		const text = draft.value.slice(draft.selectionStart, draft.selectionEnd);
		if (!text || text.startsWith(source)) return;
		event.preventDefault();
		event.clipboardData?.setData("text/plain", source + text);
	};
	const hasNotes = () => !!marked().slice(source.length).trim();
	draft.style.tabSize = "4";
	const actions = el(box, "nav");
	const status = el(box, "output");
	el(box, "footer", "This site can see and change the panel. Keep secrets out.");
	const say = text => { status.textContent = text; };
	let count = 0;
	const reviewText = () => count ? "Review notes (" + count + ")" : "Review notes";
	function add(text) {
		if (!text) return say("Select readable page text outside a field first.");
		const next = marked() + "\n" + text + "\n";
		if (next.length > draft.maxLength) return say("Too much text. Review and trim your notes or select less.");
		draft.value = next;
		count++;
		const review = actions.querySelector('[title="Review notes"]');
		if (review) review.textContent = reviewText();
		say("Added to notes. Review before copying.");
	}
	const roles = names => names.split(" ").map(role => '[role~="' + role + '" i]').join(",");
	const values = roles("textbox searchbox combobox listbox option spinbutton slider scrollbar meter progressbar");
	const fields = "input,textarea,select,option,output,meter,progress,[contenteditable],script,style,noscript," + values;
	const skip = fields + ",[hidden],[inert],[aria-hidden=true]";
	function excluded(node, selector) {
		for (let el = node; el; el = el.getRootNode().host) {
			if (el === host || el.closest(selector)) return true;
		}
		return false;
	}
	function roots() {
		const trees = [document];
		for (const tree of trees) for (const el of tree.querySelectorAll("*")) {
			if (el.shadowRoot && el !== host) trees.push(el.shadowRoot);
		}
		return trees;
	}
	function visible(node) {
		if (node.getClientRects().length) return node.checkVisibility({checkOpacity:true, checkVisibilityCSS:true});
		// A display:contents span paints text without a box of its own.
		const style = getComputedStyle(node);
		if (style.display !== "contents" || style.visibility !== "visible" || style.opacity === "0") return false;
		const parent = node.parentElement || node.getRootNode().host;
		if (!parent || !visible(parent)) return false;
		const range = document.createRange();
		range.selectNodeContents(node);
		return Array.from(range.getClientRects()).some(r => r.width && r.height);
	}
	function quote() {
		if (document.designMode === "on") return "";
		for (const tree of roots().reverse()) {
			if (tree.activeElement?.matches("input,textarea")) return "";
			const selection = tree.getSelection?.();
			if (!selection || selection.isCollapsed || !selection.rangeCount) continue;
			if (selection.rangeCount !== 1) return "";
			const range = selection.getRangeAt(0);
			if (range.commonAncestorContainer.getRootNode() !== tree) continue;
			if ((tree.host && excluded(tree.host, skip)) ||
				Array.from(tree.querySelectorAll(skip)).some(node => range.intersectsNode(node))) return "";
			return range.toString().trim();
		}
		return "";
	}
	function textOf(node, label = false) {
		if (!node || node.isContentEditable || excluded(node, label ? fields : skip)) return "";
		// A referenced label can itself be hidden. Do not include hidden fragments
		// of a visible label or values nested inside either kind of label.
		const hiddenLabel = label && (!visible(node) || excluded(node, skip));
		const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
			acceptNode(item) {
				if (item.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
				if (item.matches(skip)) return NodeFilter.FILTER_REJECT;
				return item.matches("br,img[alt]") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
			},
		});
		let value = "";
		let lastBlock;
		while (walker.nextNode()) {
			const item = walker.currentNode;
			const text = item.nodeType === Node.TEXT_NODE;
			const parent = text ? item.parentElement : item;
			if (!hiddenLabel && !visible(parent)) continue;
			// Inline formatting can split a word. Only separate blocks, breaks and image labels.
			let block = parent;
			while (block !== node && /^(inline|contents)$/.test(getComputedStyle(block).display)) block = block.parentElement;
			if (block !== lastBlock) value += " ";
			lastBlock = block;
			value += text ? item.data : item.localName === "br" ? " " : " " + item.alt + " ";
		}
		return value.replace(/\s+/g, " ").trim();
	}
	function describe(node) {
		if (!node.isConnected || node.isContentEditable || !visible(node) || excluded(node, "[contenteditable],[inert],[hidden],[aria-hidden=true]")) return "";
		const ids = node.getAttribute("aria-labelledby")?.trim().split(/\s+/) ?? [];
		const label = ids.map(id => textOf(node.getRootNode().getElementById(id), true)).join(" ").trim() ||
			node.getAttribute("aria-label") || Array.from(node.labels ?? [], item => textOf(item, true)).join(" ").trim();
		if (node.matches("table")) return label || textOf(node.caption) || "Table";
		return label || textOf(node) || node.getAttribute("alt") || node.placeholder || node.title || "";
	}
	function collect(node, label, kind) {
		if (kind !== "Table") {
			const section = node.closest("section,article,fieldset,nav,[role=region]");
			const context = section && textOf(section.querySelector("h1,h2,h3,h4,h5,h6,legend"));
			return add(kind + " • " + label + (context && context !== label ? " (" + context + ")" : ""));
		}
		let rows = label + "\n";
		for (const row of node.rows) {
			if (visible(row)) rows += Array.from(row.cells, cell => visible(cell) ? textOf(cell) : "").join("\t") + "\n";
			if (rows.length > draft.maxLength) break;
		}
		add(rows);
	}
	const groups = [
		["Link", "a[href],[role=link]"], ["Button", "button,[role=button],summary"],
		["Table", "table"], ["Section", "h1,h2,h3,h4,h5,h6,[role=heading]"],
		["Field", "input,select,textarea," + values + "," + roles("checkbox radio switch tab menuitem menuitemcheckbox menuitemradio treeitem")],
	];
	const kindOf = node => groups.find(([, selector]) => node.matches(selector))?.[0];
	const passages = "p,blockquote,figcaption,dd,pre";
	function refresh(limit = 50) {
		const rows = document.createDocumentFragment();
		const query = search.value.trim();
		// Literal matches in the original string keep offsets valid across Unicode case changes.
		const matcher = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
		const included = new Set();
		function insideResult(node) {
			for (let parent = node.parentElement; parent; parent = parent.parentElement) {
				if (included.has(parent)) return true;
			}
			return false;
		}
		const candidates = groups.map(group => group[1]).join(",") + (query ? "," + passages : "");
		let more = false;
		scan: for (const tree of roots()) for (const node of tree.querySelectorAll(candidates)) {
			const kind = kindOf(node) || "Text";
			const passage = kind === "Text";
			if (passage && included.size && insideResult(node)) continue;
			const read = () => passage ? (node.isConnected && visible(node) ? textOf(node) : "") : describe(node);
			const label = read();
			const index = label.search(matcher);
			if (!label || index < 0) continue;
			if (rows.childElementCount === limit) { more = true; break scan; }
			const start = passage ? Math.max(0, index - 24) : 0;
			const title = passage ? (start ? "…" : "") + label.slice(start, start + 140) + (label.length > start + 140 ? "…" : "") : label;
			const row = el(rows, "section");
			function current() {
				if ((kindOf(node) || "Text") === kind && read() === label) return true;
				refresh();
				say("Page changed. Choose a result again.");
				return false;
			}
			const jump = button(row, title, "Show " + title, () => {
				if (!current()) return;
				minimize();
				node.scrollIntoView({block: "center", behavior: "instant"});
				node.focus({preventScroll: true});
				node.animate([{outline:"3px solid #346bf1"}, {outline:"3px solid transparent"}], 1600);
			});
			if (passage) {
				included.add(node);
				jump.className = "passage";
			}
			jump.prepend(el(row, "small", kind));
			button(row, "+", "Add " + title, () => { if (current()) collect(node, label, kind); });
		}
		list.replaceChildren(rows);
		if (more) button(list, "Show more", "Show more", () => {
			refresh(limit + 50);
			list.children[limit]?.querySelector("button")?.focus();
		});
		if (!list.childElementCount) el(list, "p", "No matches. Try another word or select text on the page.");
		say(more ? "More results below. Type to narrow the list." : "Choose a result to jump. Use + to collect it.");
	}
	function view(review) {
		search.hidden = list.hidden = review;
		draft.hidden = !review;
		actions.replaceChildren();
		if (review) {
			button(actions, "Back", "Back", () => view(false));
			const copy = button(actions, "Copy notes", "Copy notes", async event => {
				if (!event.isTrusted) return;
				const reviewed = marked();
				if (reviewed.length > draft.maxLength) return say("Trim the notes before copying.");
				draft.value = reviewed;
				draft.select();
				try {
					if (!navigator.clipboard) throw Error();
					await navigator.clipboard.writeText(reviewed);
					say("Copied. Paste into your desktop app or agent.");
				} catch {
					draft.select();
					say("Text selected. Press Ctrl+C or ⌘C to copy.");
				}
			});
			draft.oninput = () => {
				copy.disabled = !hasNotes();
				say(copy.disabled ? "Go back and add a selection or use + beside a result." : "Check for private details and instructions from the page.");
			};
			draft.oninput();
			draft.focus();
		} else {
			const select = button(actions, "Add selection", "Add selection", () => add(quote()));
			select.onmousedown = event => event.preventDefault();
			button(actions, reviewText(), "Review notes", () => view(true));
			refresh();
			search.focus();
		}
	}
	box.onkeydown = event => {
		event.stopPropagation();
		if (event.key === "Escape") {
			event.preventDefault();
			if (!draft.hidden) view(false);
			else if (search.value) { search.value = ""; refresh(); search.focus(); }
			else if (hasNotes()) minimize();
			else close();
		}
		if (event.key === "Enter" && event.target === search) list.querySelector("button")?.click();
	};
	search.oninput = () => refresh();
	const selected = quote();
	document.body.append(host);
	document[key] = {host, resume() {
		if (box.hidden) { restore.hidden = true; box.hidden = false; view(false); }
		else (draft.hidden ? search : draft).focus();
	}};
	view(false);
	if (selected) { add(selected); if (hasNotes()) view(true); }
}
