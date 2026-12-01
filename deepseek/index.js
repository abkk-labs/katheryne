/**
 * Katheryne · DeepSeek Harness 版（Host 半）
 *
 * 职责：
 * - 读多份记账文件（只读），按文件分组；
 * - 总是读 ~/.katheryne/me.json；这一份由界面代用户直接改；
 * - 总是读 ~/.katheryne/extract-dsh.json；自动抽取写这一份，也由插件直接改；
 * - 通过 /api/katheryne 给网页界面提供视图和动作；
 * - 别人的记账文件只往旁边的事件文件追加一行；me.json / extract-dsh.json 不写事件。
 *
 * 适配：dsh 0.2.2-rc.5（Cordis 4.1.0）。
 */

import { randomUUID } from 'node:crypto'
import { basename, resolve } from 'node:path'

import {
  ME_GROUP_NAME,
  ME_OWNER,
  adoptText,
  classifyRead,
  clip,
  computeView,
  emptyState,
  manualAddItems,
  manualMarkItems,
  manualState,
  mergeSourceViews,
  normalizeState,
  parseLedger,
  planAction,
  pruneManualDone,
  replyText,
} from './src/core.js'
import {
  EXTRACT_GROUP_NAME,
  EXTRACT_OWNER,
  EXTRACT_SYSTEM,
  cleanDraft,
  formatDraftPrompt,
  formatExtractPrompt,
  mergeExtraction,
  parseExtracted,
  rowsFromSurface,
} from './src/extract.js'
import {
  appendEventLine,
  eventsPathOf,
  expandHome,
  extractFilePath,
  extractSettingsPath,
  loadStateFile,
  meFilePath,
  readJsonFile,
  readLedger,
  saveStateFile,
  statePathOf,
  writeJsonFile,
} from './src/io.js'

export const name = 'katheryne'

const UNCONFIGURED_GUIDANCE = '先在插件配置里填记账文件路径'
const ME_UNREADABLE = '~/.katheryne/me.json 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试'
const EXTRACT_UNREADABLE = '~/.katheryne/extract-dsh.json 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试'
const EXTRACT_CROSS_MS = 5 * 60_000
const EXTRACT_RETRY_MS = 5 * 60_000
const EXTRACT_PROJECTS_MS = 30_000

function messageOf(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** 单个字符串或字符串数组都行；空值/重复/me.json / extract-dsh.json 自己那两份都过滤掉。 */
export function normalizeLedgerPaths(raw, mePath, extractPath) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  const paths = []
  const seen = new Set()
  for (const value of list) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed === '') continue
    const path = resolve(expandHome(trimmed))
    if (path === mePath || path === extractPath) continue
    if (seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  return paths
}

function createLedgerSource(path, options = {}) {
  const state = emptyState()
  return {
    key: options.key ?? path,
    path,
    manual: false,
    extract: options.extract === true,
    direct: options.extract === true,
    statePath: statePathOf(path),
    stateLoaded: false,
    state,
    savedStateJson: JSON.stringify(state),
    lastGood: undefined,
    lastGoodMtimeMs: undefined,
    error: null,
    writing: false,
    missing: false,
    stateWarning: undefined,
    items: [],
    ignored: [],
    firstRun: false,
    owner: options.owner,
    ownerSession: undefined,
    doc: undefined,
    updatedAt: undefined,
    stale: false,
    name: options.name ?? basename(path),
  }
}

function createExtractSource(path) {
  return createLedgerSource(path, {
    key: 'extract',
    extract: true,
    owner: EXTRACT_OWNER,
    name: EXTRACT_GROUP_NAME,
  })
}

function createMeSource(path) {
  return {
    key: 'me',
    path,
    manual: true,
    extract: false,
    direct: true,
    name: ME_GROUP_NAME,
    owner: ME_OWNER,
    ownerSession: undefined,
    doc: undefined,
    updatedAt: undefined,
    stale: false,
    error: null,
    writing: false,
    missing: false,
    stateWarning: undefined,
    items: [],
    ignored: [],
    firstRun: false,
  }
}

function sourceSummary(source) {
  return {
    key: source.key,
    path: source.path,
    name: source.name,
    owner: source.owner,
    ownerSession: source.ownerSession,
    doc: source.doc,
    updatedAt: source.updatedAt,
    stale: source.stale,
    error: source.error,
    writing: source.writing,
    missing: source.missing,
    stateWarning: source.stateWarning,
    manual: source.manual,
    extract: source.extract === true,
    items: source.items,
    ignored: source.ignored,
    firstRun: source.firstRun,
  }
}

