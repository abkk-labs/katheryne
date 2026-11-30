# Katheryne · 共用 MCP server

Claude 桌面版（`../claude-desktop/`）和 Codex 版（`../codex/`）用同一个 MCP server。两个宿主都支持 MCP 和 MCP Apps（在对话里显示交互式界面），所以规则和界面只写一份，各版本只保留自己的入口、打包和宿主专有的部分。

## 文件

```
mcp/
  src/core.js      纯规则：解析、等待天数、横条、新事项、事件计划、分组合并、手动清单
  src/io.js        文件：记账只读、事件只追加、本地状态、me.json 读写、自动发现记账文件
  src/host.js      宿主层：多份记账文件 + me.json、动作、回复、系统通知去重
  src/summary.js   给模型看的文字版清单
  src/server.js    MCP 工具和界面资源 ui://katheryne/panel.html
  ui/panel.html    界面的样式和骨架
  ui/app.js        界面脚本（@modelcontextprotocol/ext-apps 的 App）
  build.mjs        构建：界面脚本内联进 HTML，各版本入口打成单文件
  test/            fixtures 验收 + 端到端测试
```

`src/core.js` 是从 `../deepseek/src/core.js` 原样复制的，`src/io.js` 只改了状态文件的位置、加了自动发现。spec 改了以后，这两份要和 deepseek 版一起改。

## 构建和测试

```bash
cd mcp
npm install
npm run build   # 生成 ../claude-desktop/server/index.js、../codex/plugin/server/index.js、../codex/plugin/hooks/katheryne-hook.js
npm test
```

构建产物提交进仓库：用户直接从 GitHub 装 Codex 插件、或者打 `.mcpb` 包时，不用自己构建。改了 `mcp/src`、`mcp/ui` 或各版本的 `src/` 之后，记得重新 `npm run build` 再提交。

测试内容：

- `test/acceptance.test.js`：按 `spec/fixtures/expected.json` 的三步走（首次读 → 采纳建议 → 再读 ledger-2），通过宿主层逐项比对，并校验记账文件字节不变。
- `test/server.test.js`：用 MCP 客户端连两份构建产物，`HOME` 指到临时目录：工具列表、界面资源、采纳建议写事件、重复标记报错、手动添加和完成、回复发不出去时带回原文、自动发现时跳过不是记账文件的 JSON；Codex 的 hook 输出和「同一条新事项只提醒一次」；多个进程共用通知记录；`me.json` 读不懂时不覆盖。

## 工具

| 工具 | 谁用 | 作用 |
|---|---|---|
| `katheryne_show` | 模型 | 打开清单（带界面）；文字结果是给模型看的清单 |
| `katheryne_act` | 模型、界面 | `done` / `dismiss` / `adopt` / `undo` / `ack` / `ackAll` |
| `katheryne_add` | 模型、界面 | 手动加一条到 `~/.katheryne/me.json` |
| `katheryne_reply` | 模型、界面 | 回复维护方；宿主发不出去时返回原文 |
| `katheryne_state` | 只给界面 | 重读记账文件 |
| `katheryne_copy` | 只给界面 | 界面里浏览器剪贴板被拦时，用本机 `pbcopy` 复制 |

## 和 spec 的对应

- **记账文件**：配置了就读配置的；没配置就读 `~/.katheryne/` 下所有顶层带 `items` 数组的 `*.json`（跳过 `me.json`、隐藏文件和别的 JSON）。`me.json` 总是读。
- **本地状态**：按宿主分开存在 `~/.katheryne/.state/<宿主>/`，不写进记账文件。Codex 每个对话可能起一个 server 进程，所以状态每次都从磁盘重读。
- **新事项**：界面标「新」、横条下写标题和「知道了」；server 每 15 秒重读，有新事项时发一次 macOS 系统通知（同一条在多个进程之间只发一次）。
- **常驻提示**：两个宿主都没有输入框旁的扩展位置。界面顶上一行就是横条；各版本另外的替代办法写在各自 README 里。
