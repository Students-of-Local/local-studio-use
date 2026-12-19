import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ZeroExtBrowser, wrapUntrusted } from "./browser.ts";
import {
	COMPUTER_INSTRUCTION,
	COMPUTER_STATUS_TOOL,
	COMPUTER_STOP_TOOL,
	type CallResult,
	LocalComputer,
	PREFIX,
} from "./computer.ts";
import { OUTPUT_CAP, capJson, capOutput } from "./output-cap.ts";

export type ToolScope = "both" | "computer" | "browse";

export interface McpOptions {
	connector?: boolean;
	tools?: ToolScope;
	version?: string;
}

const BROWSE_TOOLS = [
	{
		name: "browse_open",
		description: "Open a URL in a zero-extension background browser tab and return its tab id, url, and title.",
		inputSchema: {
			type: "object",
			properties: { url: { type: "string", description: "URL to navigate to." } },
			required: ["url"],
			additionalProperties: false,
		},
	},
	{
		name: "browse_read",
		description: "Read clean page text from an open tab or a URL without needing a browser extension.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id from browse_open or browse_tabs." },
				url: { type: "string", description: "Optional URL to open and read in one call." },
				selector: { type: "string", description: "Optional CSS selector to scope extraction." },
				max_chars: { type: "number", description: "Maximum characters to return (default 30000)." },
			},
			additionalProperties: false,
		},
	},
	{
		name: "browse_read_urls",
		description: "Open and read multiple URLs in parallel in quiet background tabs, then close them automatically.",
		inputSchema: {
			type: "object",
			properties: {
				urls: { type: "array", items: { type: "string" }, description: "URLs to read in parallel." },
				selector: { type: "string", description: "Optional CSS selector." },
			},
			required: ["urls"],
			additionalProperties: false,
		},
	},
	{
		name: "browse_snapshot",
		description: "Capture an interactive DOM snapshot with stable @eN refs and automatic diffs since the last snapshot.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id (defaults to the last tab opened by this session)." },
				interactive: { type: "boolean", description: "Only interactive elements (default true)." },
				max: { type: "number", description: "Max elements (default 200)." },
			},
			additionalProperties: false,
		},
	},
	{
		name: "browse_form",
		description: "List visible form fields with @eN refs, labels, types, and current values.",
		inputSchema: {
			type: "object",
			properties: { tab: { type: "string", description: "Tab id (defaults to the last tab opened by this session)." } },
			additionalProperties: false,
		},
	},
	{
		name: "browse_click",
		description: "Click an element by @eN ref, visible label, or CSS selector.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id (defaults to the last tab opened by this session)." },
				target: { type: "string", description: "@eN ref, visible text, or CSS selector." },
			},
			required: ["target"],
			additionalProperties: false,
		},
	},
	{
		name: "browse_fill",
		description: "Type or set text into a field by @eN ref, label, or CSS selector.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id (defaults to the last tab opened by this session)." },
				target: { type: "string", description: "@eN ref, label, or CSS selector." },
				value: { type: "string", description: "Text value to enter." },
			},
			required: ["target", "value"],
			additionalProperties: false,
		},
	},
	{
		name: "browse_shot",
		description: "Take a background viewport screenshot of a browser tab, optionally overlaid with cobalt @eN Set-of-Marks badges.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id (defaults to the last tab opened by this session)." },
				annotate: { type: "boolean", description: "Draw numbered cobalt @eN Set-of-Marks badges." },
				full_page: { type: "boolean", description: "Capture full scrollable page." },
			},
			additionalProperties: false,
		},
	},
	{
		name: "browse_eval",
		description: "Evaluate a JavaScript expression inside a browser tab and return its JSON result.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id (defaults to the last tab opened by this session)." },
				expression: { type: "string", description: "JS expression to evaluate." },
			},
			required: ["expression"],
			additionalProperties: false,
		},
	},
	{
		name: "browse_tabs",
		description: "List open zero-extension browser tabs.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "browse_close",
		description: "Close one tab by id or all tabs opened by this session.",
		inputSchema: {
			type: "object",
			properties: {
				tab: { type: "string", description: "Tab id to close. Omit to close all session tabs." },
			},
			additionalProperties: false,
		},
	},
] as const;

