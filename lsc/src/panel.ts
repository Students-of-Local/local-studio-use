import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

declare const __BOOKMARK__: string;
declare const __MARK__: string;

export function writePanel(args: string[]): number {
	const file = args[0] ?? "lsu-panel.html";
	if (args.length > 1 || file.startsWith("-") || !/\.html$/i.test(file)) {
		const help = args.length === 1 && ["-h", "--help"].includes(file);
		(help ? process.stdout : process.stderr).write("Usage: lsu panel [file.html]\nCreate a new offline setup page, then open it and drag Local Studio to your bookmarks bar.\nUse only on trusted HTTP(S) sites. Sites can block scripts and read or change notes. Review and copy manually. Remove the bookmark to uninstall.\n");
		return help ? 0 : 2;
	}
	try {
		writeFileSync(file, setupPage(), { flag: "wx", mode: 0o600 });
		process.stdout.write(`Open ${pathToFileURL(file).href} and drag Local Studio to your bookmarks bar.\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`Choose a new HTML file in a writable folder. ${String(error)}\n`);
		return 1;
	}
}

function setupPage(): string {
	return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Local Studio • Bookmark setup</title>
<style>
body{background:#fbf6ee;color:#1f1418;font:16px/1.55 system-ui;margin:0}
main{max-width:590px;margin:auto;padding:clamp(32px,10vh,110px) 24px}
header,a{display:flex;align-items:center;gap:10px;font-weight:650}svg{width:32px}
h1{font:500 clamp(38px,6vw,60px)/1.02 Georgia,serif;letter-spacing:-.045em;margin:36px 0 16px}
section{background:#fffdf9;border:1px solid #dfd4c6;border-radius:20px;margin:28px 0;padding:24px}
a{background:#1f151a;color:#fffdf9;width:fit-content;padding:12px 18px;border-radius:12px;cursor:grab;text-decoration:none;box-shadow:0 4px 8px #1f151a20}
a:hover{background:#39242b}a:before{content:"⠿";color:#f4c76e}summary{cursor:pointer;color:#923b1a;font-weight:600}
textarea{width:100%;box-sizing:border-box;margin-top:10px}footer{font-size:14px;color:#695852}
</style><main>
<header>${__MARK__}Local Studio Use</header>
<h1>A shortcut for the page you’re on.</h1>
<p>Find a control, jump to a section or gather quotes and tables for your desktop app or agent.</p>
<section>
<a draggable="true" href="${__BOOKMARK__}">Local Studio</a>
<p><b>Drag the button above to your bookmarks bar.</b><br>Then open a trusted website and click the bookmark. Select text first to bring a quote into the panel.</p>
<details><summary>Add by hand</summary><p>Create a bookmark named Local Studio. Paste the entire value below into its URL field.</p>
<textarea readonly rows="3" aria-label="Bookmark URL">${__BOOKMARK__}</textarea></details>
</section>
<footer>Use on trusted sites only. The site can see and change the panel. Keep secrets out and review text before pasting it. Some sites and browser pages block bookmarks that run scripts.</footer>
</main></html>`;
}
