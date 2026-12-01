# Katheryne · DeepSeek Harness 版

把需要你本人处理的事（要问 / 回复、要你定、到时点头）整理成一张清单，常驻在 dsh 网页界面里。

- 规则正本：`../spec/README.md`。这个文件夹只实现，不改规则。
- 适配版本：**DeepSeek Harness `0.2.2-rc.5`**（Desktop profile `desktop`，Cordis `4.1.0`）。
- 状态：已实现。规则层、文件层、Host 集成、Client 注册冒烟测试共 55 项通过；网页里的最终观感需要你装好后看一眼（测试不碰真实数据）。

## 装法

1. 确认 dsh 是 **0.2.2-rc.5** 或同一代的版本（`Desktop` → 设置里能看到版本）。
2. 在 dsh 的 **Plugins → Add plugin** 里选这个目录：

   ```
   ~/Documents/Katheryne/deepseek
   ```

   装好后 Plugins 列表里会多一行 **Katheryne**。如果宿主暴露了 `plugin_manager` 工具，也可以 `install_bundle` 指向同一个目录。

3. 填记账文件路径。如果 Plugins 页没有给这个本地 bundle 显示配置项，最稳的是在 profile 的 patch 里给 `katheryne` 这一行加 `config`：

   ```
   ~/.dsh/profiles/desktop/cordis.patch.yml
   ```

   ```yaml
   - id: katheryne
     name: '@local/katheryne-dsh'
     config:
       ledgerPath:
         - ~/.katheryne/mond.json
         - ~/.katheryne/别的清单.json
   ```

   只读一份就写成单个字符串也行：

   ```yaml
       ledgerPath: ~/.katheryne/mond.json
   ```

   自动抽取默认用 dsh 里最便宜的一档；要指定模型就加 `extractProvider` / `extractModel`（不填就自动选 flash / mini / lite）：

   ```yaml
   - id: katheryne
     name: '@local/katheryne-dsh'
     config:
       ledgerPath: ~/.katheryne/mond.json
       extractProvider: deepseek-account
       extractModel: deepseek-flash
   ```

   改完 dsh 会重载这个插件；没重载就重启 dsh。

**不填 `ledgerPath` 会怎样**：没配 `ledgerPath` 且 `~/.katheryne/me.json` 里也没有条目时，面板只显示一句「先在插件配置里填记账文件路径」，输入框上方横条不显示。只要手动条目或配置的记账文件里有东西，横条就照常显示。不会去猜路径。

**手动那份不用配置**：`~/.katheryne/me.json` 总是会读；不存在就当空清单，不报错。文件在但读不懂（比如另一个工具正写到一半）时，这次不改它，面板会提示稍后再试；**绝不当空清单覆盖**。

## 用起来

- **右侧栏**：点对话右上角的右侧栏按钮 → 引导页里的 **Katheryne**；或者点输入框上方横条的「打开」。面板已经开着时「打开」会把它切到前面。
- **按文件分组**：每份记账文件一组，组名用文件里的 `owner`，没写就用文件名；编号只在一份文件里唯一，所以两个组都有 `Q-1` 是正常的。
- **手动添加**：面板右上角「＋ 加一条」→ 选类型（要问 / 要你定 / 到时）+ 写一句话。加进 `~/.katheryne/me.json`，组名「我加的」；这一份由界面直接改，不写事件文件，手动加的也不弹「新」、没有「回复」。
- **三类清单**：每组里分一、要问 / 回复；二、要你定；三、到时点头。下面还有「最近已办完」。
- **每条能做什么**：
  - 要问：复制转发、完成、忽略、回复。
  - 要你定：有建议时可以「采纳建议」（等于按建议办完），也可以完成、忽略。
  - 到时点头：完成、忽略。
  - 本地标记过的：撤销。