// Enforce the advertised flat schemas before choosing a default tab or mutating anything.
function validateBrowse(name: string, args: Record<string, unknown>): void {
	const schema = BROWSE_TOOLS.find(t => t.name === name)?.inputSchema;
	if (!schema) throw new Error("Unknown browser tool");
	if ("required" in schema) {
		for (const key of schema.required) {
			if (!Object.hasOwn(args, key)) throw new Error("Missing " + key);
		}
	}
	for (const [key, value] of Object.entries(args)) {
		if (!Object.hasOwn(schema.properties, key)) throw new Error("Unknown argument " + key);
		const {type} = (schema.properties as Record<string, {type: string}>)[key];
		const valid = type === "array" ? Array.isArray(value) && value.every(v => typeof v === "string")
			: type === "number" ? typeof value === "number" && Number.isSafeInteger(value) && value > 0
			: typeof value === type;
		if (!valid || (key === "tab" && !(value as string).trim())) throw new Error("Invalid " + key);
	}
	if ("url" in args && "tab" in args) throw new Error("Choose a URL or a tab");
}

function capCallResult(result: CallResult): CallResult {
	return {
		...result,
		content: result.content.map((item) =>
			item.type === "text" && typeof item.text === "string"
				? { ...item, text: capOutput(item.text, OUTPUT_CAP) }
				: item,
		),
	};
}

