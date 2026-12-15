// quiet-view —— 精简 pi 对话流里的中间过程（pi 扩展，只改显示）。
//
// 效果：
//   - line 模式（默认）：工具调用折叠时只显示一行标题（read path、$ command、MCP tool args 等），
//     结果、diff、输出全部隐藏；Ctrl+O 或点击该行展开为 pi 原生渲染。
//   - hide 模式：工具调用整行隐藏（含外层空行）；Ctrl+O 可临时展开为原生渲染。
//   - thinking 块隐藏时连 "Thinking..." 标签一起省略（需 hideThinkingBlock: true）。
//   - 不改 pi 安装目录、会话文件、模型可见内容；移除扩展即恢复原样。
//
// 命令：
//   /quiet-view                   查看状态
//   /quiet-view on|off            开关（off 会让出渲染权给默认渲染或链上的其他扩展）
//   /quiet-view mode line|hide    设置折叠方式并写入 ~/.pi/agent/quiet-view.json（hide 或 line 可作为简写）
//   /quiet-view status            查看状态
//
// 已知限制：扩展 API 没有隐藏内置助手文本块、! bash 块、压缩/分支摘要的钩子，
// 这些行仍按 pi 默认样式显示。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ToolRendererResolver,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";

// Minimal structural types so the extension has no runtime imports.
export type Style =
	| "toolTitle"
	| "toolOutput"
	| "accent"
	| "muted"
	| "dim"
	| "error"
	| "warning"
	| "success";

export type Run = { text: string; style?: Style; bold?: boolean; suffix?: boolean };

export type ThemeLike = {
	fg(name: Style, text: string): string;
	bold(text: string): string;
};

export type ComponentLike = {
	render(width: number): readonly string[];
	invalidate(): void;
};

type AnyArgs = Record<string, unknown> | undefined;

const MAX_GENERIC_ARGS_CHARS = 160;

// ---------------------------------------------------------------------------
// Width-safe truncation (no dependency on pi-tui; code points and SGR-free runs)
// ---------------------------------------------------------------------------

function isZeroWidth(cp: number): boolean {
	return (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		cp === 0xfeff
	);
}

function isWide(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

function codePointWidth(cp: number): number {
	if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (isZeroWidth(cp)) return 0;
	if (isWide(cp)) return 2;
	return 1;
}

export function visualWidth(text: string): number {
	let width = 0;
	for (const ch of Array.from(text)) {
		width += codePointWidth(ch.codePointAt(0) ?? 0);
	}
	return width;
}

export function runsWidth(runs: readonly Run[]): number {
	let width = 0;
	for (const run of runs) width += visualWidth(run.text);
	return width;
}

function truncatePlainRuns(runs: readonly Run[], maxWidth: number): Run[] {
	if (maxWidth <= 0) return [];
	if (runsWidth(runs) <= maxWidth) return [...runs];
	const budget = maxWidth - 1;
	const out: Run[] = [];
	let used = 0;
	// Stop at the first character that does not fit. Continuing with later runs would skip a wide
	// character and splice text from a later run into the middle of the line.
	for (const run of runs) {
		if (used >= budget) break;
		let text = "";
		let stopped = false;
		for (const ch of Array.from(run.text)) {
			const w = codePointWidth(ch.codePointAt(0) ?? 0);
			if (used + w > budget) {
				stopped = true;
				break;
			}
			text += ch;
			used += w;
		}
		if (text) out.push({ ...run, text });
		if (stopped) break;
	}
	out.push({ text: "…", style: "dim" });
	return out;
}

/** Truncate styled runs to maxWidth columns, adding an ellipsis when cut. */
export function truncateRuns(runs: readonly Run[], maxWidth: number): Run[] {
	if (maxWidth <= 0) return [];
	if (runsWidth(runs) <= maxWidth) return [...runs];
	let split = runs.length;
	while (split > 0 && runs[split - 1].suffix) split--;
	const suffix = runs.slice(split);
	if (suffix.length > 0) {
		const suffixWidth = runsWidth(suffix);
		if (suffixWidth <= maxWidth) {
			return [
				...truncatePlainRuns(runs.slice(0, split), maxWidth - suffixWidth),
				...suffix,
			];
		}
	}
	return truncatePlainRuns(runs, maxWidth);
}

export function renderRuns(
	runs: readonly Run[],
	theme: ThemeLike,
	width: number,
	padX = 0,
): string {
	const prefixWidth = Math.min(padX, Math.max(0, width));
	const available = width - prefixWidth;
	if (available <= 0) return " ".repeat(prefixWidth);
	const fitted = truncateRuns(runs, available);
	const text = fitted
		.map((run) => {
			let out = run.text;
			if (run.bold) out = theme.bold(out);
			if (run.style) out = theme.fg(run.style, out);
			return out;
		})
		.join("");
	return " ".repeat(prefixWidth) + text;
}

// ---------------------------------------------------------------------------
// Argument formatting
// ---------------------------------------------------------------------------

export function sanitizeInlineText(text: string): string {
	return text
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\r\n\t\u2028\u2029]+/g, " ")
		.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, "")
		.replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
		.replace(/ {2,}/g, " ")
		.trim();
}