- **事件**：别人的记账文件，完成 / 忽略 / 采纳建议 / 撤销都只往它旁边的 `<文件名>-events.jsonl` 追加一行，记账文件本身一个字节都不改。写失败会提示重试，界面上不隐藏这一条。`me.json` 例外：界面直接改 `status` / `doneAt` / `doneNote`，不写事件。
- **回复**：每条记账文件里的事项都能回，不看有没有 `ownerSession`。回车后先在 `<记账文件>-events.jsonl` 追加一行 `reply`（`note` 是你的原话），写进去就算送到；写了 `ownerSession` 再直发一份，提示「已发给<owner>」，只写了事件提示「已记下，<owner>下次同步时会看到」。事件写失败才复制原文、输入框不清空。回复不改这一条的状态。手动加的和自动抽取的没有「回复」。
- **自动抽取**：面板底部按项目列本机 dsh 的对话，默认关闭。点「开启」会先提示「会用模型读这个项目的对话，花少量额度」，确认后才开；默认用 dsh 里最便宜的一档（优先 flash / mini / lite），也可以在插件配置里用 `extractProvider` / `extractModel` 指定。当前对话每次回复后整理，同一项目别的对话约 5 分钟一次；只送最近约 16000 字。抽出来的事写进 `~/.katheryne/extract-dsh.json`，owner「DeepSeek Harness 自动抽取」，插件自己直接改这份文件、不写事件；`ask` 没有 `forward` 时给「起草转发」。
- **新事项**：页面内 Toast 提醒一次，面板标「新」，横条写标题和「知道了」。第一次装上时已有的条目不提醒；手动加的不算新。**不发系统通知**：当前 dsh 0.2.2-rc.5 没有面向插件的系统通知接口；用 macOS `osascript` 虽然能弹，但图标是「脚本编辑器」、同一条也容易重复，所以这版不用，只保留页面内提示。

## 验收

在仓库里跑：

```bash
cd deepseek
npm test
```

等价于：

```bash
node --test "test/*.test.js"
```

测试内容：

- `test/acceptance.test.js`：严格按 `spec/fixtures/expected.json` 的三步走（首次读 → 采纳建议 → 再读 ledger-2），逐字段比对；同时校验记账文件字节不变。
- `test/core.test.js`：等待天数、`since` / `createdAt`、24 小时「新」过期、撤销、坏 JSON 30 秒、全 0 横条、多条提醒、链接过滤、本地标记自动拿掉。
- `test/io.test.js`：事件只追加、旧文件没换行时补换行、写失败抛错、状态文件读写、记账文件只读、`me.json` 不存在与读不懂分开、写入走临时文件 + rename 且失败不留临时文件。
- `test/extract.test.js`：会话消息截取、16000 字优先最新、模型 JSON 解析、字段限长、同项目去重、`resolved`、起草提示词和清洗。
- `test/host.test.js`：临时目录里的完整 Host 流程：两份记账文件分组、同编号事件各写各的、me.json 不存在/添加/完成/撤销/采纳建议/7 天清理、坏 me.json 时添加和标记都失败且原文件一个字节不变、回复先写 reply 事件（有/无 ownerSession、直发失败、事件写失败）、自动抽取文件直接改且读不懂不覆盖、按项目开关和用最便宜模型、起草转发、坏 JSON、事件写失败。
- `test/client.test.js`：Client 模块能注册右侧栏 tab、面板内容和输入框横条。

测试只用 `spec/fixtures/` 和临时目录，不读写 `~/.claude/kk-todo/`。

装好之后的**手工验收**（测试代替不了的部分）：