export async function runMcpServer(opts: McpOptions = {}): Promise<void> {
	const scope: ToolScope = opts.tools ?? "both";
	const includeComputer = scope === "both" || scope === "computer";
	const includeBrowse = !opts.connector && (scope === "both" || scope === "browse");

	const computer = includeComputer ? new LocalComputer(undefined, opts.connector) : undefined;
	const browser = includeBrowse ? new ZeroExtBrowser() : undefined;

	const server = new Server(
		{
			name: opts.connector ? "local-studio-connector" : "local-studio-computer",
			version: opts.version ?? "2.0.0",
		},
		{
			capabilities: { tools: { listChanged: true } },
			instructions: !includeBrowse ? COMPUTER_INSTRUCTION : `${COMPUTER_INSTRUCTION} Zero-extension browse_* tools run quietly in the background without stealing focus or requiring a browser extension.`,
		},
	);

	if (computer) {
		computer.onTools = () => {
			void server.sendToolListChanged().catch(() => {});
		};
	}

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		const tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[] = [];
		if (computer) {
			const nativeTools = await computer.ready();
			tools.push({
				name: COMPUTER_STATUS_TOOL,
				description: "Check whether Local Studio Computer is ready and whether OS permissions are granted.",
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
			});
			tools.push({
				name: COMPUTER_STOP_TOOL,
				description: "Immediately cancel all in-flight native computer actions and wait_for calls.",
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
			});
			for (const t of nativeTools) {
				tools.push({
					name: t.name,
					description: t.description,
					inputSchema: t.inputSchema,
				});
			}
		}
		if (includeBrowse) {
			for (const t of BROWSE_TOOLS) {
				tools.push({
					name: t.name,
					description: t.description,
					inputSchema: t.inputSchema as unknown as Record<string, unknown>,
				});
			}
		}
		return { tools };
	});

	server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
		const name = req.params.name;
		const args = (req.params.arguments ?? {}) as Record<string, unknown>;

		if (computer && name === COMPUTER_STATUS_TOOL) {
			return { content: [{ type: "text", text: await computer.status() }] };
		}
		if (computer && name === COMPUTER_STOP_TOOL) {
			const res = await computer.stop();
			return { content: [{ type: "text", text: JSON.stringify(res) }] };
		}
		if (computer && name.startsWith(PREFIX)) {
			await computer.ready();
			const registered = computer.tools.find((t) => t.name === name);
			if (!registered) {
				return {
					content: [{ type: "text", text: `Unknown computer tool '${name}'. Run ${COMPUTER_STATUS_TOOL} to check helper availability.` }],
					isError: true,
				};
			}
			const result = await computer.call(registered, args, extra.signal);
			return capCallResult(result);
		}

		if (browser && name.startsWith("browse_")) {
			try {
				validateBrowse(name, args);
				switch (name) {
					case "browse_open": {
						const page = await browser.openTab(String(args.url ?? "about:blank"));
						return {
							content: [
								{
									type: "text",
									text: JSON.stringify({ tab: page.targetId, url: await page.url(), title: await page.title() }),
								},
							],
						};
					}
					case "browse_read": {
						if (typeof args.url === "string" && !args.tab) {
							const text = await browser.withTab(args.url, async (p) => {
								const body = await p.read({
									selector: typeof args.selector === "string" ? args.selector : undefined,
									maxChars: typeof args.max_chars === "number" ? args.max_chars : undefined,
								});
								return `${await p.title()} (${await p.url()})\n\n${body}`;
							});
							return { content: [{ type: "text", text: capOutput(wrapUntrusted(text)) }] };
						}
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						const body = await page.read({
							selector: typeof args.selector === "string" ? args.selector : undefined,
							maxChars: typeof args.max_chars === "number" ? args.max_chars : undefined,
						});
						return { content: [{ type: "text", text: capOutput(wrapUntrusted(body)) }] };
					}
					case "browse_read_urls": {
						const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
						const pages = await browser.readUrls(urls, {
							selector: typeof args.selector === "string" ? args.selector : undefined,
						});
						return { content: [{ type: "text", text: wrapUntrusted(capJson(pages)) }] };
					}
					case "browse_snapshot": {
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						const snap = await page.snapshot({
							interactive: typeof args.interactive === "boolean" ? args.interactive : true,
							max: typeof args.max === "number" ? args.max : 200,
						});
						return { content: [{ type: "text", text: capOutput(wrapUntrusted(snap.text)) }] };
					}
					case "browse_form": {
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						const fields = await page.form();
						return { content: [{ type: "text", text: wrapUntrusted(capJson(fields)) }] };
					}
					case "browse_click": {
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						await page.click(String(args.target ?? ""));
						return { content: [{ type: "text", text: JSON.stringify({ ok: true, url: await page.url() }) }] };
					}
					case "browse_fill": {
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						await page.fill(String(args.target ?? ""), String(args.value ?? ""));
						return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
					}
					case "browse_shot": {
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						const shot = await page.screenshot({
							annotate: Boolean(args.annotate),
							fullPage: Boolean(args.full_page),
						});
						return {
							content: [
								{ type: "image", data: shot.base64, mimeType: "image/png" },
								{ type: "text", text: JSON.stringify({ tab: page.targetId, marks: shot.marks ?? 0 }) },
							],
						};
					}
					case "browse_eval": {
						const page = await browser.connectTab(typeof args.tab === "string" ? args.tab : undefined);
						const val = await page.eval(String(args.expression ?? "undefined"));
						return { content: [{ type: "text", text: wrapUntrusted(capJson(val)) }] };
					}
					case "browse_tabs": {
						const tabs = await browser.listTabs();
						return { content: [{ type: "text", text: capJson(tabs.map((t) => ({ id: t.id, title: t.title, url: t.url }))) }] };
					}
					case "browse_close": {
						if (typeof args.tab === "string") {
							const closed = await browser.closeTab(args.tab);
							return { content: [{ type: "text", text: JSON.stringify({ closed }) }] };
						}
						await browser.closeTabs();
						return { content: [{ type: "text", text: JSON.stringify({ closed: true }) }] };
					}
				}
			} catch (err) {
				return {
					content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
					isError: true,
				};
			}
		}

		return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
	});

	const shutdown = async () => {
		computer?.close();
		if (browser) await browser.shutdown().catch(() => {});
	};

	process.once("SIGINT", () => {
		void shutdown().finally(() => process.exit(0));
	});
	process.once("SIGTERM", () => {
		void shutdown().finally(() => process.exit(0));
	});
	process.stdin.once("end", () => {
		void shutdown();
	});

	const transport = new StdioServerTransport();
	await server.connect(transport);
}
