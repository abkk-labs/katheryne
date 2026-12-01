# Katheryne · Codex 版的 MCP server

Codex 版（`../codex/`）的 MCP server 和界面（MCP Apps，在对话里显示交互式界面）。Codex 专有的入口和数据读取在 `../codex/src/`，构建产物在 `../codex/plugin/`。

## 文件

```
mcp/
  src/core.js      纯规则：解析、等待天数、横条、新事项、事件计划、分组合并、手动清单
  src/io.js        文件：记账只读、事件只追加、本地状态、me.json 读写、自动发现记账文件
  src/host.js      宿主层：多份记账文件 + me.json + 抽取那份、动作、回复写事件、起草转发、系统通知去重
  src/extract.js   自动抽取：提示词、合并结果、插件自己维护的那份文件、按项目开关和对话游标
  src/lock.js      跨进程文件锁
  src/summary.js   给模型看的文字版清单
  src/server.js    MCP 工具和界面资源 ui://katheryne/panel.html
  ui/panel.html    界面的样式和骨架
  ui/app.js        界面脚本（@modelcontextprotocol/ext-apps 的 App）
  build.mjs        构建：界面脚本内联进 HTML，Codex 入口打成单文件
  test/            fixtures 验收 + 端到端测试
```

`src/core.js` 是从 `../deepseek/src/core.js` 原样复制的，0.2.0 没有改它：回复事件、抽取、插件自己维护的那份都写在 `host.js` 和 `extract.js` 里。`src/io.js` 只改了状态文件的位置、加了自动发现。spec 改了以后，`core.js` 要和 deepseek 版一起改。

## 构建和测试

```bash
cd mcp
npm install
npm run build   # 生成 ../codex/plugin/server/index.js、../codex/plugin/hooks/katheryne-hook.js
npm test
```

构建产物提交进仓库：用户直接从 GitHub 装 Codex 插件时不用自己构建。改了 `mcp/src`、`mcp/ui` 或 `../codex/src/` 之后，记得重新 `npm run build` 再提交。测试要 Node 22.5 以上（用到 `node:sqlite`）。

测试内容：

- `test/acceptance.test.js`：按 `spec/fixtures/expected.json` 的三步走（首次读 → 采纳建议 → 再读 ledger-2），通过宿主层逐项比对，并校验记账文件字节不变。
- `test/server.test.js`：用 MCP 客户端连构建产物，`HOME` 指到临时目录：工具列表、界面资源、采纳建议写事件、重复标记报错、手动添加和完成、回复写 `reply` 事件且不改状态、自动发现时跳过不是记账文件的 JSON；Codex 的 hook 输出和「同一条新事项只提醒一次」；多个进程共用通知记录；`me.json` 读不懂时不覆盖。
- `test/extract.test.js`：
  - 回复：先写事件；有 Codex 会话再直发（「已发给…」）；直发失败只写事件（「已记下…」）；事件写不进去才带回原文让界面复制；原话最多 2000 字、不加前缀；`me.json` 那组没有回复。
  - 读 Codex 对话库（用 `node:sqlite` 造的假库）：跳过 `codex exec` 跑出来的对话和子代理、系统注入和过程消息；判断这一轮是否已经写进历史。
  - `codex exec` 的参数（用假的 codex 可执行文件）：`--ephemeral`、`--ignore-user-config`、`--disable hooks`、`-s read-only`、模型、推理强度、输出 schema、prompt 走 stdin。
  - 最便宜的模型怎么选。
  - 抽取：默认关闭不调模型；按对话游标只送新消息；打开前就不活跃的旧对话不回头整理；新条目第一批也提醒；抽取那份没有回复、能起草转发；动作直接改文件不写事件；别的宿主写来的事件应用回文件、只应用一次；`resolved` 办完；模型输出不是 JSON 时记下错误；文件读不懂时不覆盖。
  - Codex 的 `Stop` hook 端到端（构建产物 + 假库 + 假 codex）：项目没打开不调模型，打开后整理当前对话，下一次发消息时提醒新事项。

## 工具

| 工具 | 谁用 | 作用 |
|---|---|---|
| `katheryne_show` | 模型 | 打开清单（带界面）；文字结果是给模型看的清单 |
| `katheryne_act` | 模型、界面 | `done` / `dismiss` / `adopt` / `undo` / `ack` / `ackAll` |
| `katheryne_add` | 模型、界面 | 手动加一条到 `~/.katheryne/me.json` |
| `katheryne_reply` | 模型、界面 | 回复维护方：先写 `reply` 事件，能直发再直发 |
| `katheryne_draft` | 模型、界面 | 给抽取那份里没有转发原文的「要问」起草转发 |
| `katheryne_extract` | 模型、界面 | 自动抽取：列项目、按项目打开或关闭、换模型、立刻整理 |
| `katheryne_state` | 只给界面 | 重读记账文件 |
| `katheryne_copy` | 只给界面 | 界面里浏览器剪贴板被拦时，用本机 `pbcopy` 复制 |

## 和 spec 的对应

- **记账文件**：配置了就读配置的；没配置就读 `~/.katheryne/` 下所有顶层带 `items` 数组的 `*.json`（跳过 `me.json`、隐藏文件和别的 JSON）。`me.json` 总是读，抽取那份写出来以后也总是读。
- **本地状态**：按宿主分开存在 `~/.katheryne/.state/<宿主>/`，不写进记账文件。Codex 每个对话可能起一个 server 进程，所以状态每次都从磁盘重读；抽取文件、抽取设置、整理任务各有一把跨进程的锁。
- **新事项**：界面标「新」、横条下写标题和「知道了」；server 每 15 秒重读，有新事项时发一次 macOS 系统通知（同一条在多个进程之间只发一次）。
- **常驻提示**：Codex 没有给插件的常驻位置，查过哪些地方见 `../codex/README.md`。界面顶上一行就是横条。
- **自动抽取**：见 `../codex/README.md` 的「自动抽取」。