1. 打开一个对话，右侧栏引导页里能看到 Katheryne；点开有按文件分的组，组名是 `owner` 或文件名。
2. 输入框上方有一行 `Katheryne  要你定 …`；没有要处理的事时这一行不出现（有手动条目时照常出现）。
3. 点一条「采纳建议」，面板里这一条进「最近已办完」并标「等记账对话同步」；事件写在**这条所在文件**旁边的 `<文件名>-events.jsonl`，那个记账文件的修改时间没变。
4. 改记账文件加一条新的 open 条目，等 15 秒左右，页面弹一次 Toast、面板标「新」、横条出现标题和「知道了」。
5. 点「知道了」，「新」消失；刷新页面后不会再弹同一条。
6. 回复一条：点「回复」写一句，回车后 `<记账文件>-events.jsonl` 末尾多一行 `{"id","action":"reply","at","note"}`；记账文件本身不变，这条还挂在清单里。没有 `ownerSession` 时提示「已记下，…下次同步时会看到」。
7. 点「＋ 加一条」，选「要问」写一句 → `~/.katheryne/me.json` 出现，面板多一个「我加的」组；点完成 → 文件里这条 `status` 变 `done`，旁边没有 `me-events.jsonl`；点撤销 → 回到 `open`。
8. 删掉 `~/.katheryne/me.json` 再刷新 → 「我加的」组消失，不报错。
9. 把 `~/.katheryne/me.json` 改坏（比如删掉结尾的 `}`）再点「＋ 加一条」→ 提示「现在读不懂…稍后再试」，文件一个字节没变；改回合法 JSON 后就恢复。
10. 打开面板底部「自动抽取」的项目：先出现「会用模型读对话，花少量额度」的确认；确认后点「现在整理」，`~/.katheryne/extract-dsh.json` 出现，面板多一组「DeepSeek Harness 自动抽取」，新条目标「新」；`ask` 没有转发文字时有「起草转发」。

## 已知限制

- **没有系统通知**：当前 dsh 没有面向插件的通知接口，这版只发页面内 Toast；关掉页面就没有通知历史。没有用 `osascript`，因为通知图标只能是「脚本编辑器」，也不能保证同一条只弹一次。
- **右侧栏不会强制每个会话自动展开**：它是用户可开合的 tab；dsh 会保存每个会话的布局，开着就一直在。横条上的「打开」是一键入口。
- **直接发送只对 dsh 会话 id 有效**：`ownerSession` 是 dsh 会话时消息会直发；不是（比如 Claude Code 的 `local_…`）或没写时，只写 `reply` 事件，维护方下次读事件。
- **界面文字目前是中文**：插件管理器里的标题/描述有中英两份，面板和横条是中文。
- **配置要改 profile patch**：本地 bundle 没有自动配置表单；`ledgerPath` 写在 `~/.dsh/profiles/desktop/cordis.patch.yml`。
- **`me.json` 是整份读改写**：两个宿主同一瞬间都在改，可能丢一次改动；spec 说可以接受。文件读不懂时直接拒绝写，不会把已有条目清空；写入用临时文件 + `rename`，不会留下写了一半的文件。
- **dsh 还在预览期**：适配 `0.2.2-rc.5`；升级 dsh 后 slot 名、服务名、包路径都可能变，需要重新核对。

## 文件结构

```
deepseek/
  package.json          bundle 清单 + dsh.client
  cordis.patch.yml      插入 katheryne 行（config.ledgerPath 默认空）
  index.js              Host 半：多份记账文件 + me.json + extract-dsh.json、15 秒轮询、/api/katheryne、事件追加、回复、自动抽取
  client.js             Client 半：按文件分组的面板、输入框横条、Toast、手动添加、动作
  src/core.js           纯规则：解析、等待天数、横条、新事项、事件计划、分组合并、手动清单
  src/io.js             文件：记账只读、事件只追加、本地状态、me.json / extract-dsh.json 读写
  src/extract.js        自动抽取纯规则：截取会话、提示词、模型 JSON 合并、起草转发
  locale/               插件管理器标题/描述（中/英）
  icon.svg              插件图标
  docs/DETAIL.md        插件详情页
  test/                 fixtures 验收 + 边界测试（extract 纯规则、回复事件、自动抽取 Host）
```

## 宿主能力

核对方法：读**本机已安装的** `0.2.2-rc.5` 的文档和源码，不靠记忆。

下面出现的路径：

- `$DSH_INSTALL_DIR/docs/...`：安装包里的官方文档，本机是
  `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/docs/...`。
- `packages/...`：上游仓库 `deepseek-ai/deepseek-harness` 的源码目录；本机对应
  `$DSH_INSTALL_DIR/node_modules/@deepseek-ai/<包名>/`，包名与目录的对应关系写在各自 `package.json` 的 `repository.directory`。

