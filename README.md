# Katheryne

官网：https://katheryne.pages.dev

把需要你本人处理的事（要问 / 回复、要你定、到时点头）整理成一张清单，常驻在 AI 对话旁边。

| 文件夹 | 内容 | 状态 |
|---|---|---|
| `spec/` | 共用规则：记账文件、事件文件、显示和提醒规则，加验收样例 | 正本 |
| `claude-code/` | Claude Code 插件 | 在用（1.3.x） |
| `codex/` | Codex 桌面 App 插件：对话侧面板 / 左侧栏的清单、hooks、skill | 预览（0.1.0） |
| `mcp/` | Codex 版的 MCP server 和界面源码 | 构建到 `codex/plugin/` |
| `deepseek/` | DeepSeek Harness 版 | 可用（预览，适配 dsh 0.2.2-rc.5），由 dsh 里的 AI 实现 |
| `site/` | 引导页（介绍、版本入口、安装教程） | 发布在 https://katheryne.pages.dev（Cloudflare Pages，更新见 wrangler.jsonc） |

规矩：
- 规则只在 `spec/` 改；各版本只改自己的文件夹。`codex/` 的源码在 `mcp/`，改了要重新构建、过测试。
- 每个版本用 `spec/fixtures/` 验收。
- 根目录的 `.claude-plugin/marketplace.json` 是给 Claude Code 本机安装用的，指向 `claude-code/`；`.agents/plugins/marketplace.json` 是给 Codex 用的，指向 `codex/plugin/`。

许可证：MIT，见 [LICENSE](LICENSE)。