function asRecord(args: unknown): AnyArgs {
	return args && typeof args === "object" && !Array.isArray(args)
		? (args as Record<string, unknown>)
		: undefined;
}

function rawString(value: unknown): string | null {
	if (typeof value === "string") return sanitizeInlineText(value);
	if (value == null) return "";
	return null;
}

function firstStringArg(args: unknown, names: string[]): string | null {
	const record = asRecord(args);
	if (!record) return "";
	for (const name of names) {
		if (Object.prototype.hasOwnProperty.call(record, name)) {
			return rawString(record[name]);
		}
	}
	return "";
}

function numberArg(args: unknown, name: string): number | undefined {
	const value = asRecord(args)?.[name];
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function shortenPath(path: string, home = ""): string {
	if (!home) return path;
	if (path === home) return "~";
	const prefix = home.endsWith("/") ? home : `${home}/`;
	return path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path;
}

function formatLineRange(args: unknown): string {
	const offset = numberArg(args, "offset");
	const limit = numberArg(args, "limit");
	if (offset === undefined && limit === undefined) return "";
	const start = offset === undefined ? 1 : offset;
	if (limit === undefined || limit <= 0) return `:${start}`;
	return `:${start}-${start + limit - 1}`;
}

function genericArgsPreview(args: unknown): string {
	if (args == null) return "";
	let raw: string | undefined;
	try {
		raw = JSON.stringify(args);
	} catch {
		raw = "[…]";
	}
	if (!raw || raw === "{}") return "";
	const clean = sanitizeInlineText(raw);
	const chars = Array.from(clean);
	if (chars.length <= MAX_GENERIC_ARGS_CHARS) return clean;
	return `${chars.slice(0, MAX_GENERIC_ARGS_CHARS - 1).join("")}…`;
}

/** Format a tool invocation as compact styled runs (one visual line). */
export function formatToolRuns(
	toolName: string,
	args: unknown,
	options: { home?: string; isError?: boolean; isPartial?: boolean } = {},
): Run[] {
	const home = options.home ?? "";
	const runs: Run[] = [];
	const title = (text: string) => runs.push({ text, style: "toolTitle", bold: true });
	const accent = (text: string) => runs.push({ text, style: "accent" });
	const plain = (text: string, style: Style = "toolOutput") => runs.push({ text, style });

	const pathArg = () => {
		const path = firstStringArg(args, ["file_path", "path"]);
		if (path === null) return accent("[invalid arg]");
		return accent(shortenPath(path || "...", home));
	};

	switch (toolName) {
		case "bash": {
			title("$");
			const command = rawString(asRecord(args)?.command);
			if (command === null) {
				runs.push({ text: " [invalid arg]", style: "error" });
			} else {
				runs.push({ text: " " });
				title(command || "...");
			}
			const timeout = numberArg(args, "timeout");
			if (timeout) plain(` (timeout ${timeout}s)`, "muted");
			break;
		}
		case "read": {
			title("read");
			runs.push({ text: " " });
			pathArg();
			const range = formatLineRange(args);
			if (range) runs.push({ text: range, style: "warning" });
			break;
		}
		case "edit":
		case "write": {
			title(toolName);
			runs.push({ text: " " });
			pathArg();
			break;
		}
		case "grep": {
			title("grep");
			const pattern = firstStringArg(args, ["pattern"]);
			runs.push({ text: " " });
			if (pattern === null) runs.push({ text: "[invalid arg]", style: "error" });
			else accent(`/${pattern}/`);
			const path = firstStringArg(args, ["path"]);
			plain(` in ${path === null ? "[invalid arg]" : shortenPath(path || ".", home)}`);
			const glob = firstStringArg(args, ["glob"]);
			if (glob) plain(` (${glob})`);
			const limit = numberArg(args, "limit");
			if (limit !== undefined) plain(` limit ${limit}`, "muted");
			break;
		}
		case "find": {
			title("find");
			const pattern = firstStringArg(args, ["pattern"]);
			runs.push({ text: " " });
			if (pattern === null) runs.push({ text: "[invalid arg]", style: "error" });
			else accent(pattern || "...");
			const path = firstStringArg(args, ["path"]);
			plain(` in ${path === null ? "[invalid arg]" : shortenPath(path || ".", home)}`);
			const limit = numberArg(args, "limit");
			if (limit !== undefined) plain(` (limit ${limit})`, "muted");
			break;
		}
		case "ls": {
			title("ls");
			runs.push({ text: " " });
			const path = firstStringArg(args, ["path"]);
			if (path === null) runs.push({ text: "[invalid arg]", style: "error" });
			else accent(shortenPath(path || ".", home));
			const limit = numberArg(args, "limit");
			if (limit !== undefined) plain(` (limit ${limit})`, "muted");
			break;
		}
		default: {
			title(sanitizeInlineText(toolName) || "...");
			const preview = genericArgsPreview(args);
			if (preview) plain(` ${preview}`, "muted");
			break;
		}
	}

	if (options.isError) runs.push({ text: " [failed]", style: "error", suffix: true });
	else if (options.isPartial) runs.push({ text: " …", style: "dim", suffix: true });

	return runs;
}

export function formatToolLine(
	toolName: string,
	args: unknown,
	theme: ThemeLike,
	width: number,
	options: { home?: string; isError?: boolean; isPartial?: boolean; padX?: number } = {},
): string {
	return renderRuns(formatToolRuns(toolName, args, options), theme, width, options.padX ?? 0);
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export class QuietLineComponent implements ComponentLike {
	private runs: Run[] = [];
	private theme: ThemeLike | undefined;
	private padX = 0;
	private cachedWidth = -1;
	private cached: string[] = [];

	set(runs: Run[], theme: ThemeLike, padX: number): void {
		this.runs = runs;
		this.theme = theme;
		this.padX = padX;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedWidth = -1;
	}

	render(width: number): readonly string[] {
		if (!this.theme) return [];
		if (this.cachedWidth !== width) {
			this.cachedWidth = width;
			this.cached = [renderRuns(this.runs, this.theme, width, this.padX)];
		}
		return this.cached;
	}
}

export class EmptyComponent implements ComponentLike {
	render(): readonly string[] {
		return [];
	}
	invalidate(): void {}
}

class DelegateToDefault extends Error {
	constructor() {
		super("quiet-view: delegate to pi default renderer");
		this.name = "DelegateToDefault";
	}
}

type RenderCallParams = Parameters<NonNullable<ToolRenderers["renderCall"]>>;
type RenderResultParams = Parameters<NonNullable<ToolRenderers["renderResult"]>>;
type RenderTheme = RenderCallParams[1];
type RenderContext = RenderCallParams[2];

function delegateCall(
	nextRenderers: ToolRenderers | undefined,
	args: RenderCallParams[0],
	theme: RenderTheme,
	context: RenderContext,
) {
	if (!nextRenderers?.renderCall) throw new DelegateToDefault();
	// Never pass our own component as lastComponent: native renderers may cast it to their type.
	return nextRenderers.renderCall(args, theme, { ...context, lastComponent: undefined });
}

function delegateResult(
	nextRenderers: ToolRenderers | undefined,
	result: RenderResultParams[0],
	options: RenderResultParams[1],
	theme: RenderTheme,
	context: RenderContext,
) {
	if (!nextRenderers?.renderResult) throw new DelegateToDefault();
	return nextRenderers.renderResult(result, options, theme, { ...context, lastComponent: undefined });
}

export type ViewMode = "line" | "hide";

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const custom = env.PI_QUIET_VIEW_CONFIG?.trim();
	if (custom) return custom;
	const agentDir =
		env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME ?? "", ".pi", "agent");
	return join(agentDir, "quiet-view.json");
}