### 1. 能不能在网页界面加常驻面板（右侧栏等）

**能。** 右侧栏（right sidebar）就是每个会话一个的停靠面，可以注册自己的 tab 类型和内容：

- 注册 tab 类型：`ctx.sidebarRightTabs.register({ id, kind, title, guide?, ... })`；
- 注册 tab 内容：`ctx.slots.register({ name: 'sidebar.right.pane.tab', key: <tab 类型 id> }, Body)`；
- 打开/前置：`ctx.sidebarRight.openTab('<kind>')`，已经开着时聚焦，侧栏收起时会展开。

出处：

- `$DSH_INSTALL_DIR/docs/subsystems/sidebar-right.md`，Position and ownership、Extension seats、`ctx.sidebarRight` 三节。
- `packages/client/ui-sidebar-right/src/client/contract/slots.ts` 第 5、59 行（`sidebar.right.pane.tab` 是 tab 内容的注册口）。
- `packages/client/ui-sidebar-right/src/client/index.ts` 第 246 行（声明 `sidebar.right.pane.tab` 为 keyed/session），第 290 行（官方 guide tab 自己也是这么注册的）。
- `packages/bundle/web-app/cordis.patch.yml` 里默认挂载了 `ui-sidebar-right`。

**限制**：右侧栏是用户可开合的，不能强制“永远显示”。每个会话的布局 dsh 会保存在 localStorage，用户开着就一直开着；关掉后从输入框上方横条或右侧栏的引导页再打开。

另外还有两个常驻位置，但不是“对话旁边”，本版不采用：

- `shell.bottom`：整个窗口底部的一条常驻区（`packages/client/ui-layout/src/client/index.ts`）。
- `shell.overlay`：整个窗口最上层的浮动层（见第 3 条）。

### 2. 能不能在输入框附近常驻一行提示

**能。** `conversation.input.dock` 就是“输入框卡片上方的全宽条目”，`list`、会话作用域，一条会话一直在就一直在：

- `packages/client/ui-conversation/src/client/contract/slots.ts` 第 305 行：`'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: InputZone }`，注释写的是 *Full-width entries above the composer card*。
- `docs/subsystems/slots.md` 的 Conversation hierarchy 里也能看到 `conversation.input.dock`。
- 同一份 contract 里还有一个 `conversation.composer.dock`，是“输入框卡片下方”的条目；本版不用。

**限制**：它只在有会话时渲染（session scope），没有会话时本来也没有输入框，不显示是对的。

### 3. 能不能弹提示 / 通知

**页面内提示能；系统级通知没有。**

- `shell.overlay` 是窗口级浮动层，官方文档原话是“a badge, a toast stack or a status pill all belong here”，条目自己控制要不要接收鼠标事件：`packages/client/ui-layout/src/client/index.ts` 第 107 行。
- 已经有现成的共享 Toast：`ctx.contextMenus.notify(text, success, action?)`，可以带一个文字动作；对应包默认挂载在 Web 组合里：`packages/client/ui-context-menu/README.md`（Register actions 一节），`packages/bundle/web-app/cordis.patch.yml` 的 `ui-context-menu` 行。
- 输入框内也能出一条 notice：`SessionInput.notify(level, text)`，见 `packages/client/ui-conversation/src/client/contract/input.ts`（`SessionInput` 的 `notify` 方法）。它更贴近“命令结果/业务回执”，不覆盖整个界面。

**系统通知**（macOS 通知中心、浏览器 `Notification`）：在已安装版本的文档和插件 API 里没有找到对应能力，也没有找到官方插件用它。本版用**页面内 Toast** 代替：不点开也能看到，但关掉页面就没有历史记录。

### 4. 能不能定时执行（每 15 秒检查一次文件）

**能。** Host 插件用 `ctx.interval(callback, delay)`，15 秒一次，插件卸载时自动清理：

