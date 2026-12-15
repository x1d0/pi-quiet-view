import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import quietViewExtension, {
	createQuietResolver,
	EmptyComponent,
	formatToolLine,
	formatToolRuns,
	QuietLineComponent,
	readPersistedMode,
	renderRuns,
	resolveConfigPath,
	sanitizeInlineText,
	shortenPath,
	truncateRuns,
	visualWidth,
	writePersistedMode,
} from "./quiet-view.ts";

const theme = {
	fg: (name: string, text: string) => `<${name}>${text}</${name}>`,
	bold: (text: string) => `<b>${text}</b>`,
};

function plain(toolName: string, args: unknown, options: Record<string, unknown> = {}): string {
	return formatToolRuns(toolName, args, options)
		.map((run) => run.text)
		.join("");
}

test("built-in tool summaries are one compact line", () => {
	assert.equal(plain("read", { path: "/home/u/proj/a.ts", offset: 10, limit: 10 }, { home: "/home/u" }), "read ~/proj/a.ts:10-19");
	assert.equal(plain("read", { path: "/home/u/proj/a.ts", offset: 10, limit: 0 }, { home: "/home/u" }), "read ~/proj/a.ts:10");
	assert.equal(plain("bash", { command: "npm test" }), "$ npm test");
	assert.equal(plain("bash", { command: "sleep 2", timeout: 5 }), "$ sleep 2 (timeout 5s)");
	assert.equal(plain("grep", { pattern: "TODO", path: "/home/u/src", glob: "*.ts", limit: 20 }, { home: "/home/u" }), "grep /TODO/ in ~/src (*.ts) limit 20");
	assert.equal(plain("find", { pattern: "*.md", path: "/home/u/docs", limit: 5 }, { home: "/home/u" }), "find *.md in ~/docs (limit 5)");
	assert.equal(plain("ls", { path: "/home/u", limit: 3 }, { home: "/home/u" }), "ls ~ (limit 3)");
	assert.equal(plain("edit", { path: "/tmp/x" }), "edit /tmp/x");
	assert.equal(plain("write", { path: "/tmp/x" }), "write /tmp/x");
});

test("generic and MCP tools keep single-line sanitized args", () => {
	const line = plain("mcp__server__search", { query: "hello\nworld", limit: 3 });
	assert.equal(line, 'mcp__server__search {"query":"hello\\nworld","limit":3}');
	assert.ok(!line.includes("\n"));
});

test("generic args are capped and control sequences stripped", () => {
	const line = plain("custom", { text: "line1\nline2\x1b[31mred" });
	assert.ok(!line.includes("\n"));
	assert.ok(!line.includes("\x1b"));
	const long = plain("custom", { text: "x".repeat(500) });
	assert.ok(long.length < 200);
	assert.ok(long.endsWith("…"));
});

test("generic truncation does not split surrogate pairs", () => {
	const line = plain("custom", { text: "😀".repeat(300) });
	assert.ok(line.endsWith("…"));
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line));
});

test("tool names from unknown calls are sanitized", () => {
	const line = plain("bad\nname\x1b[31m", {});
	assert.equal(line, "bad name");
});

test("status markers and truncation", () => {
	const runs = formatToolRuns("read", { path: "/tmp/a" }, { isError: true });
	assert.equal(runs.map((r) => r.text).join(""), "read /tmp/a [failed]");
	const partial = formatToolRuns("bash", { command: "sleep 9" }, { isPartial: true });
	assert.equal(partial.map((r) => r.text).join(""), "$ sleep 9 …");

	const compact = formatToolLine("bash", { command: "echo " + "a".repeat(100) }, theme as never, 20);
	assert.ok(visualWidth(compact.replace(/<\/?[^>]+>/g, "")) <= 20);
	assert.ok(compact.includes("…"));

	// Status markers survive truncation at narrow widths.
	const failed = formatToolLine("bash", { command: "x".repeat(100) }, theme as never, 20, {
		isError: true,
	});
	const failedText = failed.replace(/<\/?[^>]+>/g, "");
	assert.ok(visualWidth(failedText) <= 20);
	assert.ok(failedText.includes("…"));
	assert.ok(failedText.endsWith(" [failed]"));

	const running = formatToolLine("bash", { command: "x".repeat(100) }, theme as never, 20, {
		isPartial: true,
	});
	const runningText = running.replace(/<\/?[^>]+>/g, "");
	assert.ok(visualWidth(runningText) <= 20);
	assert.ok(runningText.endsWith(" …"));
});