export class KatheryneHost {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.mePath = config.mePath ? resolve(expandHome(config.mePath)) : meFilePath()
    this.extractPath = config.extractPath ? resolve(expandHome(config.extractPath)) : extractFilePath()
    this.extractSettingsPath = config.extractSettingsPath
      ? resolve(expandHome(config.extractSettingsPath))
      : extractSettingsPath()
    this.ledgerPaths = normalizeLedgerPaths(config.ledgerPath, this.mePath, this.extractPath)
    this.pollMs = config.pollMs
    this.now = typeof config.clock === 'function' ? config.clock : () => Date.now()
    this.sessionQuery = config.sessionQuery
    this.llm = config.llm
    this.agentDefaultModel = config.agentDefaultModel
    this.extractModelConfig = {
      provider: typeof config.extractProvider === 'string' ? config.extractProvider.trim() : '',
      model: typeof config.extractModel === 'string' ? config.extractModel.trim() : '',
    }
    this.ledgerSources = this.ledgerPaths.map(path => createLedgerSource(path))
    this.meSource = createMeSource(this.mePath)
    this.extractSource = createExtractSource(this.extractPath)
    this.sources = [...this.ledgerSources, this.meSource, this.extractSource]
    this.lastRefreshAt = 0
    this.lock = Promise.resolve()
    this.currentSessionId = undefined
    this.extractSettings = undefined
    this.extractSettingsBroken = false
    this.extractSettingsError = undefined
    this.extractProjects = []
    this.extractProjectSessions = new Map()
    this.extractProjectsAt = 0
    this.extractProjectsError = undefined
    this.extractRunning = false
    this.extractError = undefined
    this.extractLastRunAt = 0
    this.extractModel = undefined
    this.view = mergeSourceViews([], {
      configured: this.ledgerPaths.length > 0,
      guidance: this.ledgerPaths.length > 0 ? undefined : UNCONFIGURED_GUIDANCE,
    })
  }

  /** 服务允许构造时注入（测试），否则从当前 dsh Context 取。 */
  service(name, injected) {
    if (injected) return injected
    try {
      return this.ctx?.get?.(name)
    } catch {
      return undefined
    }
  }

  sessionQueryService() {
    return this.service('sessionQuery', this.sessionQuery)
  }

  llmService() {
    return this.service('llm', this.llm)
  }

  agentDefaultModelService() {
    return this.service('agentDefaultModel', this.agentDefaultModel)
  }

  /** 串行执行，避免定时刷新和用户点击同时改状态。 */
  async runExclusive(operation) {
    const previous = this.lock
    let release
    this.lock = new Promise(done => { release = done })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async ensureState(source) {
    if (source.stateLoaded) return
    source.stateLoaded = true
    const raw = await loadStateFile(source.statePath)
    source.state = normalizeState(raw)
    source.savedStateJson = JSON.stringify(source.state)
  }

  async persistState(source) {
    if (!source.statePath) return
    const next = JSON.stringify(source.state)
    if (next === source.savedStateJson) return
    try {
      await saveStateFile(source.statePath, source.state)
      source.savedStateJson = next
      source.stateWarning = undefined
    } catch (error) {
      source.stateWarning = '本地状态没保存，重开页面可能又会看到这一条'
      void messageOf(error)
    }
  }

  /** 每 15 秒（以及每个 /state 请求）走一次。 */
  refresh() {
    return this.runExclusive(() => this.refreshNow())
  }

  async refreshNow() {
    const now = this.now()
    this.lastRefreshAt = now

    for (const source of this.ledgerSources) {
      await this.refreshLedgerSource(source, now)
    }
    await this.refreshMeSource(now)
    await this.refreshExtractSource(now)

    const view = mergeSourceViews(this.sources.map(sourceSummary), {
      configured: this.ledgerPaths.length > 0,
      guidance: this.ledgerPaths.length > 0 ? undefined : UNCONFIGURED_GUIDANCE,
    })
    view.now = now
    view.extract = await this.extractSnapshot()
    this.view = view
  }

  async refreshLedgerSource(source, now) {
    await this.ensureState(source)

    const previous = source.lastGood
    let parsed
    let mtimeMs

    try {
      const read = await readLedger(source.path)
      mtimeMs = read.mtimeMs
      parsed = parseLedger(read.text)
      source.lastGood = parsed
      source.lastGoodMtimeMs = mtimeMs
      source.error = null
      source.writing = false
      source.missing = false
    } catch (error) {
      if (error?.code === 'ENOENT') {
        source.missing = true
        source.writing = false
        source.error = { kind: 'missing', message: `记账文件不存在：${source.path}` }
        parsed = previous
      } else if (error?.code !== undefined) {
        source.missing = false
        source.writing = false
        source.error = { kind: 'read', message: `记账文件读不了：${messageOf(error)}` }
        parsed = previous
      } else {
        // JSON 坏了：30 秒内刚改过当「正在写」，沿用上次内容；一直坏才报错。
        const mode = classifyRead({ now, mtimeMs, failed: true })
        source.missing = false
        if (mode.mode === 'writing') {
          source.writing = true
          source.error = null
        } else {
          source.writing = false
          source.error = { kind: 'parse', message: `记账文件读不了：${messageOf(error)}` }
        }
        parsed = previous
      }
    }

    if (!parsed) {
      source.items = []
      source.ignored = []
      source.firstRun = false
      source.owner = undefined
      source.ownerSession = undefined
      source.doc = undefined
      source.updatedAt = undefined
      source.stale = false
      source.name = basename(source.path)
      return
    }

    const computed = computeView({
      parsed,
      state: source.state,
      now,
      meta: {
        configured: true,
        ledgerPath: source.path,
        error: source.error,
        writing: source.writing,
        missing: source.missing,
      },
    })
    source.state = computed.state
    source.items = computed.view.items
    source.ignored = computed.view.ignored
    source.firstRun = computed.view.firstRun
    source.owner = parsed.owner
    source.ownerSession = parsed.ownerSession
    source.doc = parsed.doc
    source.updatedAt = parsed.updatedAt
    source.stale = computed.view.stale
    source.name = parsed.owner || basename(source.path)
    await this.persistState(source)
  }

  async refreshMeSource(now) {
    const source = this.meSource
    const me = await this.loadMe()

    // 文件在但读不懂：保留上次读到的条目，并让面板显示「有问题」；
    // 下一次写操作会直接失败，绝不把它当空清单覆盖。
    if (me.status === 'bad') {
      source.missing = false
      source.writing = false
      const reason = me.reason.replace(/^JSON 读不懂：/, '')
      source.error = { kind: 'parse', message: `~/.katheryne/me.json 现在读不懂：${reason}` }
      return
    }

    const parsed = parseLedger({ ...me.raw, items: Array.isArray(me.raw.items) ? me.raw.items : [] })
    const computed = computeView({
      parsed,
      state: manualState(parsed.items),
      now,
      meta: { configured: true },
    })
    source.items = computed.view.items
    source.ignored = computed.view.ignored
    source.firstRun = false
    source.name = ME_GROUP_NAME
    source.owner = ME_OWNER
    source.ownerSession = undefined
    source.doc = parsed.doc
    source.updatedAt = parsed.updatedAt
    source.stale = computed.view.stale
    source.error = null
    source.writing = false
    source.missing = me.status === 'missing'
    source.stateWarning = undefined
  }

  /**
   * 读 me.json，并区分三种情况：
   * - missing：文件不存在，当空清单；
   * - ok：读到了合法对象；
   * - bad：文件在但读不懂（读失败、坏 JSON、顶层不是对象）。
   */
  async loadMe() {
    try {
      const read = await readJsonFile(this.mePath)
      if (!read.found) return { status: 'missing', raw: { items: [] } }
      const value = read.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { status: 'bad', reason: '顶层不是对象' }
      }
      return {
        status: 'ok',
        raw: { ...value, items: Array.isArray(value.items) ? value.items : [] },
      }
    } catch (error) {
      return { status: 'bad', reason: messageOf(error) }
    }
  }

  async refreshExtractSource(now) {
    const source = this.extractSource
    await this.ensureState(source)
    const loaded = await this.loadExtract()

    if (loaded.status === 'bad') {
      source.missing = false
      source.writing = false
      const reason = loaded.reason.replace(/^JSON 读不懂：/, '')
      source.error = { kind: 'parse', message: `~/.katheryne/extract-dsh.json 现在读不懂：${reason}` }
      return
    }

    if (loaded.status === 'missing') {
      source.missing = true
      source.error = null
      source.writing = false
      source.items = []
      source.ignored = []
      source.firstRun = false
      source.name = EXTRACT_GROUP_NAME
      source.owner = EXTRACT_OWNER
      source.ownerSession = undefined
      source.doc = undefined
      source.updatedAt = undefined
      source.stale = false
      source.lastGood = { items: [], ignored: [] }
      // 文件被删掉后重新抽出来的条目应该重新算「新」。
      source.state = emptyState()
      source.savedStateJson = undefined
      return
    }

    const parsed = parseLedger(loaded.raw)
    source.lastGood = parsed
    const computed = computeView({
      parsed,
      state: source.state,
      now,
      meta: { configured: true },
    })
    source.state = computed.state
    source.items = computed.view.items
    source.ignored = computed.view.ignored
    source.firstRun = computed.view.firstRun
    source.name = EXTRACT_GROUP_NAME
    source.owner = EXTRACT_OWNER
    source.ownerSession = undefined
    source.doc = parsed.doc
    source.updatedAt = parsed.updatedAt
    source.stale = computed.view.stale
    source.error = null
    source.writing = false
    source.missing = false
    await this.persistState(source)
  }

  /**
   * 读 extract-dsh.json，区分不存在 / 读到了 / 读不懂。
   * 读不懂时写操作一律拒绝，绝不当空清单覆盖。
   */
  async loadExtract() {
    try {
      const read = await readJsonFile(this.extractPath)
      if (!read.found) return { status: 'missing', raw: { items: [] } }
      const value = read.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { status: 'bad', reason: '顶层不是对象' }
      }
      return {
        status: 'ok',
        raw: { ...value, items: Array.isArray(value.items) ? value.items : [] },
      }
    } catch (error) {
      return { status: 'bad', reason: messageOf(error) }
    }
  }

  async writeMeRaw(raw, items, now) {
    const pruned = pruneManualDone(items, now)
    const { ownerSession: _ownerSession, ...rest } = raw
    await writeJsonFile(this.mePath, {
      ...rest,
      owner: ME_OWNER,
      updatedAt: new Date(now).toISOString(),
      items: pruned,
    })
  }

  async writeExtractRaw(raw, items, now) {
    const pruned = pruneManualDone(items, now)
    const { ownerSession: _ownerSession, ...rest } = raw
    await writeJsonFile(this.extractPath, {
      ...rest,
      owner: EXTRACT_OWNER,
      updatedAt: new Date(now).toISOString(),
      items: pruned,
    })
  }

  /** 两个「插件自己维护」的文件：me.json 和 extract-dsh.json。 */
  async loadDirect(source) {
    return source.extract ? this.loadExtract() : this.loadMe()
  }

  directUnreadable(source) {
    return source.extract ? EXTRACT_UNREADABLE : ME_UNREADABLE
  }

  async writeDirect(source, raw, items, now) {
    if (source.extract) await this.writeExtractRaw(raw, items, now)
    else await this.writeMeRaw(raw, items, now)
  }

  // ---------- 自动抽取（spec 第 8 节） ----------

  async loadExtractSettings() {
    if (this.extractSettings !== undefined) return this.extractSettings
    let value = {}
    try {
      const read = await readJsonFile(this.extractSettingsPath)
      if (read.found) value = read.value
    } catch (error) {
      this.extractSettingsBroken = true
      this.extractSettingsError = `自动抽取设置读不懂：${messageOf(error)}`
      this.extractSettings = { version: 1, projects: {}, sessions: {} }
      return this.extractSettings
    }
    if (!isRecord(value)) {
      this.extractSettingsBroken = true
      this.extractSettingsError = '自动抽取设置不是对象，先不改它'
      value = {}
    }
    const projects = isRecord(value.projects) ? value.projects : {}
    const sessions = isRecord(value.sessions) ? value.sessions : {}
    this.extractSettings = { version: 1, projects, sessions }
    return this.extractSettings
  }

  async saveExtractSettings() {
    const settings = await this.loadExtractSettings()
    if (this.extractSettingsBroken) throw new Error(this.extractSettingsError ?? '自动抽取设置读不懂')
    await writeJsonFile(this.extractSettingsPath, settings)
  }

  /**
   * 列本机 dsh 的项目（按会话的 cwd 归并），默认都关闭。
   * 只列顶层会话，不把子 agent 当成项目。
   */
  async projectsNow(force = false) {
    const now = this.now()
    if (!force && this.extractProjectsAt > 0 && now - this.extractProjectsAt < EXTRACT_PROJECTS_MS) {
      return this.extractProjects
    }
    const query = this.sessionQueryService()
    if (!query || typeof query.listSessions !== 'function') {
      throw new Error('dsh 没有提供 sessionQuery，读不到本机对话记录')
    }
    const records = await query.listSessions()
    const settings = await this.loadExtractSettings()
    const byKey = new Map()

    const add = (key, id, createdAt) => {
      let project = byKey.get(key)
      if (!project) {
        project = { key, name: basename(key) || key, createdAt: 0, sessions: [] }
        byKey.set(key, project)
      }
      if (typeof createdAt === 'number' && createdAt > project.createdAt) project.createdAt = createdAt
      if (typeof id === 'string' && !project.sessions.some(item => item.id === id)) {
        project.sessions.push({ id, createdAt: typeof createdAt === 'number' ? createdAt : 0 })
      }
    }

    for (const record of Array.isArray(records) ? records : []) {
      const header = record?.header
      if (!header || typeof header.cwd !== 'string' || header.cwd === '') continue
      if (header.origin === 'subagent') continue
      add(header.cwd, header.id, header.createdAt)
    }

    // 设置里开着的项目即使暂时没有会话也保留，方便关掉。
    for (const key of Object.keys(settings.projects)) {
      if (!byKey.has(key)) add(key, undefined, 0)
    }

    const list = [...byKey.values()]
      .map(project => {
        project.sessions.sort((a, b) => b.createdAt - a.createdAt)
        return {
          key: project.key,
          name: project.name,
          sessions: project.sessions.length,
          lastActive: project.createdAt,
          enabled: settings.projects[project.key]?.enabled === true,
          current: project.sessions.some(item => item.id === this.currentSessionId),
        }
      })
      .sort((a, b) => b.lastActive - a.lastActive || a.name.localeCompare(b.name))

    this.extractProjectSessions = new Map([...byKey.values()].map(project => [project.key, project.sessions]))
    this.extractProjects = list
    this.extractProjectsAt = now
    this.extractProjectsError = undefined
    return list
  }

  async extractSnapshot() {
    let projects = this.extractProjects
    try {
      projects = await this.projectsNow()
    } catch (error) {
      this.extractProjectsError = messageOf(error)
    }
    return {
      projects,
      enabledCount: projects.filter(project => project.enabled).length,
      running: this.extractRunning,
      error: this.extractError || this.extractProjectsError,
      settingsError: this.extractSettingsError,
      lastRunAt: this.extractLastRunAt || 0,
      model: this.extractModel?.model,
      provider: this.extractModel?.provider,
      filePath: this.extractPath,
    }
  }

  async setProjectEnabled(project, enabled) {
    if (typeof project !== 'string' || project.trim() === '') return { ok: false, error: '缺项目路径' }
    const key = project.trim()
    const settings = await this.loadExtractSettings()
    if (enabled) {
      settings.projects[key] = { ...(settings.projects[key] ?? {}), enabled: true, enabledAt: new Date(this.now()).toISOString() }
    } else {
      settings.projects[key] = { ...(settings.projects[key] ?? {}), enabled: false, disabledAt: new Date(this.now()).toISOString() }
    }
    try {
      await this.saveExtractSettings()
    } catch (error) {
      return { ok: false, error: `没写进自动抽取设置：${messageOf(error)}` }
    }
    this.extractProjectsAt = 0
    return { ok: true, enabled }
  }

  async extractAction(project, action) {
    const key = typeof project === 'string' ? project.trim() : ''
    if (action === 'enable' || action === 'disable') {
      const result = await this.setProjectEnabled(key, action === 'enable')
      if (result.ok) await this.refreshNow()
      return { ...result, view: this.view }
    }
    if (action === 'run') {
      if (!key) return { ok: false, error: '缺项目路径', view: this.view }
      void this.runExtractProject(key)
      return { ok: true, started: true, view: this.view }
    }
    return { ok: false, error: '不认识的操作', view: this.view }
  }

  /** 当前会话优先；同一项目里别的对话大约每 5 分钟整理一次。 */
  async maybeAutoExtract() {
    if (this.extractRunning) return
    let projects
    let settings
    try {
      projects = await this.projectsNow()
      settings = await this.loadExtractSettings()
    } catch {
      return
    }
    if (this.extractSettingsBroken) return
    const enabled = new Map(projects.filter(project => project.enabled).map(project => [project.key, project]))
    if (enabled.size === 0) return

    const now = this.now()
    const candidates = []
    if (this.currentSessionId) {
      const project = projects.find(item => item.current)
      if (project && enabled.has(project.key)) {
        candidates.push({ project, sessionId: this.currentSessionId, current: true })
      }
    }
    for (const project of projects) {
      if (!enabled.has(project.key)) continue
      for (const session of this.extractProjectSessions.get(project.key) ?? []) {
        if (session.id === this.currentSessionId) continue
        candidates.push({ project, sessionId: session.id, current: false })
      }
    }

    for (const candidate of candidates.slice(0, 20)) {
      const state = isRecord(settings.sessions[candidate.sessionId]) ? settings.sessions[candidate.sessionId] : {}
      if (!candidate.current) {
        if (typeof state.lastRunAt === 'number' && now - state.lastRunAt < EXTRACT_CROSS_MS) continue
        if (typeof state.lastAttemptAt === 'number' && now - state.lastAttemptAt < EXTRACT_RETRY_MS) continue
      } else if (typeof state.lastAttemptAt === 'number' && now - state.lastAttemptAt < 30_000) {
        continue
      }
      let surface
      try {
        surface = await this.sessionQueryService().readSurface(candidate.sessionId)
      } catch {
        continue
      }
      const { rows, lastAssistantSeq } = rowsFromSurface(surface?.events)
      if (!rows.length || lastAssistantSeq === undefined) continue
      if (typeof state.lastSeq === 'number' && lastAssistantSeq <= state.lastSeq) continue
      await this.runExtractSession(candidate)
      return
    }
  }

  async runExtractProject(projectKey) {
    if (this.extractRunning) return { ok: false, error: '正在整理，稍等' }
    let projects
    try {
      projects = await this.projectsNow(true)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
    const project = projects.find(item => item.key === projectKey)
    if (!project) return { ok: false, error: '找不到这个项目' }
    if (!project.enabled) return { ok: false, error: '这个项目的自动抽取还没打开' }
    const sessions = this.extractProjectSessions.get(projectKey) ?? []
    const sessionId = project.current && this.currentSessionId
      ? this.currentSessionId
      : sessions[0]?.id
    if (!sessionId) return { ok: false, error: '这个项目还没有对话记录' }
    return this.runExtractSession({ project, sessionId, current: true })
  }

  async runExtractSession(candidate) {
    if (this.extractRunning) return { ok: false, error: '正在整理，稍等' }
    this.extractRunning = true
    this.extractError = undefined
    const now = this.now()
    try {
      const query = this.sessionQueryService()
      if (!query || typeof query.readSurface !== 'function') throw new Error('dsh 没有提供 sessionQuery')
      const surface = await query.readSurface(candidate.sessionId)
      const { rows, lastSeq, lastAssistantSeq } = rowsFromSurface(surface?.events)
      if (!rows.length || lastAssistantSeq === undefined) {
        return { ok: true, added: 0, closed: 0, skipped: '没有新的对话' }
      }
      let label = candidate.project.name
      try {
        const titles = await query.readTitleSnapshots([candidate.sessionId])
        const title = titles?.[0]?.status === 'fulfilled' ? titles[0].value?.title?.title : undefined
        if (typeof title === 'string' && title.trim()) label = title.trim()
      } catch {
        // 标题读不到就用项目名
      }

      const loaded = await this.loadExtract()
      if (loaded.status === 'bad') {
        throw new Error('~/.katheryne/extract-dsh.json 读不懂，先不改它')
      }
      const existing = loaded.status === 'ok' ? loaded.raw.items : []
      const open = existing.filter(item => item && item.status === 'open'
        && (!item.projectKey || item.projectKey === candidate.project.key))
      const prompt = formatExtractPrompt(open, rows, label)
      const text = await this.callModel(EXTRACT_SYSTEM, prompt)
      const parsed = parseExtracted(text)
      if (!parsed) throw new Error('模型输出不是 JSON')

      const result = await this.runExclusive(async () => {
        const fresh = await this.loadExtract()
        if (fresh.status === 'bad') throw new Error('~/.katheryne/extract-dsh.json 读不懂，先不改它')
        const source = this.extractSource
        await this.ensureState(source)
        if (fresh.status === 'missing' && source.state.seen === undefined) {
          // 第一次创建这份文件：抽出来的条目要算新事项。
          source.state = { ...source.state, seen: [] }
        }
        const seqOfTag = new Map(rows.map(row => [row.tag, row.seq]))
        const merged = mergeExtraction({
          items: fresh.raw.items,
          parsed,
          now: this.now(),
          source: {
            project: candidate.project.name,
            projectKey: candidate.project.key,
            sessionId: candidate.sessionId,
            sessionLabel: label,
            seqOfTag,
          },
        })
        if (merged.added > 0 || merged.closed > 0) {
          await this.writeExtractRaw(fresh.raw, merged.items, this.now())
        }
        const settings = await this.loadExtractSettings()
        settings.sessions[candidate.sessionId] = {
          ...(isRecord(settings.sessions[candidate.sessionId]) ? settings.sessions[candidate.sessionId] : {}),
          lastSeq: lastSeq ?? lastAssistantSeq,
          lastAssistantSeq,
          lastRunAt: this.now(),
          lastAttemptAt: this.now(),
          projectKey: candidate.project.key,
        }
        await this.saveExtractSettings()
        await this.refreshNow()
        return merged
      })

      this.extractLastRunAt = result.added > 0 || result.closed > 0 ? this.now() : this.extractLastRunAt
      return { ok: true, added: result.added, closed: result.closed, items: result.addedItems }
    } catch (error) {
      this.extractError = messageOf(error)
      try {
        const settings = await this.loadExtractSettings()
        settings.sessions[candidate.sessionId] = {
          ...(isRecord(settings.sessions[candidate.sessionId]) ? settings.sessions[candidate.sessionId] : {}),
          lastAttemptAt: this.now(),
          projectKey: candidate.project.key,
        }
        await this.saveExtractSettings()
      } catch {
        // 设置写不进去也不影响下一次再试。
      }
      return { ok: false, error: this.extractError }
    } finally {
      this.extractRunning = false
      if (this.view?.extract) this.view.extract.running = false
    }
  }

  /** 用 dsh 里最便宜的一档：优先 flash / mini / lite，找不到再用当前默认模型。 */
  async pickModel() {
    if (this.extractModel) return this.extractModel
    if (this.extractModelConfig.provider && this.extractModelConfig.model) {
      this.extractModel = { ...this.extractModelConfig }
      return this.extractModel
    }
    const llm = this.llmService()
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      const providers = llm.listProviders()
      const preferred = ['deepseek-account', 'deepseek']
      const ordered = [...providers].sort((a, b) => {
        const ai = preferred.indexOf(a.id)
        const bi = preferred.indexOf(b.id)
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
      })
      for (const provider of ordered) {
        try {
          const models = await llm.listModels(provider.id)
          if (!Array.isArray(models) || models.length === 0) continue
          const cheap = models.find(model => /flash|mini|lite|cheap/i.test(`${model.id} ${model.name}`))
          const chosen = cheap ?? models[0]
          this.extractModel = { provider: provider.id, model: chosen.id }
          return this.extractModel
        } catch {
          // 这个 provider 列不出来，试下一个
        }
      }
    }
    const fallback = this.agentDefaultModelService()?.currentSelection?.()
    if (fallback && typeof fallback.provider === 'string' && typeof fallback.model === 'string') {
      this.extractModel = { provider: fallback.provider, model: fallback.model }
      return this.extractModel
    }
    this.extractModel = { provider: 'deepseek-account', model: 'deepseek-flash' }
    return this.extractModel
  }

  async callModel(system, prompt) {
    const llm = this.llmService()
    if (!llm || typeof llm.stream !== 'function') throw new Error('dsh 没有提供模型服务')
    const model = await this.pickModel()
    let text = ''
    let failure
    for await (const chunk of llm.stream({
      provider: model.provider,
      model: model.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 4000,
      temperature: 0.2,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted' || kind === 'max-tokens') {
          failure = chunk.reason?.failure?.message ?? `模型没有正常结束（${kind}）`
        }
      }
    }
    if (failure) throw new Error(failure)
    if (!text.trim()) throw new Error('模型没有返回文字')
    return text
  }

  async draftForward(sourceKey, id) {
    return this.runExclusive(async () => {
      await this.refreshNow()
      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error, view: this.view }
      const source = found.source
      if (!source.extract) return { ok: false, error: '只有自动抽取的条目能起草转发' }
      const item = source.items.find(candidate => candidate.id === id)
      if (!item) return { ok: false, error: '找不到这一条' }
      if (item.kind !== 'ask') return { ok: false, error: '只有「要问」的条目能起草转发' }
      try {
        const text = cleanDraft(await this.callModel(
          '你是一个把待办事项写成可转发消息的助手。只输出消息正文。',
          formatDraftPrompt(item),
        ))
        if (!text) throw new Error('起草结果为空')
        const loaded = await this.loadExtract()
        if (loaded.status === 'bad') {
          return { ok: false, error: EXTRACT_UNREADABLE, view: this.view }
        }
        const items = loaded.raw.items.map(candidate => candidate?.id === id
          ? { ...candidate, forward: text }
          : candidate)
        await this.writeExtractRaw(loaded.raw, items, this.now())
        await this.refreshNow()
        return { ok: true, text, view: this.view, message: `已起草 ${id} 的转发` }
      } catch (error) {
        return { ok: false, error: `起草失败：${messageOf(error)}`, view: this.view }
      }
    })
  }

  /** 按来源 key 找；没带 key 时只在编号唯一时猜一份。 */
  findSource(sourceKey, id) {
    if (typeof sourceKey === 'string' && sourceKey !== '') {
      const source = this.sources.find(candidate => candidate.key === sourceKey)
      return source ? { source } : { error: '找不到这份清单' }
    }
    const matches = this.sources.filter(source => source.items.some(item => item.id === id))
    if (matches.length === 1) return { source: matches[0] }
    if (matches.length > 1) return { error: '编号在多份清单里重复，请从界面上带来源再试' }
    return { error: '找不到这一条' }
  }

  async action(sourceKey, id, action, signal) {
    return this.runExclusive(async () => {
      await this.refreshNow()

      if (action === 'ackAll') {
        for (const source of [...this.ledgerSources, this.extractSource]) {
          source.state = { ...source.state, fresh: {} }
          await this.persistState(source)
        }
        await this.refreshNow()
        return { ok: true, view: this.view }
      }

      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error, view: this.view }
      const source = found.source

      if (action === 'ack') {
        const plan = planAction({
          parsed: source.lastGood ?? { items: [], ignored: [] },
          state: source.state,
          now: this.now(),
          id,
          action,
        })
        if (plan.error) return { ok: false, error: plan.error, view: this.view }
        source.state = plan.state
        await this.persistState(source)
        await this.refreshNow()
        return { ok: true, view: this.view }
      }

      if (source.direct) {
        return this.directAction(source, id, action)
      }

      if (!source.lastGood) {
        return { ok: false, error: source.error?.message ?? '记账文件还没读到', view: this.view }
      }

      const now = this.now()
      const plan = planAction({
        parsed: source.lastGood,
        state: source.state,
        now,
        id,
        action,
      })
      if (plan.error) return { ok: false, error: plan.error, view: this.view }

      if (plan.event) {
        try {
          await appendEventLine(eventsPathOf(source.path), plan.event)
        } catch (error) {
          return {
            ok: false,
            error: `没写进记账文件，请重试（${messageOf(error)}）`,
            view: this.view,
          }
        }
      }

      let warning
      source.state = plan.state
      try {
        await saveStateFile(source.statePath, source.state)
        source.savedStateJson = JSON.stringify(source.state)
      } catch (error) {
        warning = '本地状态没保存，重开页面可能又会看到这一条'
        source.stateWarning = messageOf(error)
      }

      const item = source.lastGood.items.find(candidate => candidate.id === id)
      let sent
      let sendError
      let replyMessage
      if (action === 'adopt' && item) {
        replyMessage = adoptText(item)
        if (source.ownerSession) {
          const result = await this.sendToOwner(source, replyMessage, signal)
          sent = result.sent
          sendError = result.reason
        } else {
          sent = false
          sendError = '记账文件里没写 ownerSession'
        }
      }

      await this.refreshNow()
      if (warning) this.view.stateWarning = warning

      let message = ''
      if (action === 'done') message = `${id} 已标记完成，记账对话下次同步`
      else if (action === 'dismiss') message = `${id} 已忽略，记账对话下次同步`
      else if (action === 'adopt') message = `${id} 已按建议办完`
      else if (action === 'undo') message = `已撤销 ${id}`

      return {
        ok: true,
        view: this.view,
        event: plan.event,
        message,
        warning,
        sent,
        sendError,
        replyMessage,
        owner: source.owner,
      }
    })
  }

  async directAction(source, id, action) {
    const now = this.now()
    const loaded = await this.loadDirect(source)
    if (loaded.status === 'bad') {
      await this.refreshNow()
      return { ok: false, error: this.directUnreadable(source), view: this.view }
    }
    const plan = manualMarkItems(loaded.raw.items, id, action, now)
    if (plan.error) return { ok: false, error: plan.error, view: this.view }
    try {
      await this.writeDirect(source, loaded.raw, plan.items, now)
    } catch (error) {
      return {
        ok: false,
        error: `没写进 ${source.path}，请重试（${messageOf(error)}）`,
        view: this.view,
      }
    }
    await this.refreshNow()
    let message = ''
    if (action === 'done') message = `${id} 已完成`
    else if (action === 'dismiss') message = `${id} 已忽略`
    else if (action === 'adopt') message = `${id} 已按建议办完`
    else if (action === 'undo') message = `已撤销 ${id}`
    return { ok: true, view: this.view, manual: true, direct: true, message }
  }

  async addManual(kind, title) {
    return this.runExclusive(async () => {
      const now = this.now()
      const me = await this.loadMe()
      if (me.status === 'bad') {
        await this.refreshNow()
        return { ok: false, error: ME_UNREADABLE, view: this.view }
      }
      const plan = manualAddItems(me.raw.items, kind, title, now)
      if (plan.error) return { ok: false, error: plan.error, view: this.view }
      try {
        await this.writeMeRaw(me.raw, plan.items, now)
      } catch (error) {
        return {
          ok: false,
          error: `没写进 ~/.katheryne/me.json，请重试（${messageOf(error)}）`,
          view: this.view,
        }
      }
      await this.refreshNow()
      return {
        ok: true,
        view: this.view,
        id: plan.item.id,
        title: plan.item.title,
        message: `已添加 ${plan.item.id} 到「${ME_GROUP_NAME}」：${plan.item.title}`,
      }
    })
  }

  async reply(sourceKey, id, text, signal) {
    return this.runExclusive(async () => {
      await this.refreshNow()
      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error, view: this.view }
      const source = found.source
      if (source.direct) return { ok: false, error: '手动加的和自动抽取的条目没有回复', view: this.view }
      const item = source.lastGood?.items.find(candidate => candidate.id === id)
      if (!item) return { ok: false, error: '找不到这一条', view: this.view }
      const body = typeof text === 'string' ? text.trim() : ''
      if (!body) return { ok: false, error: '回复内容是空的', view: this.view }
      const note = clip(body, 2000)
      const message = replyText(item, note)
      const event = { id, action: 'reply', at: new Date(this.now()).toISOString(), note }
      try {
        await appendEventLine(eventsPathOf(source.path), event)
      } catch (error) {
        return {
          ok: false,
          error: '没写进记账文件，请重试',
          detail: messageOf(error),
          message,
          owner: source.owner,
          sourceName: source.name,
          view: this.view,
        }
      }

      // 事件写进去就算送到；有 ownerSession 再直发一份，让维护方马上看到。
      let sent = false
      let reason
      if (source.ownerSession) {
        const result = await this.sendToOwner(source, message, signal)
        sent = result.sent === true
        reason = result.reason
      } else {
        reason = '记账文件里没写 ownerSession'
      }
      return {
        ok: true,
        event,
        eventOnly: !sent,
        sent,
        reason,
        message,
        owner: source.owner,
        sourceName: source.name,
        view: this.view,
      }
    })
  }

  async sendToOwner(source, message, signal) {
    const ownerSession = source.ownerSession
    if (!ownerSession) return { sent: false, reason: '记账文件里没写 ownerSession' }
    const controller = this.ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      return { sent: false, reason: 'dsh 没有提供 sessionController' }
    }
    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: ownerSession,
          mode: 'queue',
          content: [{ type: 'text', text: message }],
        },
        signal ?? new AbortController().signal,
      )
      return { sent: true }
    } catch (error) {
      return { sent: false, reason: messageOf(error) }
    }
  }

  async handleHttp(request) {
    try {
      let body = {}
      if (request.method !== 'GET') {
        const text = await request.text()
        if (text.length > 1_000_000) return json({ ok: false, error: '请求太大' }, 413)
        if (text.trim() !== '') body = JSON.parse(text)
      }
      const op = typeof body.op === 'string' ? body.op : 'state'
      let sessionChanged = false
      if (typeof body.sessionId === 'string' && body.sessionId !== '') {
        sessionChanged = body.sessionId !== this.currentSessionId
        this.currentSessionId = body.sessionId
      }

      if (op === 'state') {
        if (sessionChanged || this.now() - this.lastRefreshAt > 5_000) await this.refresh()
        return json({ ok: true, view: this.view })
      }
      if (op === 'action') {
        return json(await this.action(body.source, body.id, body.action, request.signal))
      }
      if (op === 'add') {
        return json(await this.addManual(body.kind, body.title))
      }
      if (op === 'reply') {
        return json(await this.reply(body.source, body.id, body.text, request.signal))
      }
      if (op === 'extract') {
        return json(await this.extractAction(body.project, body.action))
      }
      if (op === 'draft') {
        return json(await this.draftForward(body.source, body.id))
      }
      return json({ ok: false, error: '不认识的操作', view: this.view }, 400)
    } catch (error) {
      return json({ ok: false, error: messageOf(error), view: this.view }, 500)
    }
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   ledgerPath?: string | string[],
 *   pollMs?: number,
 *   extractProvider?: string,
 *   extractModel?: string,
 * }} [config]
 */
export function apply(ctx, config = {}) {
  const poll = Number(config.pollMs)
  const pollMs = Number.isFinite(poll) ? Math.max(1_000, poll) : 15_000

  const host = new KatheryneHost(ctx, {
    ledgerPath: config.ledgerPath,
    pollMs,
    extractProvider: config.extractProvider,
    extractModel: config.extractModel,
    clock: () => Date.now(),
  })

  const tick = () => {
    void host.refresh()
      .then(() => host.maybeAutoExtract())
      .catch(() => {})
  }

  ctx.effect(() => {
    tick()
    return () => {}
  }, 'katheryne: initial refresh')

  // The timer service must be injected before reading ctx.interval; Cordis
  // throws "cannot get property timer without inject" otherwise.
  ctx.inject(['timer'], (timerCtx) => {
    timerCtx.effect(
      () => timerCtx.interval(tick, pollMs),
      'katheryne: ledger poll',
    )
  })

  ctx.inject(['connection'], (connectionCtx) => {
    connectionCtx.effect(() => {
      const dispose = connectionCtx.connection.fetch.register({
        path: '/api/katheryne',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => host.handleHttp(request),
      })
      return () => { void dispose() }
    }, 'katheryne: /api/katheryne')
  })
}
