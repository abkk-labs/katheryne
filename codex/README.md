# Katheryne · Codex 版

把需要你本人处理的事（要问 / 回复、要你定、到时点头）整理成一张清单，在 Codex 桌面 App 里打开、点完成。形式是一个 Codex 插件：MCP server（`../mcp/` 的共用代码）+ skill + hooks。

- 规则正本：`../spec/README.md`。这个文件夹只放入口和插件，不改规则。
- 适配：Codex 桌面 App（`/Applications/ChatGPT.app`，本机实测版本 26.1120.50957）和 codex-cli 0.171.0。
- 状态：预览（0.1.0）。本机已经装上，并用 `codex exec` 实际跑过一轮：插件的 MCP server 能启动，`katheryne_show` 返回了真实清单，SessionStart hook 把清单注入了对话。界面在一个按 MCP Apps 协议搭的测试宿主里点过一遍；**还没在 Codex App 里实际打开过面板**，装好后需要你看一眼。

## 装法

从 GitHub 装：

```bash
codex plugin marketplace add abkk-labs/katheryne
codex plugin add katheryne@katheryne
```

从本地仓库装（开发时用）：

```bash
codex plugin marketplace add /path/to/katheryne
codex plugin add katheryne@katheryne
```

也可以加完 marketplace 后在 Codex App 的插件目录里点安装。装好后：

1. 重启 Codex App。
2. 到 **Settings → Hooks**（或输入框上的 **Review hooks**）信任 Katheryne 的两个 hook。不信任也能用，只是没有会话开始时的那一行和新事项提醒。
3. 可选：要指定记账文件，在启动 Codex 的环境里设 `KATHERYNE_LEDGERS`（多份用逗号分隔）；不设就自动读 `~/.katheryne/` 下所有记账文件。不想要系统通知就设 `KATHERYNE_NOTIFY=false`。

根目录的 `.agents/plugins/marketplace.json` 就是给 `codex plugin marketplace add` 用的，指向 `codex/plugin/`。

## 用起来

- **打开清单**：对话侧面板的标签页里选 Katheryne（thread entrypoint），或者左侧栏的 Katheryne（global entrypoint）；也可以在对话里说「看看 Katheryne」「有什么要我处理的」。
- 清单的样子和动作与 Claude 桌面版一样：按记账文件分组，复制转发、完成、忽略、采纳建议、回复、撤销，顶上一行是横条，右边「刷新」「＋ 加一条」。
- **会话开始**：hook 在界面上显示一行横条（Codex 的 hook 消息以提示形式显示），并把清单摘要告诉模型。
- **发消息时**：有新事项就在界面上提示一次「Katheryne 新事项（…）：…」，同一条只提示一次。
- **系统通知**：MCP server 运行时每 15 秒重读一次，有新事项发一条 macOS 通知。
- **回复**：如果记账文件的 `ownerSession` 是 Codex 会话的 UUID，「回复」和「采纳建议」会用 `codex queue --thread <UUID> --resume` 把消息排进那个会话；不是（比如 Claude Code 的 `local_…`、DeepSeek Harness 的 `session-…`）就复制到剪贴板。
- **在 Codex 里当维护方**：插件自带的 skill 告诉模型什么时候往清单里记事、收到「关于 Q-…」消息时怎么处理。

## 宿主能力

核对方法：读本机安装的 Codex App 的 `app.asar`、已装插件的结构、`codex --help`，以及官方文档。

| 需要的能力 | Codex | 做法 |
|---|---|---|
| 对话旁常驻面板 | MCP App 可以声明 thread entrypoint（对话侧面板的标签页）和 global entrypoint（左侧栏），规格表写的是桌面端支持 | `katheryne_show` 的 `_meta["openai/ui"].entrypoints` 声明两种。本地插件能不能用 thread entrypoint 还没在 App 里确认。出处：[OpenAI MCP Extensions](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints) |
| 对话里的交互界面 | 支持 MCP Apps：`text/html;profile=mcp-app`，`app.asar` 里有 `ui/message`、`openai/ui` 等实现 | 共用界面 `ui://katheryne/panel.html`。出处：[Add UI](https://developers.openai.com/plugins/build/chatgpt-ui.md) |
| 输入框附近常驻一行 | 没有 | 会话开始时 hook 的 `systemMessage` 显示一行横条；面板顶上一行就是横条 |
| 弹提示 | hook 输出的 `systemMessage` 会在界面上显示成一条提示 | `UserPromptSubmit` hook 在有新事项时提示一次。出处：[Hooks](https://learn.chatgpt.com/docs/hooks.md) |
| 系统通知 | `notify` 配置只支持回合结束，而且本机已经被 Computer Use 占用 | 不碰 `notify`；MCP server 自己用 `osascript` 发 macOS 通知 |
| 定时检查文件 | 有 automations，但会跑模型 | MCP server 进程里每 15 秒重读；hook 在会话开始和每次发消息时重读 |
| 给别的会话发消息 | `codex queue --thread <UUID或名称> --message <文本> --resume`（本机 0.171.0 实测有） | 回复和采纳建议用它；优先用 Codex 传进来的 `CODEX_CLI_PATH` |
| 读写本机文件 | 插件的 MCP server 和 hook 是本机进程 | 只碰记账文件（只读）、旁边的 events 文件（只追加）、`me.json` 和 `~/.katheryne/.state/codex/` |
| 插件格式 | `.codex-plugin/plugin.json` + `.mcp.json` + `skills/` + `hooks/hooks.json`；hook 命令能用 `$PLUGIN_ROOT` | 出处：[Package your plugin](https://developers.openai.com/plugins/build/plugins.md)、本机 `~/.codex/plugins/cache/` 里的官方插件 |
| Node 运行时 | App 自带 `cua_node`（本机 v24.22.3） | `plugin/scripts/run-node` 依次找 `CODEX_MCP_NODE_PATH`、App 自带的 node、系统 node |

## 已知限制

- 面板在 Codex App 里的实际效果、thread entrypoint 对本地插件是否生效，都还没确认。
- 带 hooks 的插件要用户手动信任 hooks；插件更新后要重新信任。
- 关掉 Codex 就没有系统通知。
- 只做了 macOS。

## 文件

```
codex/
  src/main.js                       MCP server 入口（codex queue、entrypoints）
  src/hook.js                       hook 入口
  plugin/                           插件本体（marketplace 指向这里）
    .codex-plugin/plugin.json
    .mcp.json
    hooks/hooks.json
    hooks/katheryne-hook.js         构建产物
    server/index.js                 构建产物
    scripts/run-node                找 Node 运行时
    skills/katheryne/SKILL.md
    assets/icon.png
```