test("renderRuns measures CJK wide characters", () => {
	assert.equal(visualWidth("读取文件"), 8);
	const out = renderRuns([{ text: "读取文件" }], theme as never, 5);
	const stripped = out.replace(/<\/?[^>]+>/g, "");
	assert.ok(visualWidth(stripped) <= 5);
	assert.ok(stripped.endsWith("…"));
});

test("truncateRuns handles zero width and narrow budgets", () => {
	assert.deepEqual(truncateRuns([{ text: "abc" }], 0), []);
	assert.equal(truncateRuns([{ text: "abc" }], 3).map((r) => r.text).join(""), "abc");
	assert.equal(truncateRuns([{ text: "abc" }], 2).map((r) => r.text).join(""), "a…");
	// A wide character that does not fit must stop the whole line, not splice later runs.
	const runs = [{ text: "a读" }, { text: "bc" }];
	assert.equal(truncateRuns(runs, 2).map((r) => r.text).join(""), "a…");
});

test("helpers", () => {
	assert.equal(shortenPath("/home/u/a", "/home/u"), "~/a");
	assert.equal(shortenPath("/home/u", "/home/u"), "~");
	assert.equal(shortenPath("/home/uu/a", "/home/u"), "/home/uu/a");
	assert.equal(sanitizeInlineText(" a\n b\t\tc \x1b[31mred\x1b[0m "), "a b c red");
	assert.equal(sanitizeInlineText("\u202egnp.exe"), "gnp.exe");
	assert.equal(sanitizeInlineText("a\u2028b"), "a b");
});

function makeContext(overrides: Record<string, unknown> = {}) {
	return {
		args: {},
		toolCallId: "call-1",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: "/tmp",
		executionStarted: false,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: true,
		isError: false,
		durationMs: undefined,
		outputPad: 1,
		keyText: () => "ctrl+o",
		keyHint: () => "ctrl+o to expand",
		...overrides,
	};
}

test("resolver collapses tool rows and hides results", () => {
	const resolver = createQuietResolver({ home: "/home/u", isEnabled: () => true });
	const renderers = resolver("read", () => undefined);
	assert.ok(renderers?.renderCall && renderers.renderResult);

	const callComponent = renderers.renderCall(
		{ path: "/home/u/a.ts" },
		theme as never,
		makeContext({ args: { path: "/home/u/a.ts" } }) as never,
	);
	assert.ok(callComponent instanceof QuietLineComponent);
	const lines = callComponent.render(60);
	assert.equal(lines.length, 1);
	assert.equal(lines[0].replace(/<\/?[^>]+>/g, ""), "read ~/a.ts");

	const resultComponent = renderers.renderResult(
		{ content: [{ type: "text", text: "secret output" }], details: undefined },
		{ expanded: false, isPartial: false },
		theme as never,
		makeContext({ args: { path: "/home/u/a.ts" } }) as never,
	);
	assert.ok(resultComponent instanceof EmptyComponent);
	assert.deepEqual(resultComponent.render(), []);
});

