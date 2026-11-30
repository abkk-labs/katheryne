# Katheryne · DeepSeek Harness 版（待做）

给在 DeepSeek Harness（dsh）里做这个版本的 AI：

1. 先读 `../spec/README.md`，那是唯一的规则正本。参考实现是 `../claude-code/`（Claude Code 插件，TypeScript）。
2. 先查清 dsh 现在能扩展什么。已知（第三方资料，未核实）：插件基于 Cordis，网页界面能加右侧栏面板、输入框旁按钮、对话标题栏元素、设置页；支持 MCP；还在开发者预览，可能有不兼容改动。没查到能弹提示、能在输入框上方放常驻一行。把核实后的能力写在本文件「宿主能力」一节，附出处。
3. 按 dsh 能做到的样子实现。做不到的，在本文件写明用什么代替（比如没有弹提示就只在面板标「新」）。
4. 用 `../spec/fixtures/` 验收：结果和 `expected.json` 一致。
5. 只改 `deepseek/` 这个文件夹。觉得 spec 要改，提出来，不要自己改 spec 或别的文件夹。
6. 版本号自己管；写明适配的 dsh 版本。

## 宿主能力

（待填）
