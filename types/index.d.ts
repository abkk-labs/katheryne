// ask：需要你去问 / 回复的；decide：要你定；later：到时请你点头
export type Kind = 'ask' | 'decide' | 'later'
export type Status = 'open' | 'done' | 'dismissed'

// Katheryne 自己的事项表：从对话里抽出来的（自动抽取），和手动加的（manual）
export type Item = {
  id: string
  kind: Kind
  title: string
  // ask
  who?: string
  expect?: string
  forward?: string
  // decide
  options?: string
  suggestion?: string
  // later
  when?: string
  why?: string
  // 通用
  background?: string
  links?: string[]
  status: Status
  closedNote?: string
  project?: string // 显示名（项目目录名）
  projectKey?: string // 项目目录的绝对路径，来源开关按它算
  sessionId: string
  sessionLabel: string
  sourceUuid?: string
  createdAt: number
  closedAt?: number
  manual?: true // 手动添加：/katheryne add 或面板上的「＋」
}

// 外部记账文件里的一条（格式见 README）
export type FileLink = { label?: string; url: string }
export type FileItem = {
  id: string
  kind: Kind
  title: string
  who?: string
  background?: string
  expect?: string
  forward?: string
  links?: FileLink[]
  options?: string
  suggestion?: string
  when?: string
  why?: string
  status: 'open' | 'done'
  doneAt?: string
  doneNote?: string
  since?: number // 开始挂着的时间（毫秒）：文件里的 since / createdAt，没写就是 Katheryne 第一次读到它的时间
}

export type FileData = {
  key: string // 项目 key（目录绝对路径）
  project: string // 显示名
  path: string // 记账文件的绝对路径
  // missing：文件还不存在；bad：读到了但解析失败
  state: 'ok' | 'missing' | 'bad'
  error?: string
  updatedAt?: string
  doc?: FileLink // 文件顶层的外部文档链接（"doc"）
  owner?: string // 谁在维护这份文件，如「待办盘点对话」：「回复」的提示里用
  ownerSession?: string // 维护它的会话（SendMessage 认的写法：会话 id 或名字）：「回复」直接发过去
  items: FileItem[]
  mtimeMs: number
  parser?: number // 解析它的解析器版本（PARSER_VERSION），不同就重新解析
}

// 面板上对记账文件事项点了「完成 / 忽略」、还没同步回文件的本地标记
export type FileMark = { action: 'done' | 'dismiss'; at: number; note?: string }

// 每个项目的来源设置：关闭 / 记账文件 / 自动抽取
export type SourceMode = 'off' | 'file' | 'extract'
export type SourceCfg = { mode: SourceMode; file?: string }

// 面板「来源」小节列出的项目
export type ProjectInfo = { key: string; name: string; lastActive: number }

declare module 'claude-code' {
  interface PluginState {
    'katheryne': {
      items: Shaped<Item[]>
      files: Shaped<FileData[]>
      fileMarks: Record<string, FileMark>
      sources: Record<string, SourceCfg>
      projects: ProjectInfo[]
      busy: boolean
      showClosed: boolean
      showOff: boolean
      showSources: boolean
      note: string
      collapsedItems: string[]
      fwdOpen: string[]
      crossNote: string
      showAdd: boolean
      replyFor: string
      addKind: string
      fresh: Record<string, number>
    }
  }
}