test("resolver delegates expanded rows to next renderer without leaking lastComponent", () => {
	const seen: unknown[] = [];
	const nativeCall = {
		render: () => ["NATIVE CALL"],
		invalidate() {},
	};
	const nativeResult = {
		render: () => ["NATIVE RESULT"],
		invalidate() {},
	};
	const nextRenderers = {
		renderCall(_args: unknown, _theme: unknown, context: { lastComponent?: unknown }) {
			seen.push(context.lastComponent);
			return nativeCall;
		},
		renderResult(_result: unknown, _options: unknown, _theme: unknown, context: { lastComponent?: unknown }) {
			seen.push(context.lastComponent);
			return nativeResult;
		},
	};

	const resolver = createQuietResolver({ home: "", isEnabled: () => true });
	const renderers = resolver("read", () => nextRenderers as never);
	assert.ok(renderers?.renderCall && renderers.renderResult);

	const context = makeContext({
		expanded: true,
		lastComponent: new QuietLineComponent(),
	});
	const call = renderers.renderCall({}, theme as never, context as never);
	assert.equal(call, nativeCall);

	const result = renderers.renderResult(
		{ content: [], details: undefined },
		{ expanded: true, isPartial: false },
		theme as never,
		makeContext({ expanded: true, lastComponent: new EmptyComponent() }) as never,
	);
	assert.equal(result, nativeResult);
	assert.deepEqual(seen, [undefined, undefined]);
});

test("resolver throws on expanded rows without next renderer so pi uses its fallback", () => {
	const resolver = createQuietResolver({ home: "", isEnabled: () => true });
	const renderers = resolver("custom_tool", () => undefined);
	assert.throws(() => renderers?.renderCall?.({}, theme as never, makeContext({ expanded: true }) as never));
	assert.throws(() =>
		renderers?.renderResult?.(
			{ content: [], details: undefined },
			{ expanded: true, isPartial: false },
			theme as never,
			makeContext({ expanded: true }) as never,
		),
	);
});

test("disabled resolver passes through to next renderer", () => {
	const resolver = createQuietResolver({ home: "", isEnabled: () => false });
	const marker = { renderCall: () => ({ render: () => [], invalidate() {} }) };
	assert.equal(resolver("read", () => marker as never), marker);
});

test("hide mode uses self shell and renders no lines when collapsed", () => {
	let mode: "line" | "hide" = "hide";
	const resolver = createQuietResolver({ home: "", isEnabled: () => true, getMode: () => mode });
	const nativeCall = { render: () => ["NATIVE CALL"], invalidate() {} };
	const nativeResult = { render: () => ["NATIVE RESULT"], invalidate() {} };
	const nextRenderers = {
		renderCall: () => nativeCall,
		renderResult: () => nativeResult,
	};
	const renderers = resolver("read", () => nextRenderers as never);
	assert.ok(renderers?.renderCall && renderers.renderResult);
	assert.equal(renderers.renderShell, "self");

	const call = renderers.renderCall(
		{ path: "/tmp/a" },
		theme as never,
		makeContext({ args: { path: "/tmp/a" } }) as never,
	);
	assert.ok(call instanceof EmptyComponent);
	assert.deepEqual(call.render(), []);

	const result = renderers.renderResult(
		{ content: [{ type: "text", text: "secret" }], details: undefined },
		{ expanded: false, isPartial: false },
		theme as never,
		makeContext({ args: { path: "/tmp/a" } }) as never,
	);
	assert.ok(result instanceof EmptyComponent);
	assert.deepEqual(result.render(), []);

	// Expanded rows delegate to the native renderer even in hide mode.
	const expandedCall = renderers.renderCall(
		{ path: "/tmp/a" },
		theme as never,
		makeContext({ expanded: true, lastComponent: new EmptyComponent() }) as never,
	);
	assert.equal(expandedCall, nativeCall);
	const expandedResult = renderers.renderResult(
		{ content: [], details: undefined },
		{ expanded: true, isPartial: false },
		theme as never,
		makeContext({ expanded: true, lastComponent: new EmptyComponent() }) as never,
	);
	assert.equal(expandedResult, nativeResult);

	// Mode is fixed per row when the row's renderers are resolved.
	mode = "line";
	const lineRenderers = renderers.renderCall(
		{ path: "/tmp/a" },
		theme as never,
		makeContext({ args: { path: "/tmp/a" } }) as never,
	);
	assert.ok(lineRenderers instanceof EmptyComponent);
});

