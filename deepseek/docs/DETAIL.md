# Katheryne

把需要你本人处理的事整理成一张清单，常驻在 dsh 网页界面里。

## 出现在哪里

- **右侧栏**：一个 `Katheryne` tab。分三组：要问 / 回复、要你定、到时点头；再加一组最近已办完。每条默认展开，点标题收起或展开。
- **输入框上方**：一行常驻横条，写 `要你定 N · 要问 N · 到时 N` 和最久等了几天；点「打开」把右侧栏面板调出来。
- **新事项**：页面内 Toast 提醒一次，面板里标「新」，横条上写标题和「知道了」。dsh 没有系统通知，所以关掉页面就没有通知历史。

## 记账文件

Katheryne 只读一份 JSON 记账文件。插件配置里的 `ledgerPath` 填它的绝对路径（支持 `~/`）。不填时面板只显示一句引导，横条不显示。

```yaml
- id: katheryne
  name: '@local/katheryne-dsh'
  config:
    ledgerPath: ~/path/to/ledger.json
```

规则正本在仓库的 `spec/README.md`：三类事项、`since` / `createdAt` 算等待天数、`done` / `doneNote`、`doc` 和 `links` 等字段都在那里。

## 动作

- 完成 / 忽略：在记账文件旁边追加一行 `<文件名>-events.jsonl`，不动记账文件。
- 撤销：追加 `undo`，把本界面刚做的标记撤掉。
- 采纳建议：追加 `done`，`note` 是 `按建议：<建议>`；如果记账文件写了 `ownerSession`，再把消息发给那个 dsh 会话。
- 回复：把 `关于 <id>（<title>）：<你写的话>` 发给 `ownerSession`。发不出去（或没有 `ownerSession`）就复制到剪贴板，提示你去维护方那里粘贴。
- 复制转发：把 `forward` 原文复制到剪贴板。

## 只读和只追加

- 记账文件只 `readFile` / `stat`，从不写。
- 事件文件只 `append`，不改不删已有行；写失败时提示重试，界面上不隐藏这一条。
- Katheryne 自己的本地状态（见过哪些 id、第一次读到的时间、本地标记、「新」的过期时间）另存在 `$DSH_HOME/katheryne/`，不写进记账文件。

## 已知限制

- 没有系统级通知；只有页面内 Toast。
- 右侧栏是用户可开合的，不会强制每个会话自动展开；dsh 会保存每个会话的布局。
- 回复只对 dsh 会话 id 有效。Claude Code 那边的 `local_…` 地址发不过去，会自动退化为复制。
- 界面文字目前是中文。
- 适配 dsh `0.2.2-rc.5`（Cordis `4.1.0`）。dsh 还在预览期，升级后 slot 名或服务名可能变。