- `@deepseek-ai/cordis-plugin-timer/README.md`：`ctx.interval(callback, delay)`，Timer handles 注册在当前 fiber 上，dispose 时清掉。
- `packages/bundle/base/cordis.patch.yml` 的 `timer` 行默认挂载了 `@deepseek-ai/cordis-plugin-timer`，Desktop profile 里本来就有。

**限制**：dsh 的 `schedule` 子系统是给用户建“定时任务/提醒”的（`docs/subsystems/schedule.md`），不是插件内部定时器；本版用 timer 服务，不往用户的定时任务列表里塞东西。

### 5. 能不能读本机文件、往文件末尾追加一行

**能。**

- Host 插件（`index.js`）是 Node ESM，直接用 `node:fs/promises`：`readFile` / `stat` / `appendFile(path, line, { flag: 'a' })`。官方 cookbook 的插件示例也直接 `import { readFile } from 'node:fs/promises'`：`docs/cookbook/adding-a-tool.md`。
- dsh 也有 `ctx.fs` 服务（`docs/subsystems/filesystem.md`），但它的写原语是 `writeText` / `editText`（整份写/替换），**没有 append**。所以事件文件用 Node 的 `appendFile`，保证只追加。
- Host 插件跑在 dsh 主进程里，按当前用户权限读写；`docs/subsystems/sandbox.md` 的沙箱约束的是子进程/工具调用，不拦 Host 插件代码。因此本版代码只碰这几类：配置的记账文件（只读）、它们旁边的 `<文件名>-events.jsonl`（只 append）、`~/.katheryne/me.json`（spec 第 7 节要界面代用户改这一份），以及自己抽取的 `~/.katheryne/extract-dsh.json` 和它的事件文件（spec 第 8 节，插件自己维护）。别家的 `extract-*.json` 不读；只有你在 `ledgerPath` 里明确配了才会读。

### 6. 能不能给另一个对话 / 会话发消息

**能，但只对 dsh 自己的会话。** Host 侧有：

```ts
ctx.sessionController.prompt({
  requestId, sessionId, mode: 'queue',
  content: [{ type: 'text', text }],
}, signal)
```

它会先确认/恢复目标会话，再把一条用户消息投进目标 Agent 的 inbox（`mode: 'steer'` 可打断当前轮）。

出处：

- `packages/api/session-controller/src/index.ts` 第 179 行：`super(ctx, 'sessionController', { namespace: 'session' })`；第 467 行：`@Remote('prompt')`，注释是 *Admit one prompt after explicitly resuming its Session*。
- `packages/api/session-controller/src/types.ts` 第 324 行：`SessionPromptRequest` 的字段。

**限制**：

- 目标必须是 dsh 会话 id。Claude Code 那边的 `local_…` / `ownerSession` 发不过去，只能复制。
- 发消息会真的在对方会话里开/排一轮对话，不是静默通知。
- 没有“只提醒、不产生对话”的 API。

### 7. 能不能复制到剪贴板

**能。** Web 界面里就是浏览器的 `navigator.clipboard.writeText(text)`；dsh 自己的客户端插件已经在用：

- `packages/client/ui-open-in-app/src/client/context-menus.tsx` 第 99、133、197 行（`navigator.clipboard.writeText`）。
- `packages/client/ui-file-actions/src/client/files.ts` 第 88 行（`navigator.clipboard.write`，复制图片）。

**限制**：需要安全上下文和用户手势；本机 `http://127.0.0.1:<port>` 属于安全上下文。写失败时界面会把要复制的文字显示出来，让用户手动复制。

### 8. 插件怎么写、怎么安装、适配哪个 dsh 版本

**写法**：一个本地 bundle 包，两半：

- Host 半：`index.js` 导出 `apply(ctx, config)`；`cordis.patch.yml` 用 `insert:` 插入一行；
- Client 半：`package.json` 里声明 `dsh.client`（`platform: 'web'`、`immediately: true`、`inject`）和 `exports['./client']`；`client.js` 用 `window.__ModuleLoader__.load({ id, factory(require) { ... } })` 注册 slot。
- 还要有 `locale/*.json` 的 `meta.title` / `meta.description` / `meta.detail`、`icon.svg`、详情文档。