test("line mode remains the default when getMode is omitted", () => {
	const resolver = createQuietResolver({ home: "", isEnabled: () => true });
	const renderers = resolver("read", () => undefined);
	assert.notEqual(renderers?.renderShell, "self");
	const call = renderers?.renderCall?.({ path: "/tmp/a" }, theme as never, makeContext() as never);
	assert.ok(call instanceof QuietLineComponent);
});

test("command completions offer mode sub-values", () => {
	const commands = new Map<string, { getArgumentCompletions?: (prefix: string) => unknown }>();
	const pi = {
		registerToolRenderer() {},
		on() {},
		getSettings: () => ({ hideThinkingBlock: true }),
		registerCommand(name: string, options: { getArgumentCompletions?: (prefix: string) => unknown }) {
			commands.set(name, options);
		},
	};
	quietViewExtension(pi as never);
	const command = commands.get("quiet-view");
	assert.ok(command?.getArgumentCompletions);
	const values = (prefix: string) =>
		(command.getArgumentCompletions?.(prefix) as { value: string }[] | null)?.map((item) => item.value) ?? [];
	assert.deepEqual(values("mode "), ["mode line", "mode hide"]);
	assert.deepEqual(values("mode h"), ["mode hide"]);
	assert.deepEqual(values("mo"), ["mode"]);
	assert.deepEqual(values("o"), ["on", "off"]);
	assert.deepEqual(values("l"), ["line"]);
	assert.deepEqual(values("h"), ["hide"]);
});

test("mode persistence reads and writes quiet-view.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "quiet-view-"));
	try {
		const path = join(dir, "state", "quiet-view.json");
		assert.equal(readPersistedMode(path), "line");
		writePersistedMode(path, "hide");
		assert.equal(readPersistedMode(path), "hide");
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { mode: "hide" });
		writePersistedMode(path, "line");
		assert.equal(readPersistedMode(path), "line");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(
		resolveConfigPath({ HOME: "/home/u", PI_CODING_AGENT_DIR: "/cfg" }),
		"/cfg/quiet-view.json",
	);
	assert.equal(
		resolveConfigPath({ HOME: "/home/u", PI_QUIET_VIEW_CONFIG: "/tmp/qv.json" }),
		"/tmp/qv.json",
	);
});

test("extension loads persisted hide mode and the command saves changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quiet-view-"));
	const envPath = process.env.PI_QUIET_VIEW_CONFIG;
	const configPath = join(dir, "quiet-view.json");
	try {
		process.env.PI_QUIET_VIEW_CONFIG = configPath;
		writeFileSync(configPath, JSON.stringify({ mode: "hide" }));

		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		let resolver: ((toolName: string, next: () => undefined) => { renderShell?: string } | undefined) | undefined;
		const pi = {
			registerToolRenderer(fn: typeof resolver) {
				resolver = fn;
			},
			on() {},
			getSettings: () => ({ hideThinkingBlock: true }),
			registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
				commands.set(name, options);
			},
		};
		quietViewExtension(pi as never);
		assert.ok(resolver);
		assert.equal(resolver("read", () => undefined)?.renderShell, "self");

		const notifications: string[] = [];
		const ctx = {
			ui: {
				notify: (message: string) => notifications.push(message),
				setHiddenThinkingLabel() {},
			},
		};
		const command = commands.get("quiet-view");
		assert.ok(command);
		await command.handler("mode line", ctx);
		assert.equal(readPersistedMode(configPath), "line");
		assert.equal(resolver("read", () => undefined)?.renderShell, undefined);
		await command.handler("mode hide", ctx);
		assert.equal(readPersistedMode(configPath), "hide");
		assert.equal(resolver("read", () => undefined)?.renderShell, "self");
		assert.ok(notifications.some((line) => line.includes("mode: hide")));
	} finally {
		if (envPath === undefined) delete process.env.PI_QUIET_VIEW_CONFIG;
		else process.env.PI_QUIET_VIEW_CONFIG = envPath;
		rmSync(dir, { recursive: true, force: true });
	}
});
