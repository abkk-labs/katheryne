# Katheryne · Claude 桌面版

把需要你本人处理的事（要问 / 回复、要你定、到时点头）整理成一张清单，在 Claude 桌面 App 的对话里打开、点完成。形式是一个桌面扩展（`.mcpb`），server 用的是 `../mcp/` 里的共用代码。

- 规则正本：`../spec/README.md`。这个文件夹只放入口和打包，不改规则。
- 适配：Claude 桌面 App（macOS），本机实测版本 7.37095.0。扩展用 Claude 自带的 Node 运行，不用另装。
- 状态：预览（0.1.0）。工具、界面资源、动作都有自动测试；界面在一个按 MCP Apps 协议搭的测试宿主里点过一遍。**还没在 Claude App 里实际打开过界面**，装好后需要你看一眼。

## 装法

1. 拿到 `katheryne.mcpb`：从 GitHub Release 下载；或者自己打包：

   ```bash
   cd mcp && npm install && npm run build && cd ..
   npx @anthropic-ai/mcpb pack claude-desktop claude-desktop/katheryne.mcpb
   ```

2. 双击 `katheryne.mcpb`，或者拖进 Claude 窗口，或者在 **Settings → Extensions → Advanced settings → Install Extension…** 里选它，按提示安装。
3. 在扩展设置里可以改三项（都可以不改）：
   - **记账文件**：要读的记账文件，可以多选。不选就自动读 `~/.katheryne/` 下所有记账文件。`~/.katheryne/me.json` 总会读。
   - **新事项发系统通知**：默认开。
   - **清单放到侧栏**：默认开。

## 用起来

- 在对话里说「看看 Katheryne」「有什么要我处理的」，Claude 会调 `katheryne_show`，对话里出现可点的清单。开着「清单放到侧栏」时，Claude 会尝试把它放到右侧栏；清单顶上也有「放到侧边」按钮。
- 清单按记账文件分组，每组分要问 / 回复、要你定、到时点头，下面是最近已办完。每条能做的事和 spec 一样：复制转发、完成、忽略、采纳建议、回复、撤销。顶上一行是横条（`Katheryne  要你定 N · 要问 N · 到时 N  最久等 N 天`），右边有「刷新」「＋ 加一条」。
- 别人的记账文件只会在旁边的 `<文件名>-events.jsonl` 追加一行；你自己手动加的写进 `~/.katheryne/me.json`，组名「我加的」，Claude Code、DeepSeek Harness、Codex 版都看得到。
- 也可以直接跟 Claude 说「D-1 按建议办」「记一下：月底前确认续费」，它会调对应的工具。Claude 只在你明确说了以后才替你点完成。
- **回复**：Claude 桌面不能给别的会话发消息，「回复」和「采纳建议」会把消息复制到剪贴板，提示你去维护方那里粘贴。
- **新事项**：Claude 开着时，server 每 15 秒重读一次，有新事项就发一条 macOS 系统通知；清单里这条标「新」，点开、收起或点「知道了」就算看过。

## 宿主能力

核对方法：读本机安装的 Claude App（7.37095.0）的 `app.asar` 和官方文档。

| 需要的能力 | Claude 桌面 | 做法 |
|---|---|---|
| 对话旁常驻面板 | 没有常驻面板。MCP Apps 的界面可以请求放到右侧栏（`preferredDisplayMode: "fullscreen"`），但会被别的文件、artifact 或另一个扩展的界面换掉，用户也能关掉 | 资源上设 `preferredDisplayMode`，界面上加「放到侧边」按钮（`ui/request-display-mode`）。出处：[display modes](https://claude.com/docs/connectors/building/mcp-apps/display-modes) |
| 对话里的交互界面 | 支持 MCP Apps：`_meta.ui.resourceUri` 指向 `ui://` 资源，MIME 是 `text/html;profile=mcp-app`。`app.asar` 里能找到 `io.modelcontextprotocol/ui`、`ui/initialize`、`ui/message`、`ui/request-display-mode` 等实现 | 共用界面 `ui://katheryne/panel.html`。出处：[MCP Apps](https://claude.com/docs/connectors/building/mcp-apps/getting-started) |
| 输入框附近常驻一行 | 没有 | 界面顶上一行就是横条；server 的 `instructions` 带上启动时的横条，Claude 能在对话里提到 |
| 系统通知 | MCP Apps 和扩展都没有通知接口 | server 进程自己调 `osascript` 发 macOS 通知；只在 Claude 开着时有效 |
| 定时检查文件 | 扩展没有定时任务接口 | server 进程里每 15 秒重读一次；界面开着时也每 15 秒刷新 |
| 给别的会话发消息 | 没有。`ui/message` 只能发到当前对话 | 复制到剪贴板，提示去维护方那里粘贴 |
| 复制到剪贴板 | 界面在沙箱 iframe 里，`navigator.clipboard` 可能被拦 | 资源上声明 `permissions.clipboardWrite`；被拦时由 server 用 `pbcopy` 复制 |
| 读写本机文件 | 扩展的 server 是本机进程，按当前用户权限读写 | 只碰记账文件（只读）、它旁边的 events 文件（只追加）、`me.json` 和 `~/.katheryne/.state/claude-desktop/` |
| 打包、配置 | `.mcpb`：`manifest.json`（`manifest_version` 0.3，`server.type` node）+ 打包好的 server；`user_config` 让用户选文件、开关选项 | 出处：[MANIFEST.md](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md) |

## 已知限制

- 界面在 Claude App 里的实际效果还没看过；侧栏需要账号开了侧栏功能，没有时清单显示在对话里。
- 关掉 Claude 就没有系统通知。
- 只做了 macOS（系统通知和复制用的是 macOS 自带命令）。

## 文件

```
claude-desktop/
  manifest.json      扩展清单
  icon.png           图标
  src/main.js        入口（读 user_config，调 ../mcp 的共用 server）
  server/index.js    构建产物，打进 .mcpb
  .mcpbignore        打包时排除 src/ 和 README
```