export function readPersistedMode(path: string): ViewMode {
	try {
		const data = JSON.parse(readFileSync(path, "utf8")) as { mode?: unknown };
		return data.mode === "hide" ? "hide" : "line";
	} catch {
		return "line";
	}
}

export function writePersistedMode(path: string, mode: ViewMode): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ mode }, null, 2)}\n`);
}

export type QuietResolverOptions = {
	home: string;
	isEnabled: () => boolean;
	/** Mode fixed for each tool row when its component is created. Default: line. */
	getMode?: () => ViewMode;
};

export function createQuietResolver(options: QuietResolverOptions): ToolRendererResolver {
	return (toolName, next) => {
		if (!options.isEnabled()) return next();
		const hide = options.getMode?.() === "hide";
		const nextRenderers = next();
		return {
			// Hide mode requires self shell: ToolExecutionComponent returns no lines at all when a self-shell
			// row has no content, which also removes its outer Spacer. Line mode keeps the native shell.
			renderShell: hide ? "self" : nextRenderers?.renderShell,
			renderCall(args, theme, context) {
				if (context.expanded) return delegateCall(nextRenderers, args, theme, context);
				if (hide) {
					return context.lastComponent instanceof EmptyComponent
						? context.lastComponent
						: new EmptyComponent();
				}
				const runs = formatToolRuns(toolName, args, {
					home: options.home,
					isError: context.isError,
					isPartial: context.isPartial,
				});
				const component =
					context.lastComponent instanceof QuietLineComponent
						? context.lastComponent
						: new QuietLineComponent();
				const padX =
					nextRenderers?.renderShell === "self"
						? Math.max(0, context.outputPad ?? 1)
						: 0;
				component.set(runs, theme, padX);
				return component;
			},
			renderResult(result, resultOptions, theme, context) {
				if (resultOptions.expanded) {
					return delegateResult(nextRenderers, result, resultOptions, theme, context);
				}
				return context.lastComponent instanceof EmptyComponent
					? context.lastComponent
					: new EmptyComponent();
			},
		};
	};
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

const USAGE = "Usage: /quiet-view [on|off|status|mode line|mode hide]";
const ON_MESSAGE =
	"Quiet view is on: collapsed tool calls use the current mode, output stays hidden until expanded, and hidden thinking labels are blank.";
const OFF_MESSAGE =
	"Quiet view is off: new tool rows use pi's default rendering (or the next renderer in the chain) and the default hidden thinking label is restored.";
const MODE_HIDE_MESSAGE =
	"Quiet view mode: hide. New tool rows are fully hidden; press Ctrl+O to expand them with pi's native renderer.";
const MODE_LINE_MESSAGE =
	"Quiet view mode: line. New tool rows show one invocation line; press Ctrl+O to expand.";

export default function quietViewExtension(pi: ExtensionAPI) {
	const configPath = resolveConfigPath();
	let enabled = true;
	let mode: ViewMode = readPersistedMode(configPath);
	let appliedThinkingLabel = false;
	let lastCtx: ExtensionContext | undefined;

	const applyLabel = (ctx: ExtensionContext) => {
		ctx.ui.setHiddenThinkingLabel("");
		appliedThinkingLabel = true;
	};

	const restoreLabel = (ctx: ExtensionContext) => {
		if (!appliedThinkingLabel) return;
		ctx.ui.setHiddenThinkingLabel();
		appliedThinkingLabel = false;
	};

	if (typeof pi.registerToolRenderer === "function") {
		pi.registerToolRenderer(
			createQuietResolver({
				home: process.env.HOME ?? "",
				isEnabled: () => enabled,
				getMode: () => mode,
			}),
		);
	}

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		if (enabled) applyLabel(ctx);
	});

	pi.on("session_shutdown", async () => {
		if (lastCtx) {
			try {
				restoreLabel(lastCtx);
			} catch {
				// The UI can already be disposed during shutdown.
			}
		}
		lastCtx = undefined;
	});

	const setMode = (next: ViewMode, ctx: ExtensionContext) => {
		mode = next;
		let saveError: string | undefined;
		try {
			writePersistedMode(configPath, next);
		} catch (error) {
			saveError = error instanceof Error ? error.message : String(error);
		}
		if (saveError) {
			ctx.ui.notify(
				`Quiet view mode: ${next}. Could not save ${configPath}: ${saveError}`,
				"warning",
			);
			return;
		}
		ctx.ui.notify(next === "hide" ? MODE_HIDE_MESSAGE : MODE_LINE_MESSAGE, "info");
	};

	pi.registerCommand("quiet-view", {
		description: "Compact or hide tool calls and hide the thinking label",
		getArgumentCompletions: (prefix) => {
			const trimmedStart = prefix.trimStart().toLowerCase();
			const modeMatch = /^mode\s+(.*)$/.exec(trimmedStart);
			if (modeMatch) {
				const valuePrefix = modeMatch[1].trim();
				const items = ["line", "hide"].filter(
					(item) => item.startsWith(valuePrefix) && item !== valuePrefix,
				);
				return items.length > 0
					? items.map((value) => ({ value: `mode ${value}`, label: value }))
					: null;
			}
			const query = trimmedStart.replace(/\s+$/, "");
			const items = ["on", "off", "status", "mode", "line", "hide"].filter((item) => item.startsWith(query));
			return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const [action = "", value = ""] = args.trim().toLowerCase().split(/\s+/);

			if (action === "" || action === "status") {
				const settings = pi.getSettings?.() as { hideThinkingBlock?: boolean } | undefined;
				const hidden = settings?.hideThinkingBlock === true;
				const lines = [
					`quiet-view: ${enabled ? "on" : "off"}`,
					`mode: ${mode}`,
					`thinking block hidden by setting: ${hidden ? "yes" : "no"}`,
				];
				if (!hidden) {
					lines.push("Press Ctrl+T (or set hideThinkingBlock: true) to hide thinking blocks and their label.");
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (action === "on") {
				enabled = true;
				applyLabel(ctx);
				ctx.ui.notify(ON_MESSAGE, "info");
				return;
			}

			if (action === "off") {
				enabled = false;
				restoreLabel(ctx);
				ctx.ui.notify(OFF_MESSAGE, "info");
				return;
			}

			if (action === "mode") {
				if (value === "") {
					ctx.ui.notify(`Quiet view mode: ${mode}`, "info");
					return;
				}
				if (value === "line" || value === "hide") {
					setMode(value, ctx);
					return;
				}
				ctx.ui.notify(USAGE, "warning");
				return;
			}

			if (action === "line" || action === "hide") {
				setMode(action, ctx);
				return;
			}

			ctx.ui.notify(USAGE, "warning");
		},
	});
}
