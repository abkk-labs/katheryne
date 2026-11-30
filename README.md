# Katheryne

官网：https://katheryne.pages.dev

把需要你本人处理的事（要问 / 回复、要你定、到时点头）整理成一张清单，常驻在 AI 对话旁边。

| 文件夹 | 内容 | 状态 |
|---|---|---|
| `spec/` | 共用规则：记账文件、事件文件、显示和提醒规则，加验收样例 | 正本 |
| `claude-code/` | Claude Code 插件 | 在用（1.3.x） |
| `codex/` | Codex 版 | 待做，由 Codex 里的 AI 实现 |
| `deepseek/` | DeepSeek Harness 版 | 可用（预览，适配 dsh 0.2.2-rc.5），由 dsh 里的 AI 实现 |
| `site/` | 引导页（介绍、三个版本入口、安装教程） | 发布在 claude.ai/artifact/Wi6PYfNjXp7UTX4Z8t2wb1 |

规矩：
- 规则只在 `spec/` 改；各版本只改自己的文件夹。
- 每个版本用 `spec/fixtures/` 验收。
- 根目录的 `.claude-plugin/marketplace.json` 是给 Claude Code 本机安装用的，指向 `claude-code/`。

许可证：MIT，见 [LICENSE](LICENSE)。
