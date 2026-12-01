# Katheryne · Codex 版

把需要你本人处理的事（要问 / 回复、要你定、到时点头）整理成一张清单，在 Codex 桌面 App 里打开、点完成。形式是一个 Codex 插件：MCP server（`../mcp/`）+ skill + hooks。

- 规则正本：`../spec/README.md`。这个文件夹只放入口和插件，不改规则。
- 适配：Codex 桌面 App（`/Applications/ChatGPT.app`，本机实测版本 26.1120.50957）和 codex-cli 0.171.0。
- 状态：0.2.0。在本机 Codex App 里装上实测过：左侧栏「•••」里的入口、对话侧面板的标签页都能打开清单，完成、撤销、回复都点过，事件文件里写对了。自动抽取的界面也在 App 里打开过；抽取本身用测试替身跑过整条链路（假的 Codex 对话库 + 假的 codex 可执行文件），用真模型只试过一次 `codex exec` 调用。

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

从 0.1.0 升级：`codex plugin remove katheryne@katheryne` 再 `codex plugin add katheryne@katheryne`（本地插件的缓存按版本号分目录）。

装好后：

1. 重启 Codex App。
2. 到 **Settings → Hooks**（或输入框上的 **Review hooks**）信任 Katheryne 的三个 hook。不信任也能用，只是没有会话开始时的那一行、新事项提醒，以及「每轮回复结束后整理当前对话」。插件更新后要重新信任。
3. 可选：要指定记账文件，在启动 Codex 的环境里设 `KATHERYNE_LEDGERS`（多份用逗号分隔）；不设就自动读 `~/.katheryne/` 下所有记账文件。不想要系统通知就设 `KATHERYNE_NOTIFY=false`。

根目录的 `.agents/plugins/marketplace.json` 就是给 `codex plugin marketplace add` 用的，指向 `codex/plugin/`。

## 用起来

- **打开清单**：
  - 左侧栏：点图标栏里的「•••」，选「打开 Katheryne 清单」（global entrypoint），清单全屏打开，右下角能接着聊。
  - 对话侧面板：在对话右上角打开标签页，点「打开」那一栏右边的「…」，选「打开 Katheryne 清单」（thread entrypoint）。
  - 也可以在对话里说「看看 Katheryne」「有什么要我处理的」。
- **清单**：按记账文件分组，每组分要问 / 回复、要你定、到时点头，下面是最近已办完。顶上一行是横条（`Katheryne  要你定 N · 要问 N · 到时 N  最久等 N 天`），右边「刷新」「＋ 加一条」「自动抽取」。
- **完成 / 忽略 / 采纳建议 / 撤销**：别人的记账文件只在旁边的 `<文件名>-events.jsonl` 追加一行，这一条挪进「最近已办完」，标「等<owner>同步」；自己手动加的（`me.json`）和自动抽取的那份直接改文件。
- **回复**（spec 第 2、3 节）：别人的记账文件里每一条都能回复，不管有没有 `ownerSession`。
  1. 按「发送」后先在 `<文件名>-events.jsonl` 追加 `{"id","action":"reply","at","note":"<原话>"}`（原话最多 2000 字，不加前缀），写进去就算送到。
  2. `ownerSession` 是 Codex 会话的 UUID 时，再用 `codex queue --thread <UUID> --resume` 把「关于 <id>（<标题>）：<原话>」排进那个会话。
  3. 提示：发出去了写「已发给<owner>」，只写了事件写「已记下，<owner>下次同步时会看到」；直发失败不用再复制。
  4. 事件写失败才复制原文，提示「没写进记账文件，已复制，去<owner>那里粘贴」，输入框里的字不清空。
  5. 回复不改这一条的状态。`me.json` 那组和自动抽取那组没有回复。
- **采纳建议**：写 `done` 事件（note 是「按建议：…」）；有 Codex 的 `ownerSession` 时同时直发「我采纳建议——…」。
- **会话开始**：hook 在界面上显示一行横条，并把清单摘要告诉模型。
- **发消息时**：有新事项就在界面上提示一次「Katheryne 新事项（…）：…」，同一条只提示一次。
- **系统通知**：MCP server 运行时每 15 秒重读一次，有新事项发一条 macOS 通知；多个 server 进程之间同一条只通知一次。
- **在 Codex 里当维护方**：插件自带的 skill 告诉模型什么时候往清单里记事、收到「关于 Q-…」消息时怎么处理。

## 自动抽取（spec 第 8 节）

读本机 Codex 自己的对话记录，用最便宜的模型把要你本人出面的事抽出来，写进 `~/.katheryne/extract-codex.json`（`owner` 是「Codex 自动抽取」，不写 `ownerSession`）。各家只看自己抽的：自动发现记账文件时跳过别家的 `extract-*.json`，Claude Code、DeepSeek Harness 也不显示这一份。