出处：

- `skills/dsh-doc/references/host-plugin.md`（bundle manifest、patch、显示元数据、安装）。
- `skills/dsh-doc/references/ui-plugin.md`（Web 客户端模块、slot 注册、资源清理）。
- `skills/dsh-doc/references/plugin-development.md`（完整的交付/安装流程）。
- 模板：`skills/dsh-doc/templates/decoration/`（`package.json`、`cordis.patch.yml`、`index.js`、`client.js`、`locale/`）。

**安装**：把 `deepseek/` 作为本地 bundle 安装——在 dsh 的 **Plugins → Add plugin** 里选这个目录；如果宿主暴露 `plugin_manager` 工具，也可以 `install_bundle` 指向这个目录。不要手改 profile 的 `package.json` / `cordis.patch.yml`，安装器会写。

**适配版本**：`0.2.2-rc.5`（`$DSH_INSTALL_DIR/package.json` 的 `version`），Cordis `4.1.0`。dsh 还在预览期，slot 名、服务名、包路径都可能变；升级 dsh 后要重新按对应版本的文档核对一遍。

## 实现方案（已确认）

### 对应 spec 第 0 节：多份记账文件

- `ledgerPath` 认一个字符串，也认字符串数组；每份文件单独读、单独算分组。按配置顺序显示，`me.json` 那组最后。
- 组名用文件里的 `owner`；没写就用文件名（比如 `mond.json`）。同一份文件里编号唯一；两份文件都有 `Q-1` 是正常的，界面用「文件 + 编号」区分，动作也带上来源。
- 事件写在**那条所在文件**旁边：`<文件名>-events.jsonl`；不会写错到别的文件。
- `me.json` 如果也被写进 `ledgerPath`，会自动跳过，避免同一份显示两遍。

### 对应 spec 第 7 节：手动添加

- 总是读 `~/.katheryne/me.json`；不存在当空清单，不报错；没有条目时「我加的」这组不显示。
- 文件在但读不懂（读失败、坏 JSON、顶层不是对象）：这次不写，添加/完成等操作直接报错，界面提示稍后再试；绝不当空清单覆盖。
- 写文件先写同目录临时文件再 `rename`，写一半不会留下半个 `me.json`。
- 面板右上角「＋ 加一条」：选类型（要问 / 要你定 / 到时）+ 写一句话，追加到 `me.json`。
- 这一份由界面直接改：完成 / 忽略 / 采纳建议 → `status: "done"` + `doneAt` + `doneNote`；撤销 → 回 `open` 并去掉 `doneAt` / `doneNote`；**不写事件文件**。
- 编号按同前缀最大数字加 1：`ask` 用 `Q-`、`decide` 用 `D-`、`later` 用 `L-`。
- 每次写文件时删掉办完超过 7 天的条目。
- 手动加的不算新事项、不弹提醒；没有「回复」。

### 对应 spec 第 2、3 节：回复写事件

- 记账文件里每一条都能「回复」，不看有没有 `ownerSession`。
- 回车后先在 `<记账文件>-events.jsonl` 追加一行 `{"id","action":"reply","at","note":"<原话>"}`，`note` 最多 2000 字；写进去就算送到，不改这一条的状态。
- 有 `ownerSession` 且宿主能给那个会话发消息时，再按 `关于 <id>（<title>）：<原话>` 直发一份；提示「已发给<owner>」。
- 没有 `ownerSession` 或直发失败：只写事件，提示「已记下，<owner>下次同步时会看到」；不复制。
- 事件写失败：提示「没写进记账文件，请重试」，把回复原文复制到剪贴板，输入框不清空。
- `me.json` 和 `extract-dsh.json` 这两份没有「回复」。

### 对应 spec 第 8 节：自动抽取

