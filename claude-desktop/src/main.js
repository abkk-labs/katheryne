// Katheryne · Claude 桌面版：.mcpb 扩展的入口。配置来自 manifest.json 的 user_config（经环境变量传入）。

import { createKatheryne } from '../../mcp/src/server.js'

const env = process.env
// 用户在扩展设置里选的记账文件，按参数逐个传进来；没选时可能是空串或没替换的占位符。
const picked = process.argv.slice(2).filter(arg => arg.trim() !== '' && !arg.includes('${'))

const katheryne = createKatheryne({
  hostId: 'claude-desktop',
  hostName: 'Claude',
  version: '0.1.0',
  ledgerPath: picked.length > 0 ? picked : env.KATHERYNE_LEDGERS,
  notify: env.KATHERYNE_NOTIFY !== 'false',
  // Claude 会尝试把界面放进右侧栏；没有侧栏时退回对话里显示。
  resourceUiMeta: env.KATHERYNE_SIDEBAR === 'false' ? {} : { preferredDisplayMode: 'fullscreen' },
  instructions: 'Claude 桌面版不能给别的会话发消息：katheryne_reply 和采纳建议会返回原文，请交给用户转发给维护方。',
})

await katheryne.start()