- **开关**：默认全部关闭。在清单右上角点「自动抽取」，按项目（Codex 对话的工作目录）逐个「打开」，打开前会提示「打开后会用模型读这个项目的对话，花少量额度」，要再点一次「确认打开」。也可以让 Codex 调 `katheryne_extract`。
- **什么时候整理**：
  - 当前对话：每轮回复结束后，`Stop` hook 在后台（`async`）整理一次，不挡对话。
  - 同一项目的别的对话：MCP server 大约每 5 分钟整理一次。多个 server 进程之间靠锁文件只让一个去跑。
  - 「现在整理一遍」按钮：立刻整理所有打开的项目。
  - 打开开关前一天以前就不活跃的旧对话不回头整理，只从现在往后看。
- **读什么**：只读用户自己发起的对话（Codex App 和 CLI 里的），跳过别的程序用 `codex exec` 跑出来的对话和子代理。每个对话记着读到哪一条，只把新消息交给模型，从最新的往前取，总共约 16000 字。系统注入的内容（AGENTS.md 之类）和 AI 的过程消息（commentary）不算。
- **对话记录在哪**：Codex 26.x 把对话列表放在 `$CODEX_HOME/state_<N>.sqlite` 的 `threads` 表，消息放在 `thread_history_<N>.sqlite` 的 `thread_items` 表（`userMessage` / `agentMessage`）。插件用 Node 自带的 `node:sqlite` 只读打开，取编号最大的那个库，不改 Codex 的任何文件。这是 Codex 的内部格式，升级后可能变；读不到时整理失败，错误显示在「自动抽取」里，清单照常能用。
- **怎么调模型**：Codex 没有给插件调模型的接口，插件跑一次性的 `codex exec`：

  ```bash
  codex exec --ephemeral --ignore-user-config --skip-git-repo-check -s read-only \
    --disable hooks -m <模型> -c 'model_reasoning_effort="low"' \
    --output-schema <抽取结果的 JSON Schema> -o <输出文件> -
  ```

  提示词从 stdin 进。`--ephemeral` 不留对话记录，`--ignore-user-config` 不加载你的插件、MCP 和 hooks（所以不会递归触发 Katheryne 自己），`-s read-only` 不让模型动文件。走的是你自己的 Codex 登录和额度。实测一次约 2 万 token（大部分是 Codex 自带的系统提示），8 秒左右。
- **用哪个模型**：默认取本机模型目录（`$CODEX_HOME/models_cache.json`）里可见、说明里写着 affordable 的最新一档，本机是 `gpt-6-luna`（"Fast and affordable model for easier tasks"），推理强度用 low；读不到目录时用 `gpt-6-luna`。在「自动抽取」里可以换成任何 `codex exec -m` 认的模型名，留空恢复默认。
- **抽什么**：提示词照 `claude-code/hooks/register.tsx` 的 `SYSTEM`，按 spec 第 8 节收紧了字段长度。模型输出用 `--output-schema` 约束成 JSON。和已有未完成事项同标题的不重复加；对话显示已经处理的放进 `resolved`，直接办完并写一句结果。
- **这一份由插件自己维护**：完成、忽略、采纳建议、撤销直接改文件，不写事件；读不懂时不覆盖。别的宿主对这一份点了完成等，会在 `extract-codex-events.jsonl` 追加事件，插件读到后应用回文件（读到哪个字节记在 `~/.katheryne/.state/codex/`）。编号前缀、7 天清理同第 7 节。
- **新事项**：抽出来的新条目照第 5 节提醒（面板标「新」、系统通知、发消息时的提示），第一批也提醒。
- **起草转发**：抽取那份里没有转发原文的「要问」有「起草转发」按钮，用同一个模型起草一段，写进这一条的 `forward`。提示词照 Claude Code 版。

## 宿主能力

核对方法：读本机安装的 Codex App 的 `app.asar`、已装插件的结构、`codex --help`、官方文档，并在 App 里实际打开。