- 用 `ctx.sessionQuery` 读本机 dsh 会话：`listSessions()` 按 `cwd` 归项目，`readSurface()` 取对话，`readTitleSnapshots()` 取会话标题。
- 默认关闭；每个项目单独开。开启前面板先显示「会用模型读对话，花少量额度」，点「确认开启」才写设置。
- 设置存在 `$DSH_HOME/katheryne/extract-settings.json`；只存项目开关和每个会话读到哪。
- 前台轮询 15 秒：当前会话有新 assistant 消息就整理；同一项目别的会话大约 5 分钟一次，失败 5 分钟后重试。
- 只把最近约 16000 字的 user/assistant 正文给模型；`system` 用 `src/extract.js` 的 `EXTRACT_SYSTEM`。
- 模型默认选 dsh 里最便宜的一档：优先 id/name 带 `flash` / `mini` / `lite` / `cheap` 的；找不到再用 `agentDefaultModel`。也可以用 `extractProvider` / `extractModel` 指定。
- 模型只输出 JSON：`{items, resolved}`。`items` 限长、去重、按项目填 `projectKey`；`resolved` 把已有条目改成 `done` 并写 `doneNote`。
- 写 `~/.katheryne/extract-dsh.json`，owner「DeepSeek Harness 自动抽取」，不写 `ownerSession`；编号、7 天清理、读不懂不覆盖都同第 7 节。
- 抽出来的条目算新事项，照第 5 节提醒；面板里没有「回复」，`ask` 没有 `forward` 时给「起草转发」。
- `me.json` 和 `extract-dsh.json` 都列进 `ledgerPath` 时自动跳过。

### 对应 spec 第 4 节：显示规则

- **面板**：在右侧栏注册一个 `katheryne` tab；按文件分组，每组里分 `要问 / 回复`、`要你定`、`到时点头`，再加一组 `最近已办完`。每条默认展开，点标题收起/展开；收起也算看过（见第 5 节）。
- **数目**：只算 `open` 且没有被本地标记的。横条按 spec 的顺序：`要你定 N · 要问 N · 到时 N`，为 0 的类别不写。
- **已等 N 天**：`floor((现在 − since) / 24 小时)`；`since` 没写就用 `createdAt`；都没有就从这个界面第一次读到它开始记，之后不变。只在「要问」的条目上显示「已等 N 天」；≥3 天用警告色。横条的「最久等」算所有类别。
- **最近已办完**：每组里 `done` 的条目 + 本地标记的条目，按办完时间倒序；默认每组显示最近 5 条，可以「展开全部」。本地标记的显示「等记账对话同步」；手动条目直接显示「已完成 / 已忽略 / 按建议…」。
- **记账文件正在写**：读到坏 JSON 且文件 30 秒内刚改过，继续用上一次成功读到的内容，不报错；超过 30 秒还是坏才报错。`updatedAt` 超过 24 小时没变，面板上提示「可能没在同步」。
- **字段**：没写的不显示、不留空行；背景按 Markdown 全文显示；链接只认 `http(s)://`，没写 label 用域名；不写死任何文档名、人名、平台名。
- **没配置记账文件**：面板显示一句引导「先在插件配置里填记账文件路径」，不显示任何假清单；如果 `me.json` 里有手动条目，这些照常显示。

### 对应 spec 第 5 节：新事项

- 第一次运行：把当时已有的条目全部记为「见过」，不提醒。
- 之后每次 15 秒重读：没见过的 `open` 条目就是新事项；提醒一次，界面标「新」，最多留 24 小时。
- 提醒文字：一条 `Katheryne 新事项（<类别>）：<标题>　来自<owner>`；多条 `Katheryne 新增 N 条：标题、标题、标题…`。
- 用户点开/收起这一条、或点横条/提示上的「知道了」，就算看过；「知道了」一次清掉当前所有「新」。
- 撤销后重新变成 `open` 的条目不算新（之前见过）。
- 新事项用页面内 Toast 提醒（dsh 没有系统通知）；同时横条上写标题 + 「知道了」，面板里标「新」。

### 对应 spec 第 6 节：常驻提示

