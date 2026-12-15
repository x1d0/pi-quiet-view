# pi-quiet-view

精简 pi 对话流里的中间过程。只改 TUI 显示，不改会话记录和模型上下文。

## 效果

有两种折叠模式，模式在创建工具行时确定。

**`line` 模式（默认）**：每个工具调用只占一行标题，工具输出、diff、语法高亮全部隐藏：

```text
 read ~/proj/a.ts:10-19
 $ npm test
 edit ~/proj/a.ts
 mcp__server__search {"query":"TODO","limit":20}
```

- `Ctrl+O` 或点击该行：展开为 pi 原生渲染，再按一次折回。
- 失败的行尾追加红色 `[failed]`；运行中的行尾追加 `…`。
- 沿用 pi 的默认 Box shell，标题行上下仍有留白；需要完全隐藏请用 `hide` 模式。

**`hide` 模式**：工具调用整行不显示，连外层空行一起去掉；`Ctrl+O` 展开时用 pi 原生渲染显示。

通用说明：

- `hideThinkingBlock: true` 时，thinking 块连 `Thinking...` 标签一起省略（隐藏标签设为空串）。
- 末尾助手消息、中间助手文本、`!` bash 块、压缩/分支摘要、技能调用块仍按 pi 默认样式显示。
- 两种模式都不隐藏工具结果里的内联图片（pi 在 renderer 之外绘制图片）；需要时设 `showImages: false`。
- `hide` 模式展开后的行由原生 renderer 绘制，但没有默认 Box 的背景和上下留白；该模式为了让折叠行不占任何行而固定使用 self shell。

## 命令

```text
/quiet-view                   查看状态
/quiet-view status            查看状态
/quiet-view on|off            开关（影响之后创建的工具行）
/quiet-view mode line|hide    设置模式（`/quiet-view line`、`/quiet-view hide` 也可）
```

`off` 把渲染权交给默认渲染或链上的其他工具渲染扩展。模式切换只影响之后创建的工具行，已有行保持创建时的模式。`on|off` 开关不写入配置文件，扩展重新加载后恢复 `on`。

模式写入 `~/.pi/agent/quiet-view.json`（受 `PI_CODING_AGENT_DIR` 影响，也可用 `PI_QUIET_VIEW_CONFIG` 指定路径），扩展加载时读取并作为默认模式。切到 `hide` 后执行 `/reload`，所有历史工具行也会按 `hide` 重建；新会话同样保持该模式。改回 `line` 或删除该文件即恢复默认。

## 与其他工具渲染扩展共存

多个扩展都用 `pi.registerToolRenderer` 时，resolver 按 `~/.pi/agent/settings.json` 里 `packages` 的顺序运行，先注册的先接管。要让本扩展生效，把它放在其他工具渲染扩展前面。

## 安装

从 npm 安装：

```bash
pi install npm:pi-quiet-view
```

或者克隆仓库后作为本地包加载：

```bash
git clone https://github.com/x1d0/pi-quiet-view.git
```

编辑 `~/.pi/agent/settings.json`，把本地绝对路径放在 `packages` 数组最前面：

```json
{
  "packages": [
    "/absolute/path/to/pi-quiet-view"
  ]
}
```

然后在 pi 里执行 `/reload`。也可以用 `pi -e /absolute/path/to/pi-quiet-view` 临时试一次。

要求 pi >= 1.0.1（提供 `pi.registerToolRenderer`）。

## 非破坏性

- 不改 pi 安装目录，不需要补丁。
- 不改会话文件、不改发给模型的消息。
- 删除 `packages` 里的路径并 `/reload` 即恢复原样。

## 开发

需要 Node >= 22.18.0 和 TypeScript（`tsc`）。类型检查需要 pi 的 `@earendil-works/pi-coding-agent` 类型声明和 `@types/node`。

```bash
npm test
npm run typecheck
```

## License

MIT