| 需要的能力 | Codex | 做法 |
|---|---|---|
| 对话旁常驻面板 | MCP App 可以声明 thread entrypoint（对话侧面板的标签页）和 global entrypoint（左侧栏） | `katheryne_show` 的 `_meta["openai/ui"].entrypoints` 声明两种。本地插件两种都能用，已在 App 里打开过。侧面板是用户开合的标签页，不会自己弹出。出处：[OpenAI MCP Extensions](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints) |
| 对话里的交互界面 | 支持 MCP Apps：`text/html;profile=mcp-app`，界面跑在 `web-sandbox.oaiusercontent.com` 的沙箱 webview 里 | 界面 `ui://katheryne/panel.html`。出处：[Add UI](https://developers.openai.com/plugins/build/chatgpt-ui.md) |
| 输入框附近常驻一行 | 没有，见下一节 | 会话开始时 hook 的 `systemMessage` 显示一行横条；面板顶上一行就是横条 |
| 弹提示 | hook 输出的 `systemMessage` 会在界面上显示成一条提示 | `UserPromptSubmit` hook 在有新事项时提示一次。出处：[Hooks](https://learn.chatgpt.com/docs/hooks.md) |
| 系统通知 | `notify` 配置只支持回合结束，而且本机已经被 Computer Use 占用 | 不碰 `notify`；MCP server 自己用 `osascript` 发 macOS 通知 |
| 定时检查文件 | 有 automations，但会跑模型 | MCP server 进程里每 15 秒重读；hook 在会话开始和每次发消息时重读 |
| 每轮回复结束后做事 | `Stop` hook，可以 `async: true` 在后台跑 | 自动抽取整理当前对话 |
| 调模型 | 没有给插件的接口 | `codex exec --ephemeral --ignore-user-config …`，见上一节 |
| 读宿主自己的对话 | 没有公开接口；对话在 `$CODEX_HOME` 下的 SQLite 里 | 只读打开，见上一节 |
| 给别的会话发消息 | `codex queue --thread <UUID或名称> --message <文本> --resume`（本机 0.171.0 实测有） | 回复和采纳建议用它；优先用 Codex 传进来的 `CODEX_CLI_PATH` |
| 读写本机文件 | 插件的 MCP server 和 hook 是本机进程 | 只碰记账文件（只读）、旁边的 events 文件（只追加）、`me.json`、`extract-codex.json` 和 `~/.katheryne/.state/codex/`；Codex 的对话库只读 |
| 复制到剪贴板 | 界面的 iframe 里 `navigator.clipboard` 被拦 | 资源上声明 `permissions.clipboardWrite`（插件详情页的「设备访问权限 → 剪贴板」默认是「询问」）；被拦时由 server 用 `pbcopy` 复制 |
| 插件格式 | `.codex-plugin/plugin.json` + `.mcp.json` + `skills/` + `hooks/hooks.json`；hook 命令能用 `$PLUGIN_ROOT` | 出处：[Package your plugin](https://developers.openai.com/plugins/build/plugins.md)、本机 `~/.codex/plugins/cache/` 里的官方插件 |
| Node 运行时 | App 自带 `cua_node`（本机 v24.22.3，带 `node:sqlite`） | `plugin/scripts/run-node` 依次找 `CODEX_MCP_NODE_PATH`、App 自带的 node、系统 node |

### 输入框上方一行：查了哪些地方

结论：Codex App（26.1120.50957）没有给插件放常驻文字的位置。查过这些：

- **插件入口类型**：App 解析 `_meta["openai/ui"].entrypoints` 时只认 `file`、`global`、`thread`、`deepLink`、`settings` 五种（`app.asar` 里的校验 schema）。`global` 额外能带 `greeting`、`header`、`quickAction`，只在全屏打开插件时显示，不常驻。没有状态栏、输入框、工具栏类的入口。
- **`openai/ui` 的其它字段**：只有 `availableDisplayModes`、`preferredDisplayMode`（inline / fullscreen / pip）、`permissions`，都管插件自己的界面怎么显示，不能往 App 别处放字。`pip` 是插件界面自己的小窗，要用户打开插件才有。
- **输入框附近的横幅**：App 里有贴在输入框上的横幅（`banner_type: "composer"`），只给 App 自己的上传额度提示用，没有给插件的接口。
- **OpenAI MCP 扩展的其它能力**：composer @mention、structured settings、`ui/update-model-context` 都不显示常驻文字。
- **hooks**：`systemMessage` 显示成一条提示，跟着事件出现一次，不常驻。
- **`notify`、automations**：前者只能在回合结束时跑命令，后者是定时跑模型，都不在界面上放字。

所以用这两个代替：会话开始时 hook 的 `systemMessage` 显示一行横条；打开清单后面板顶上一行就是横条。

## 已知限制

- 自动抽取依赖 Codex 内部的 SQLite 表结构（`threads`、`thread_items`、`thread_turns`），Codex 升级后可能要跟着改。
- 自动抽取用 `codex exec` 调模型，每次有约 2 万 token 是 Codex 自带的系统提示，比直接调模型贵。
- 「每轮回复结束后整理」靠 `Stop` hook，要用户信任 hooks；不信任时只有每 5 分钟一次的整理和手动「现在整理一遍」，而且这两个要有 MCP server 在跑（开着 Codex App）。
- 侧面板是用户开合的标签页，不会自己弹出；横条只在面板里和会话开始时出现（见上一节）。
- 回复只能直发给 Codex 会话；`ownerSession` 是别的宿主的会话（Claude Code 的 `local_…`、DeepSeek Harness 的 `session-…`）时只写事件，等维护方同步。
- 带 hooks 的插件要用户手动信任 hooks；插件更新后要重新信任。
- 关掉 Codex 就没有系统通知。
- 只做了 macOS。

## 文件

```
codex/
  src/main.js                       MCP server 入口（codex queue、entrypoints、自动抽取的数据和模型）
  src/hook.js                       hook 入口（session-start / prompt-submit / stop）
  src/codex-data.js                 读 Codex 对话库、调 codex exec、选最便宜的模型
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