- 位置：`conversation.input.dock`，输入框上方一整行。
- 内容：`Katheryne  要你定 N · 要问 N · 到时 N  最久等 N 天  › 打开`；为 0 的类别不写，全为 0 时整行不显示。
- 最久等 ≥3 天用警告色。
- 有新事项时加标题和「知道了」。
- 「打开」调用 `ctx.sidebarRight.openTab('katheryne')`：面板已经开着就聚焦，侧栏收着就展开，被别的 tab 盖住就切回来。
- 没配置 `ledgerPath` 且没有手动条目时整行不显示（面板里有引导）；有手动条目时照常显示。
- 读文件出错时横条显示一行警告（带「打开」），不假装一切正常。

### dsh 做不到、以及用什么代替

| 做不到 | 代替 |
|---|---|
| 系统级通知（通知中心） | 页面内 Toast（`ctx.contextMenus.notify`，共享 Toast）+ 面板「新」标记 + 横条标题 |
| 强制右侧栏一直展开 | 横条「打开」一键展开；右侧栏引导页也放一个入口；dsh 会保存每个会话的布局，开着就一直在 |
| 给非 dsh 的 `ownerSession` 直接发消息 | 照常写 `reply` 事件，提示「已记下，<owner>下次同步时会看到」 |
| `ctx.fs` 的 append | Host 用 `node:fs/promises.appendFile(..., { flag: 'a' })`，只追加 |

### 数据与只读保证

- 别人的记账文件：**只读**。打开时只 `readFile` / `stat`。
- 事件文件：`<记账文件名去掉 .json>-events.jsonl`，用 `appendFile` 追加一整行 JSON，不改不删已有内容。写失败就不标记、提示重试。
- `~/.katheryne/me.json`：**由界面直接改**（读完、改、整份写回），不写事件；这是 spec 第 7 节允许的例外。
- `~/.katheryne/extract-dsh.json`：自动抽取写的那一份，**也由插件直接改**（读完、改、整份写回），不写事件；读不懂时拒绝写。
- 本地状态（见过哪些 id、第一次读到的时间、本地标记、「新」的过期时间）按每份记账文件另存到 `$DSH_HOME/katheryne/state-<路径哈希>.json`，不写进记账文件。
- 记账文件**不设默认值**：插件配置的 `ledgerPath` 默认为空，可以是字符串或数组。为空且没有手动条目时面板显示引导、横条不显示；填了才读。事件文件自动放在各自旁边。

### 验收

- `deepseek/test/` 里放可重复跑的测试：只用 `spec/fixtures/` 和临时目录，不读写 `~/.claude/kk-todo/`。
- 按 `expected.json` 的三步走：首次读 → 点「采纳建议」→ 再读 ledger-2；逐字段比对。
- 额外测：记账文件字节不变、事件只追加、写失败不标记、坏 JSON 30 秒、`since` 缺失、24 小时「新」过期、撤销。
- 命令：`cd deepseek && npm test`。

### 这一版不做

- 手动条目的「删除」按钮（只按 7 天规则在写文件时清理）。
- 改别人的记账文件；只有 `me.json` 和 `extract-dsh.json` 由插件直接改。
- 改 `spec/` 或 `claude-code/` 的任何文件。

## 已确认的决定

1. 面板放**右侧栏 tab**（点「打开」或右侧栏引导页进入，不强制每次自动弹开）。
2. 记账文件**不设默认值**；`ledgerPath` 默认空，可以是单个字符串或字符串数组；没配置时面板显示引导、横条不显示（有手动条目时照常显示）。
3. dsh 没有面向插件的系统通知接口，用**页面内 Toast**；不用 `osascript`（图标是脚本编辑器）。
4. 回复先写 `reply` 事件，所有记账文件的事项都能回；`ownerSession` 是 dsh 会话时再直发，否则等维护方同步。
5. 手动添加按 spec 第 7 节做：写 `~/.katheryne/me.json`，面板直接改这一份，不写事件。
6. 自动抽取按 spec 第 8 节做：默认关闭、按项目开、写 `~/.katheryne/extract-dsh.json`；插件自己改这份，`ask` 没有转发文字时可起草。
