/**
 * dsh-inherit-compression · 继承功能（宿主半边）
 *
 * 挂在 retrace 自己的 apply 末尾：lib/index.js 调 mountInherit(ctx, { markerWriter, log })。
 *
 * 干的事：
 *   ① 锚点：点「继承」时记下那条消息的 seq
 *   ② 盯线：每轮结束量一次上下文，到线就动手
 *   ③ 压缩：只把锚点之后新增的对话交给你指定的模型和你自己的提示词压成一块记忆
 *   ④ 撤回：走 retrace 的 marker 写入器（审计段 + 载体段成对落盘、官方令牌记账），
 *      把那段从对话面上原地换成这块记忆。不切分支、不新建会话。
 *   ⑤ 注入：「最近 N 轮原文」在压完之后贴到你下一条消息的最前面，用一次就清
 *   ⑥ 排队：压缩没写完之前，同一会话的新请求在 pre-step 里等着，不拒收也不丢
 */
import { dataRoot, loadState, saveState, rootOf, newRoot, log, logPath, readLogTail, trimLog } from './inherit-store.js'
import { compressBlock, flattenMessages, memoryPayload, DEFAULT_PROMPT, DEFAULT_MAX_INPUT_CHARS, INJECT_END_MARK } from './inherit-compress.js'
import { runBootSlim } from './slim.js'
import { hostAuthPolicy, isLoopbackRequest, originAllowed, remoteAllowed } from './request-guard.js'
import { sessionFilePath } from './platform/session-paths.js'
import { readdirSync, unlinkSync, existsSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'

/** 注入块末尾那句指令的内置版（用户可在设置里改，留空就回到这一版）。 */
const DEFAULT_INJECT_PROMPT = '以上是你与对方近期的对话记录，下面是对方当前发送的消息。请结合注入的记忆和近期对话，自然延续此前的交流。在保持核心人设的基础上，根据后续经历、关系变化及记忆内容动态更新和调整当前人设，并严格仿照近期对话中的说话方式、语气和表达习惯，给出符合当前情境的回答。'

const DEFAULTS = {
  // 触发线只有一种算法：当前模型的上下文窗口 × 百分比（固定 token 数那条已去掉）。
  triggerRatio: 70,
  maxBlockChars: 4000,
  recentRounds: 5,
  recentCharsPerRound: 500,
  pollMs: 3000,
  tag: '[记忆注入]',
  prompt: DEFAULT_PROMPT,
  injectPrompt: DEFAULT_INJECT_PROMPT,
  provider: '',
  model: '',
}

const LIMITS = {
  maxBlockChars: { min: 500, max: 100000 },
  recentRounds: { min: 0, max: 300 },
  recentCharsPerRound: { min: 50, max: 5000 },
  triggerRatio: { min: 10, max: 95 },
}

const ROUTE_BASE = '/dsh-inherit-compression/api'

/** 构建标记：每次改都抬一手，日志里能看出跑的是哪一版。 */
const BUILD = 'inherit-84'

/** 进程级单例钥匙：热重载时用它找到上一份实例并拆掉。 */
const SINGLETON = Symbol.for('dsh-inherit-compression.singleton')

/**
 * 进程级"正在压"登记表：会话 id → 开始时间。
 *
 * 为什么要跨实例：手动压缩可能要跑三五分钟（上百万字切七八段，每段一次模型调用）。
 * 这期间宿主一旦热重载，旧实例被 dispose、新实例的 busy 是空的——界面上立刻变成
 * "没在忙"，可旧那趟其实还在写日志。挂在这里，新实例就能如实报告"还在压"。
 */
const INFLIGHT_KEY = Symbol.for('dsh-inherit-compression.inflight')
function inflightOf() {
  let table = globalThis[INFLIGHT_KEY]
  if (!(table instanceof Map)) {
    table = new Map()
    globalThis[INFLIGHT_KEY] = table
  }
  return table
}

/** 取整数并夹到区间内；不是数字就返回 null（调用方保留旧值）。 */
function clampInt(value, { min, max }) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(max, Math.max(min, Math.floor(n)))
}

/** 纯函数拿出来自检：窗口读不到就是 null，绝不编一个阈值。 */
export function triggerLineFor(windowSize, ratio) {
  const size = Number(windowSize)
  if (!Number.isFinite(size) || size <= 0) return null
  return Math.max(1000, Math.floor((size * Number(ratio)) / 100))
}

/**
 * 事件分类（纯函数，便于自检）：
 *   scaffold            = 我们自己写的记账段/记忆载体（source.kind === 'model'）
 *   official-checkpoint = 官方 /compact 留下的摘要检查点（source.kind === 'compact-checkpoint'）
 *   message             = 真实对话
 *   skip                = 不该当内容看的（记账段）
 */
export function classifyEventKind(event) {
  if (!event || typeof event !== 'object') return 'skip'
  const type = String(event.type ?? '')
  if (type === 'compaction/prune') return 'skip'
  if (type === 'user/message') {
    const src = event.data && event.data.source
    const kind = String((src && src.kind) || '')
    if (kind === 'model') return 'scaffold'
    if (kind === 'compact-checkpoint') return 'official-checkpoint'
    return 'message'
  }
  return 'message'
}

/**
 * 挂上继承功能。任何异常都内部吃掉——这里在 retrace 的 apply 里跑，
 * 抛出去会把整个 retrace 判成激活失败，整台应用都起不来。
 */
export function mountInherit(ctx, deps = {}) {
  try {
    const previous = globalThis[SINGLETON]
    if (previous && typeof previous.dispose === 'function') {
      // 热重载 = 卸载 + 装载。这时候别把预设还原再改回去，否则每次重载都白改一遍配置。
      try { previous.markReplaced?.() } catch { /* 忽略 */ }
      try { previous.dispose() } catch (e) { log('MOUNT_PREV_DISPOSE_FAIL', String((e && e.message) || e)) }
      log('MOUNT_REPLACE', '上一份继承实例已卸下（宿主热重载）')
    }
    globalThis[SINGLETON] = null
    const handle = mountInner(ctx, deps)
    globalThis[SINGLETON] = handle
    try {
      ctx.effect(() => () => {
        try { handle.dispose() } catch { /* 卸载失败就算了 */ }
        if (globalThis[SINGLETON] === handle) globalThis[SINGLETON] = null
      })
    } catch { /* 没有 effect 就靠下次热重载时拆 */ }
  } catch (error) {
    log('MOUNT_FATAL', (error && error.stack) || String(error))
  }
}

function mountInner(ctx, deps) {
  const writer = deps.markerWriter || null
  const state = loadState()
  const disposers = []
  const busy = new Set()
  // 本实例的代号：写进进程级在途表，卸载时只清自己那几条
  const instanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const inflight = inflightOf()
  const claimBusy = (rootId) => {
    busy.add(rootId)
    inflight.set(String(rootId), { at: Date.now(), by: instanceId })
  }
  const releaseBusy = (rootId) => {
    const id = String(rootId)
    busy.delete(id)
    // 只释放自己那张登记。旧实例晚于新实例结束时，不能误删新实例的在途状态。
    const row = inflight.get(id)
    if (row && row.by === instanceId) inflight.delete(id)
  }
  /** 这条会话是不是有实例正在压（含上一份实例留下、还没跑完的）。 */
  const isBusy = (rootId) => {
    const id = String(rootId)
    if (busy.has(id)) return true
    const row = inflight.get(id)
    if (row) {
      // 超过十五分钟一定是有实例已经死了：清掉，别把按钮永久锁住
      if (Date.now() - Number(row.at || 0) > 15 * 60 * 1000) { inflight.delete(id); return false }
      return true
    }
    return false
  }
  let disposed = false
  let replaced = false
  let officialAutoTimer = null

  /**
   * 压缩闸：压缩没写完之前，同一会话的请求在 pre-step 里排队等，不放行也不拒绝。
   * 拒收在宿主那边就是一句 Reject、没有文案，你发的话会像被吞掉；排队则是
   * 「压缩中，先等着」，既不丢字，也不会跟正在改写的对话面抢日志。
   */
  const gates = new Map()

  function openGate(sessionId) {
    const id = String(sessionId ?? '')
    if (id === '' || gates.has(id)) return
    let release = () => {}
    const promise = new Promise((resolve) => { release = resolve })
    gates.set(id, { promise, release })
    // 热重载后新实例没有本地 gates，但仍能从进程级在途表接过同一个等待承诺。
    const row = inflight.get(id)
    if (row && row.by === instanceId) inflight.set(id, { ...row, promise })
  }

  function closeGate(sessionId) {
    const id = String(sessionId ?? '')
    const gate = gates.get(id)
    if (!gate) return
    gates.delete(id)
    try { gate.release() } catch { /* 忽略 */ }
  }

  /** 等这一趟真正结束。超时只用于醒来复查，绝不能到时直接放行。 */
  async function waitForCompression(sessionId) {
    const id = String(sessionId ?? '')
    while (id !== '' && isBusy(id) && (!disposed || replaced)) {
      const row = inflight.get(id)
      const promise = gates.get(id)?.promise ?? row?.promise ?? null
      let timer = null
      const pause = new Promise((resolve) => {
        timer = setTimeout(resolve, promise ? 600000 : 250)
        timer.unref?.()
      })
      try {
        if (promise) await Promise.race([promise, pause])
        else await pause
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  const svc = (name) => { try { return ctx.get?.(name) ?? null } catch { return null } }
  const persist = () => { try { saveState(state) } catch (e) { log('SAVE_FAIL', String((e && e.message) || e)) } }

  /**
   * 登记"这条会话有东西可以瘦身"。
   *
   * 压缩时**不碰文件**——只记一笔，等下次启动、会话还没被打开的时候再去改。
   * 会话活着的时候改日志会跟宿主内存里的序号/表面分家，重启必判损坏（实测三条会话）。
   */
  function markSlimPending(sessionId) {
    try {
      if (!state.pendingSlim || typeof state.pendingSlim !== 'object' || Array.isArray(state.pendingSlim)) state.pendingSlim = {}
      state.pendingSlim[String(sessionId)] = { at: Date.now(), build: BUILD, attempts: 0 }
      log('SLIM_PENDING', `session=${String(sessionId)} 下次启动时瘦身`)
    } catch (e) { log('SLIM_PENDING_FAIL', String((e && e.message) || e)) }
  }

  const cur = () => {
    const s = state.settings || {}
    return {
      triggerRatio: clampInt(s.triggerRatio ?? DEFAULTS.triggerRatio, LIMITS.triggerRatio),
      maxBlockChars: clampInt(s.maxBlockChars ?? DEFAULTS.maxBlockChars, LIMITS.maxBlockChars),
      recentRounds: clampInt(s.recentRounds ?? DEFAULTS.recentRounds, LIMITS.recentRounds),
      recentCharsPerRound: clampInt(s.recentCharsPerRound ?? DEFAULTS.recentCharsPerRound, LIMITS.recentCharsPerRound),
      provider: s.provider ?? DEFAULTS.provider,
      model: s.model ?? DEFAULTS.model,
      prompt: s.prompt ?? DEFAULTS.prompt,
      injectPrompt: s.injectPrompt ?? DEFAULTS.injectPrompt,
      tag: s.tag ?? DEFAULTS.tag,
    }
  }

  const estTokens = (text) => (typeof text === 'string' ? Math.ceil(text.length * 0.95) : 0)

  /** 这个会话当前模型的上下文窗口；宿主没给就是 null（绝不当成 0）。 */
  function contextWindowOf(session) {
    try {
      const info = session?.requestContext?.()
      const size = Number(info && info.contextWindow)
      if (Number.isFinite(size) && size > 0) return size
    } catch (e) { log('CTXWINDOW_FAIL', String((e && e.message) || e)) }
    return null
  }

  /**
   * 实际触发线 = 上下文窗口 × 百分比。
   * 只认窗口比例这一种模式（固定 token 那条已按主人要求去掉）。
   * 读不到窗口就返回 null —— 调用方负责跳过并留一行日志，绝不拿一个瞎编的数去压。
   * 这样和输入框下面那个百分比同源：窗口一样、用的也是同一份用量口径。
   */
  function effectiveLine(session) {
    const size = contextWindowOf(session)
    if (size === null) return { line: null, window: null, ratio: cur().triggerRatio }
    const ratio = cur().triggerRatio
    return { line: triggerLineFor(size, ratio), window: size, ratio }
  }

  // ── 启动清扫：抹僵尸快照、删空记录、日志截断 ────────────────
  try {
    if (trimLog(200 * 1024)) log('LOG_TRIM', '日志超过上限，保留最后一半')
    // 旧版本每压一次会留一个 recent-<会话>.txt，现已废弃：启动时顺手清掉
    try {
      for (const name of readdirSync(dataRoot())) {
        if (!name.startsWith('recent-') || !name.endsWith('.txt')) continue
        try { unlinkSync(join(dataRoot(), name)) } catch { /* 忽略 */ }
      }
    } catch { /* 目录还没有就算了 */ }
    // 旧版本留下的空 backups 目录顺手收掉；rmdir 只对空目录生效，有文件就绝不动。
    try { rmdirSync(join(dataRoot(), 'backups')); log('BACKUPS_DIR_REMOVED', '空的 backups 目录已移除') } catch { /* 不存在或非空都不动 */ }
    let dropped = 0
    let cleaned = 0
    for (const id of Object.keys(state.roots)) {
      const r = state.roots[id]
      if (r && typeof r.chain === 'string' && r.chain !== '') {
        r.chain = ''
        cleaned += 1
      }
      if (r && r.recentPending !== true && typeof r.recent === 'string' && r.recent !== '') {
        r.recent = ''
        cleaned += 1
      }
      if (r && r.recentPending === true) {
        const at = Number(r.recentAt ?? 0)
        if (at > 0 && Date.now() - at > 2 * 60 * 60 * 1000) {
          r.recent = ''
          r.recentPending = false
          cleaned += 1
        }
      }
      const hasRecent = typeof r?.recent === 'string' && r.recent.trim() !== ''
      if (r?.enabled === true || hasRecent) {
        // 会话文件已经没了（删掉、重建、换了工作区）⇒ 这条记录的锚点再也没人能打开，
        // 留着只会在状态接口和开机瘦身候选里当噪声。直接摘掉，记一行日志。
        const file = sessionFilePath(id)
        if (!file || !existsSync(file)) {
          delete state.roots[id]
          dropped += 1
          continue
        }
        continue
      }
      delete state.roots[id]
      dropped += 1
    }
    // 设置里已经删掉的两个键（固定 token 模式那套）顺手清掉，别在新版本里当幽灵字段。
    if (state.settings && typeof state.settings === 'object') {
      for (const key of ['triggerMode', 'triggerTokens']) {
        if (key in state.settings) { delete state.settings[key]; cleaned += 1 }
      }
    }
    if (dropped > 0 || cleaned > 0) {
      saveState(state)
      log('STATE_PRUNE', `抹掉 ${cleaned} 份旧摘要副本，清掉 ${dropped} 条空记录`)
    }
  } catch { /* 清扫失败不影响功能 */ }

  log('MOUNT', `build=${BUILD} writer=${writer ? 'ok' : 'missing'} trigger=${cur().triggerRatio}% 窗口`)

  /**
   * 关掉官方压缩的「自动压力压缩」，只留手动 /compact。
   *
   * 为什么必须改配置、不能拦：官方 auto 挂在我们同一条 agent/pre-step waterfall 上，
   * 没有"只跳过它一个"的钩子；能做干净的地方只有它自己的配置项。
   * `auto: false` 关掉的只是"到某个阈值自己压"，`compactNow()`（我们点确定时手动调）
   * 完全不受影响，`/compact` 也照旧可用。
   *
   * 全自动：开插件就接管，不需要主人下命令；插件卸载时再自动放回原值。
   * 靠 `state.officialAutoOriginal` 记住接管前的原配置，`state.officialAutoCleared`
   * 只用来避免重复改写。
   */
  /**
   * 找出所有"带官方压缩"的预设行。
   *
   * 实测坑：配置里 entry.id 是 `include:preset-cordis`，patchId 才是 `preset-cordis`，
   * 只按其中一个匹配会对不上。而且这份配置里有六个预设都挂了 compaction 组，
   * 只改默认那个的话，换预设照样会被官方自动压一次。
   */
  async function officialAutoRows() {
    const editor = svc('configEditor')
    if (!editor || typeof editor.edit !== 'function' || typeof editor.configuration !== 'function') return []
    const rows = editor.configuration() || []
    const out = []
    for (const item of rows) {
      const entry = item && item.entry
      if (!entry) continue
      const id = String(entry.id ?? entry.options?.id ?? '')
      const patchId = String(entry.patchId ?? entry.options?.patchId ?? item.patchId ?? '')
      if (!/preset/i.test(id) && !/preset/i.test(patchId)) continue
      if (currentBasicConfig(item) === null) continue
      out.push({ editor, row: item, label: patchId || id })
    }
    return out
  }

  /** 读当前预设里 compaction-basic 的配置（有效值）。 */
  function currentBasicConfig(row) {
    const effective = { ...(row.inherited || {}), ...(row.override || {}) }
    const plugins = Array.isArray(effective.plugins) ? effective.plugins : []
    const group = plugins.find((p) => p && p.id === 'compaction')
    const inner = group && Array.isArray(group.config) ? group.config : []
    const basic = inner.find((p) => p && p.id === 'compaction-basic')
    return basic ? (basic.config && typeof basic.config === 'object' ? basic.config : {}) : null
  }

  /** 把一行预设里的 compaction-basic 配置改成 nextConfig（深拷贝进去）。 */
  function rewriteBasicConfig(editor, row, nextConfig) {
    return editor.edit(row.entry, (current) => {
      const next = JSON.parse(JSON.stringify(current ?? {}))
      const list = Array.isArray(next.plugins) ? next.plugins : []
      const g = list.find((p) => p && p.id === 'compaction')
      if (!g) throw new Error('预设里找不到 compaction 组')
      if (!Array.isArray(g.config)) throw new Error('compaction 组没有 config 数组')
      const b = g.config.find((p) => p && p.id === 'compaction-basic')
      if (!b) throw new Error('compaction 组里找不到 compaction-basic')
      b.config = JSON.parse(JSON.stringify(nextConfig))
      return next
    })
  }

  async function disableOfficialAuto() {
    const targets = await officialAutoRows()
    if (targets.length === 0) {
      log('OFFICIAL_AUTO_SKIP', '没有找到挂着官方压缩的预设，跳过（不影响手动回退）')
      return
    }
    const originals = state.officialAutoOriginal && typeof state.officialAutoOriginal === 'object'
      ? { ...state.officialAutoOriginal }
      : {}
    let changed = 0
    for (const target of targets) {
      const before = currentBasicConfig(target.row)
      if (before === null) continue
      if (before.auto === false) {
        if (!originals[target.label]) originals[target.label] = JSON.parse(JSON.stringify(before))
        continue
      }
      if (!originals[target.label]) originals[target.label] = JSON.parse(JSON.stringify(before))
      await rewriteBasicConfig(target.editor, target.row, { ...before, auto: false })
      changed += 1
    }
    state.officialAutoOriginal = originals
    if (changed === 0) {
      log('OFFICIAL_AUTO_ALREADY_OFF', `全部 ${targets.length} 个预设的官方自动压缩本来就是关的`)
      return
    }
    state.officialAutoCleared = true
    persist()
    log('OFFICIAL_AUTO_OFF', `已自动关掉 ${changed}/${targets.length} 个预设的官方压力压缩（手动 /compact 与回退按钮仍可用）`)
  }

  /** 卸载时把原值放回去：插件不在了，就不该继续替主人改配置。 */
  async function restoreOfficialAuto() {
    if (state.officialAutoCleared !== true) return
    const originals = state.officialAutoOriginal
    if (!originals || typeof originals !== 'object' || Object.keys(originals).length === 0) {
      log('OFFICIAL_AUTO_RESTORE_SKIP', '没有记下原配置，不改')
      return
    }
    const targets = await officialAutoRows()
    let restored = 0
    let failed = 0
    for (const target of targets) {
      const original = originals[target.label]
      if (!original) continue
      try {
        await rewriteBasicConfig(target.editor, target.row, original)
        restored += 1
      } catch (e) {
        failed += 1
        log('OFFICIAL_AUTO_RESTORE_FAIL', `${target.label} ${String((e && e.message) || e)}`)
      }
    }
    // 有失败就保留原值和待恢复标记，下次挂载还能接着修，不把失败假装成完成。
    if (failed === 0) {
      state.officialAutoCleared = false
      state.officialAutoOriginal = null
    }
    persist()
    log('OFFICIAL_AUTO_RESTORED', `插件卸载，已恢复 ${restored} 个预设的官方自动压缩${failed > 0 ? `，${failed} 个待重试` : ''}`)
  }

  let officialAutoDone = false
  let officialAutoRunning = false
  const ensureOfficialAuto = () => {
    if (officialAutoDone || officialAutoRunning || disposed) return
    officialAutoRunning = true
    void disableOfficialAuto()
      .then(() => { officialAutoDone = true })
      .catch((e) => {
        const message = String((e && e.message) || e)
        if (/HMR transactions cannot be nested/i.test(message)) {
          // 热重载里 apply 创建的定时器继承了 HMR 的 AsyncLocalStorage 上下文，
          // 在这里（定时器里）永远算“嵌套”。留着 done=false，等下一次 HTTP
          // 状态轮询在干净的请求上下文里再补关。
          log('OFFICIAL_AUTO_DEFER', '撞上热重载事务，等下一次状态轮询再关官方自动压缩')
          return
        }
        officialAutoDone = true
        log('OFFICIAL_AUTO_FAIL', String((e && e.stack) || e))
      })
      .finally(() => { officialAutoRunning = false })
  }
  try {
    // 挂载后立刻排一拍：不等主人做任何事。
    officialAutoTimer = setTimeout(() => {
      officialAutoTimer = null
      ensureOfficialAuto()
    }, 1200)
  } catch (e) { log('OFFICIAL_AUTO_ARM_FAIL', String((e && e.message) || e)) }

  // ── 启动前瘦身：把上次压缩留下的、已经不参与上下文的正文换成占位 ──────
  // 必须在会话被打开之前跑；跑的时候再判一次"这条会话现在开着没有"，开着就跳过。
  try {
    setTimeout(() => {
      let sessions = null
      try { sessions = ctx.get?.('sessions') ?? null } catch { sessions = null }
      void runBootSlim({
        state,
        persist,
        log,
        sessions,
        sessionFilePath: (id) => sessionFilePath(id),
      }).catch((e) => log('SLIM_BOOT_CRASH', String((e && e.stack) || e)))
    }, 300)
  } catch (e) { log('SLIM_BOOT_ARM_FAIL', String((e && e.message) || e)) }

  // ── 基础读取 ────────────────────────────────────────────
  function eventsOf(session) {
    try {
      if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() || []
    } catch (e) { log('EVENTS_FAIL', String((e && e.message) || e)) }
    return Array.isArray(session.events) ? session.events : []
  }

  function messageOf(session, event) {
    try { return session.deriveEventMessage?.(event) ?? null } catch { return null }
  }

  function surfaceSeqs(session) {
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    return nodes.map((seq) => Number(seq))
  }

  function seqOfMessage(session, messageId) {
    const want = String(messageId ?? '')
    if (!session || want === '') return null
    const events = eventsOf(session)
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const msg = messageOf(session, events[i])
      if (msg && String(msg.id ?? '') === want) return Number(events[i].seq)
    }
    return null
  }

  /** /state 里最多带多少条"锚点之后的 id"（避免快照过大）。 */
  const AFTER_IDS_MAX = 200

  /**
   * 锚点之后那些消息的 id（客户端据此判断按钮该不该出现），以及最新一条助手回复的 id。
   * 一遍建映射、一遍扫表面，并按"事件数+表面数+锚点"缓存——别退回 O(n²)。
   */
  const idsCache = new WeakMap()
  function idsAfterAnchor(session, anchorSeq) {
    const seqs = surfaceSeqs(session)
    const events = eventsOf(session)
    const sig = `${events.length}:${seqs.length}:${Number(anchorSeq)}`
    const hit = idsCache.get(session)
    if (hit && hit.sig === sig) return hit.value

    const idBySeq = new Map()
    for (const ev of events) {
      const seq = Number(ev?.seq)
      if (!Number.isSafeInteger(seq) || idBySeq.has(seq)) continue
      const msg = messageOf(session, ev)
      const id = msg && msg.id !== undefined ? String(msg.id) : ''
      if (id !== '') idBySeq.set(seq, id)
    }

    const afterIds = []
    let seen = false
    for (const seq of seqs) {
      if (!seen) {
        if (seq === Number(anchorSeq)) seen = true
        continue
      }
      const id = idBySeq.get(seq)
      if (id) afterIds.push(id)
    }

    const surfaceSet = new Set(seqs)
    let tailMessageId = ''
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (String(ev?.type ?? '') !== 'assistant/message') continue
      if (surfaceSet.size > 0 && !surfaceSet.has(Number(ev.seq))) continue
      const msg = messageOf(session, ev)
      const id = msg && msg.id !== undefined ? String(msg.id) : ''
      if (id !== '') { tailMessageId = id; break }
    }

    const value = {
      afterIds: afterIds.length > AFTER_IDS_MAX ? afterIds.slice(-AFTER_IDS_MAX) : afterIds,
      tailMessageId,
    }
    idsCache.set(session, { sig, value })
    return value
  }

  /** 我们自己写进去的脚手架事件（记账段 / 记忆载体），不算真实消息。 */
  function isOurScaffold(event) {
    if (!event) return false
    if (String(event.type ?? '') === 'compaction/prune') return true
    const src = event.data && event.data.source
    return !!(event.type === 'user/message' && src && src.kind === 'model')
  }

  /**
   * 锚点之后、还没被换掉的表面节点 → 一个合法的 span。
   * shadowedSeqs 必须是「位置连续段」，首尾分别是 start/end。
   */
  function tailSpanAfter(session, cursorSeq) {
    const seqs = surfaceSeqs(session)
    if (seqs.length === 0) return null
    const at = seqs.indexOf(Number(cursorSeq))
    const slice = at >= 0 ? seqs.slice(at + 1) : seqs.filter((seq) => seq > Number(cursorSeq))
    if (slice.length === 0) return null
    return { start: slice[0], end: slice[slice.length - 1], shadowedSeqs: slice }
  }

  /**
   * 把取材分成「上一版记忆」和「本轮真实对话」。
   *
   * 我们自己的载体在日志里是 role=user / source=model。直接 flatten 会把它写成
   * 「对方：……」，模型就把自己的旧总结误当成他的原话。这里单独抽出来交给 prevBlock；
   * 原文搬运模式则用 rawText 把旧记忆和新对话按原顺序合回去。
   */
  function materialOf(session, seqs) {
    const bySeq = new Map()
    for (const ev of eventsOf(session)) {
      if (ev && Number.isSafeInteger(Number(ev.seq))) bySeq.set(Number(ev.seq), ev)
    }
    const conversation = []
    const memory = []
    const raw = []
    for (const seq of seqs) {
      const ev = bySeq.get(Number(seq))
      if (!ev || String(ev.type ?? '') === 'compaction/prune') continue
      const msg = messageOf(session, ev)
      if (!msg) continue
      const kind = classifyEventKind(ev)
      if (kind === 'skip') continue
      if (kind === 'scaffold') {
        const block = memoryPayload(plainTextOf(msg), cur().tag)
        if (block === '') continue
        memory.push(block)
        raw.push(`【此前的记忆摘要】\n${block}`)
        continue
      }
      // 官方 /compact 留下的检查点：它是官方摘要，不是对方原话，也不是我们的脚手架。
      // 单独当"前情记忆"处理，免得被 flatten 成「对方：……」，模型会以为他说过这段。
      if (kind === 'official-checkpoint') {
        const block = plainTextOf(msg).trim()
        if (block === '') continue
        memory.push(block)
        raw.push(`【官方压缩摘要】\n${block}`)
        continue
      }
      const flat = flattenMessages([msg])
      if (flat.trim() === '') continue
      conversation.push(flat)
      raw.push(flat)
    }
    return {
      text: conversation.join('\n\n'),
      prevBlock: memory.join('\n\n'),
      rawText: raw.join('\n\n'),
    }
  }

  /** 锚点那条消息还在对话面上吗？ */
  function anchorStillVisible(root) {
    try {
      const session = svc('sessions')?.get?.(root.rootId)
      if (!session) return true
      const seqs = surfaceSeqs(session)
      if (seqs.length === 0) return true
      return seqs.indexOf(Number(root.anchorSeq)) >= 0
    } catch {
      return true
    }
  }

  /** 锚点被别的操作遮蔽了 → 直接关掉继承（返回是否刚关掉）。 */
  function dropIfAnchorGone(root) {
    if (anchorStillVisible(root)) return false
    root.enabled = false
    persist()
    log('ANCHOR_GONE', `session=${root.rootId} 锚点 ${root.anchorSeq} 已不在对话面上，自动关闭继承`)
    return true
  }

  /** 宿主每轮追加上来的运行环境快照：属于系统话，不是人设样本。 */
  function isRuntimeBlock(text) {
    return /^Current runtime context\./i.test(String(text ?? '').trim())
  }

  function plainTextOf(message) {
    const blocks = Array.isArray(message?.content) ? message.content : []
    const parts = []
    for (const block of blocks) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join('')
  }

  function normText(text) {
    return String(text ?? '').replace(/\s+/g, '')
  }

  /** 截断尽量落在句读上，别把半句话塞给模型。 */
  function clipAtSentence(text, max) {
    if (typeof text !== 'string' || text === '') return ''
    if (!Number.isFinite(max) || max <= 0) return ''
    if (text.length <= max) return text
    const head = text.slice(0, max)
    let cut = -1
    for (const mark of ['。', '！', '？', '!', '?', '\n', '；', ';', '…']) {
      const at = head.lastIndexOf(mark)
      if (at > cut) cut = at
    }
    if (cut >= Math.floor(max * 0.5)) return `${head.slice(0, cut + 1)}…`
    return `${head}…`
  }

  /**
   * 本会话的「出生时间」（会话头事件的 createdAt）。
   *
   * 为什么需要：从别的会话派生出来的会话（fork/复制历史）日志里会抄着父会话的旧事件，
   * 时间戳还是父会话那会儿的。取材时把它们当成本会话的「近期对话」，就会看着像
   * 两个会话的对话混在一起。拿创建时间当界线，旧事件自然被排除。
   * 取不到就返回 0（等于不过滤，宁可照旧也别把功能卡死）。
   */
  function sessionStartedAt(session) {
    try {
      for (const ev of eventsOf(session)) {
        if (String(ev?.type ?? '') === 'session' && Number.isFinite(Number(ev.createdAt))) {
          return Number(ev.createdAt)
        }
      }
    } catch { /* 取不到就算了 */ }
    return 0
  }

  /**
   * 取「最近 N 轮对话的正文」快照，给注入用。
   * 这些消息很快就要被撤回、面上不再有，只能现在存一份。
   * 规则：每轮正文截到 500 字，合计最多 N×500 字；一轮 = 一条真实用户输入 + 它后面的产出。
   */
  function recentRoundsOf(session, seqs, { rounds = 5, perRound = 500, total = null } = {}) {
    const cap = total === null ? Math.max(0, Math.floor(rounds) * perRound) : total
    const bornAt = sessionStartedAt(session)
    try {
      const bySeq = new Map()
      for (const ev of eventsOf(session)) {
        if (ev && Number.isSafeInteger(Number(ev.seq))) bySeq.set(Number(ev.seq), ev)
      }
      const buckets = []
      let current = null
      let skippedForeign = 0
      for (const seq of seqs) {
        const ev = bySeq.get(Number(seq))
        if (!ev || isOurScaffold(ev)) continue
        // 派生会话里抄来的旧事件（时间早于本会话创建）不算「本会话的近期对话」
        if (bornAt > 0 && Number.isFinite(Number(ev.time)) && Number(ev.time) < bornAt) { skippedForeign += 1; continue }
        if (ev.type === 'user/message' && ((ev.data && ev.data.source && ev.data.source.kind) || '') !== 'user') continue
        const startsRound = ev.type === 'user/message' && ev.data != null && ev.data.source != null && ev.data.source.kind === 'user'
        if (current === null || startsRound) {
          current = []
          buckets.push(current)
        }
        const msg = messageOf(session, ev)
        if (msg && isRuntimeBlock(plainTextOf(msg))) continue
        if (msg) current.push(msg)
      }

      const texts = []
      for (const parts of buckets) {
        const text = flattenMessages(parts, { tools: false, compact: true }).trim()
        if (text === '') continue
        texts.push(clipAtSentence(text, perRound))
      }

      const picked = texts.slice(Math.max(0, texts.length - rounds))
      const out = []
      let used = 0
      for (const text of picked) {
        if (used >= cap) break
        const piece = clipAtSentence(text, cap - used)
        out.push(piece)
        used += piece.length
      }
      // 轮与轮之间空一行：太密了看不清谁跟谁是一轮
      if (skippedForeign > 0) {
        log('RECENT_SKIP_FOREIGN', `跳过 ${skippedForeign} 条派生会话带来的旧事件（时间早于本会话创建，bornAt=${bornAt}）`)
      }
      return out.join('\n\n')
    } catch (e) {
      log('RECENT_FAIL', (e && e.stack) || String(e))
      return ''
    }
  }

  function routeOf(session) {
    const s = cur()
    if (s.provider && s.model) return { provider: s.provider, model: s.model }
    try {
      const h = session?.requestHeader?.()
      const cfg = h && h.config
      if (cfg && cfg.provider && cfg.model) return { provider: cfg.provider, model: cfg.model }
    } catch { /* 用默认 */ }
    try {
      const sel = svc('agentDefaultModel')?.currentSelection?.()
      if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model }
    } catch { /* 认命 */ }
    return null
  }

  /**
   * 当前用量（token）。
   * 优先 `measure().totalTokens`——输入框下面那个百分比就是拿它除以窗口算的，
   * 用同一份口径，设置里写 70% 触发，界面上就是到 70% 那一下压。
   * 拿不到 measure 才退回 contextPressure 的 pressureTokens（供应商上报的提示词大小）。
   */
  function pressureOf(session) {
    const meter = svc('tokenMeter')
    if (!meter || !session) return null
    try {
      const m = meter.measure?.(session)
      if (m && typeof m.totalTokens === 'number') return m.totalTokens
    } catch (e) { log('METER_FAIL', String((e && e.message) || e)) }
    try {
      const p = meter.contextPressure?.(session)
      if (p && typeof p.pressureTokens === 'number') return p.pressureTokens
    } catch (e) { log('METER_FAIL', String((e && e.message) || e)) }
    return null
  }

  function writeCarrier(session, target, body) {
    return writer.writeMarker(session, target, {
      op: 'recall',
      targetSeq: target.start,
      originalText: '',
      content: [{ type: 'text', text: body }],
      // 用户点「继承」就是显式发起：放行大幅遮蔽的业务闸
      explicitUserTarget: true,
      userInitiated: true,
    })
  }

  /**
   * 找官方压缩服务。
   *
   * 为什么不能只 `ctx.get('compaction')`：agent 预设（这里就是 cordis 预设）把
   * compaction 用 `isolate` 圈在自己那层上下文里，profile 顶层根本看不见它——
   * 但会话里 `/compact` 一直是可用的。官方为这种情况给了 `agentPresets.serviceFor`，
   * 从 agent 自己的 ctx 里取隔离服务；拿到的实例就是 `/compact` 命令用的同一个。
   */
  function officialCompactOf(sessionId) {
    try {
      const direct = svc('compaction')
      if (direct && typeof direct.compactNow === 'function') return { service: direct, via: 'profile' }
    } catch { /* 落到预设层再找 */ }
    try {
      const agent = svc('agents')?.get?.(String(sessionId ?? ''))
      if (agent) {
        const scoped = svc('agentPresets')?.serviceFor?.(agent, 'compaction')
        if (scoped && typeof scoped.compactNow === 'function') return { service: scoped, via: 'preset' }
      }
    } catch { /* 拿不到就是没有 */ }
    return { service: null, via: '' }
  }

  /**
   * 压缩失败 → 挂一张「要不要退回官方 /compact」的牌，等主人点。
   *
   * 只记在状态里，不写会话日志：它还没发生，写进去就是脏数据。
   * 客户端下轮轮询看到这张牌就弹窗，点确定走 /fallback confirm，点取消清牌并跳过本轮。
   */
  function offerFallback(root, kind, error) {
    try {
      const message = String((error && error.message) || error || '未知错误').slice(0, 300)
      const found = officialCompactOf(root.rootId)
      const official = found.service !== null
      root.fallbackOffer = { at: Date.now(), kind: String(kind), message, official, via: found.via }
      persist()
      log('FALLBACK_OFFER', `root=${root.rootId} kind=${kind} official=${official}${found.via ? `(${found.via})` : ''} message=${message.slice(0, 120)}`)
    } catch (e) {
      log('FALLBACK_OFFER_FAIL', String((e && e.message) || e))
    }
  }

  function clearFallback(root) {
    try {
      if (!root || !root.fallbackOffer) return
      root.fallbackOffer = null
      persist()
    } catch { /* 忽略 */ }
  }

  /**
   * 退回官方 /compact。
   *
   * 官方那条路和我们同源：都是 append `compaction/prune`（或 compaction/*）+ 一条带
   * `surfaceOp:{op:'replace'}` 的 user/message 换掉一段表面节点，日志只增不减。
   * 所以它不会把会话写坏；真正的副作用是它按自己的策略选范围，可能把锚点或我们的
   * 记忆载体一起并进官方摘要 —— 那时锚点不在面上，按既有规则自动关掉接管即可。
   */
  async function runOfficialCompact(root) {
    if (isBusy(root.rootId)) return { ok: false, error: '正在压缩，等这一趟走完再试' }
    const session = svc('sessions')?.get?.(root.rootId)
    if (!session) return { ok: false, error: '这个会话现在没活着' }
    const agent = svc('agents')?.get?.(root.rootId)
    if (!agent) return { ok: false, error: '这个会话没有活着的 agent，官方压缩要在轮次之间跑' }
    const found = officialCompactOf(root.rootId)
    const compaction = found.service
    if (!compaction) return { ok: false, error: '这个会话的预设里没有装配官方压缩，/compact 用不了' }

    claimBusy(root.rootId)
    try {
      const controller = new AbortController()
      const result = await compaction.compactNow(agent, controller.signal)
      root.fallbackOffer = null
      root.holdAuto = false
      // 官方换过表面：我们的记忆和"近期对话"已经不再对应新表面，清掉免得下一次注入错位
      root.recent = ''
      root.recentPending = false
      if (result === null) {
        persist()
        log('FALLBACK_COMPACT_NONE', `root=${root.rootId} 官方判定没有可压缩的历史`)
        return { ok: true, action: 'confirm', compacted: 0, tokens: 0, message: '官方也没有可压缩的历史' }
      }
      const shadowed = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0
      const tokens = Number(result.shadowedTokenCount) || 0
      const stillThere = !dropIfAnchorGone(root)
      if (stillThere) {
        const after = tailSpanAfter(session, Number(root.anchorSeq) || 0)
        root.cursorSeq = after ? Number(after.start) : (Number(root.anchorSeq) || 0)
      }
      persist()
      log('FALLBACK_COMPACT_OK', `root=${root.rootId} via=${found.via} shadowed=${shadowed} tokens=${tokens} anchorAlive=${stillThere}`)
      return { ok: true, action: 'confirm', compacted: shadowed, tokens, anchorAlive: stillThere, via: found.via }
    } catch (e) {
      const message = String((e && e.message) || e)
      const code = String((e && e.code) || '')
      log('FALLBACK_COMPACT_FAIL', `root=${root.rootId} code=${code} ${message}`)
      // 这里**不**清掉提示牌：客户端拿到失败会自己恢复按钮并把原因写在卡片上，
      // 主人看完点「取消」才收。要是这里清了，下一轮轮询会把卡片直接关掉，
      // 错误原因只闪一下——比不清更糟。
      const human = code === 'busy'
        ? '官方压缩正忙（这台进程里已经有一次压缩在跑），等它结束再试'
        : code === 'summary'
          ? '官方压缩没能生成可用摘要，这次尝试已记进会话日志'
          : code === 'changed'
            ? '官方选中的历史在替换前变了，这次尝试已记进会话日志'
            : code === 'cancelled'
              ? '官方压缩被取消'
              : message
      return { ok: false, error: human, code }
    } finally {
      releaseBusy(root.rootId)
    }
  }

  // ── 到线自动压：锚点之后整段 ──────────────────────────────
  async function compressOnce(sessionId) {
    const root = rootOf(state, sessionId)
    if (!root || !root.enabled) return { ok: false, error: '这条会话没有在继承' }
    if (isBusy(root.rootId)) return { ok: false, error: '正在压，别催' }
    if (!writer) return { ok: false, error: '写入器没装配，没法撤回' }

    const session = svc('sessions')?.get?.(root.rootId)
    if (!session) return { ok: false, error: '这个会话现在没活着' }

    const anchorSeq = Number.isFinite(Number(root.anchorSeq)) ? Number(root.anchorSeq) : 0
    // 每次都以锚点为起点：上一次注入的记忆块也要一起撤回（内容已并进这次的输入）
    const span = tailSpanAfter(session, anchorSeq)
    if (!span) return { ok: false, error: '锚点之后没有内容可压' }

    const llm = svc('llm')
    if (!llm) return { ok: false, error: '没有模型服务' }
    const route = routeOf(session)
    if (!route) return { ok: false, error: '拿不到可用的模型路由，先去会话里选一个模型' }

    claimBusy(root.rootId)
    openGate(root.rootId)
    try {
      const material = materialOf(session, span.shadowedSeqs)
      if (material.text.trim() === '') {
        log('COMPRESS_EMPTY', `root=${root.rootId} span=${span.start}..${span.end}`)
        return { ok: false, error: '锚点之后没有新对话可压' }
      }

      log('COMPRESS_START', `root=${root.rootId} span=${span.start}..${span.end} nodes=${span.shadowedSeqs.length} chars=${material.text.length} prevChars=${material.prevBlock.length} model=${route.provider}/${route.model}`)

      const block = await compressBlock(llm, {
        provider: route.provider,
        model: route.model,
        prompt: cur().prompt,
        prevBlock: material.prevBlock,
        text: material.text,
        maxChars: cur().maxBlockChars,
        maxInputChars: DEFAULT_MAX_INPUT_CHARS,
        onProgress: (p) => {
          if (p.phase === 'part') {
            log('COMPRESS_PART', `root=${root.rootId} ${p.part}/${p.parts} 输入=${p.inputChars} 输出=${p.outputChars}`)
            root.progress = { part: p.part, parts: p.parts, at: Date.now() }
          }
          if (p.phase === 'retry') log('COMPRESS_RETRY_MODEL', `root=${root.rootId} ${p.part}/${p.parts} ${p.error}`)
        },
      })

      // 压缩期间你可能又发了消息：只撤「开始那一刻」的快照，后来的一律不动
      const after = tailSpanAfter(session, anchorSeq)
      const newcomers = after ? Math.max(0, after.shadowedSeqs.length - span.shadowedSeqs.length) : 0

      // 只能整段换：block 已把上一版记忆并进去。若退回只撤新对话，旧载体还在，
      // 新载体又带着同一份旧记忆，表面会留下双份并在下一轮继续放大。
      // 写失败就走统一失败处理，原文仍然保留，绝不制造重复记忆。
      const carrier = await writeCarrier(session, span, `${cur().tag}\n${block}`)
      const used = span

      if (newcomers > 0) log('COMPRESS_NEWCOMERS', `root=${root.rootId} 压缩期间新增 ${newcomers} 个节点，一律不撤`)

      const recent = recentRoundsOf(session, used.shadowedSeqs, { rounds: cur().recentRounds, perRound: cur().recentCharsPerRound })

      root.chain = ''
      root.recent = recent
      root.recentPending = true
      root.recentAt = Date.now()
      root.cursorSeq = Number(carrier && carrier.seq !== undefined ? carrier.seq : used.end)
      root.lastCompressedAt = Date.now()
      root.compressions = (root.compressions || 0) + 1
      // 这一次成功了：上一轮失败留下的弹窗和"本轮跳过"标记都要清掉，
      // 否则客户端会一直弹着一张已经过期的失败卡片。
      root.fallbackOffer = null
      root.holdAuto = false
      // 到线自动压这条一定调了模型：记时间戳，客户端据此弹那条 5 秒提示
      root.lastModelCompressAt = root.lastCompressedAt
      markSlimPending(root.rootId)
      persist()

      log('COMPRESS_DONE', `root=${root.rootId} blockChars=${block.length} 撤回 ${used.shadowedSeqs.length} 节点 recentChars=${recent.length} cursor=${root.cursorSeq}`)
      return { ok: true, blockChars: block.length, removedNodes: used.shadowedSeqs.length, cursorSeq: root.cursorSeq }
    } catch (e) {
      log('COMPRESS_FAIL', (e && e.stack) || String(e))
      offerFallback(root, 'compress', e)
      return { ok: false, error: String((e && e.message) || e) }
    } finally {
      releaseBusy(root.rootId)
      closeGate(root.rootId)
    }
  }

  // ── d 类按钮：立刻把锚点之后整段收一次 ────────────────────
  async function trimNow(sessionId) {
    const root = rootOf(state, sessionId)
    if (!root || !root.enabled) return { ok: false, error: '这条会话没有在继承' }
    if (isBusy(root.rootId)) return { ok: false, error: '正在压，别催' }
    if (!writer) return { ok: false, error: '写入器没装配，没法撤回' }

    const session = svc('sessions')?.get?.(root.rootId)
    if (!session) return { ok: false, error: '这个会话现在没活着' }

    const anchorSeq = Number.isFinite(Number(root.anchorSeq)) ? Number(root.anchorSeq) : 0
    const all = tailSpanAfter(session, anchorSeq)
    if (!all) return { ok: false, error: '锚点之后没有内容' }

    const bySeq = new Map()
    for (const ev of eventsOf(session)) {
      if (ev && Number.isSafeInteger(Number(ev.seq))) bySeq.set(Number(ev.seq), ev)
    }
    const real = all.shadowedSeqs.filter((seq) => {
      const ev = bySeq.get(Number(seq))
      return ev && !isOurScaffold(ev)
    })
    if (real.length === 0) return { ok: false, error: '锚点之后没有可压的消息' }

    const limit = clampInt(cur().recentRounds, LIMITS.recentRounds)
    if (limit === null || limit <= 0) {
      return { ok: false, error: '设置里的「近期对话条数」是 0，没有可搬可压的内容；先把它调大' }
    }

    // 红色按钮 = 整段收一次；条数只决定用哪种做法：不超过就原样搬，超过就压成摘要
    const useRaw = real.length <= limit
    const span = all
    const llm = svc('llm')

    claimBusy(root.rootId)
    openGate(root.rootId)
    try {
      if (useRaw) {
        const raw = materialOf(session, span.shadowedSeqs).rawText
        if (raw.trim() === '') return { ok: false, error: '这几条里没有文字可搬' }
        log('TRIM_RAW', `root=${root.rootId} 取材=${real.length} 条 chars=${raw.length}（条数以内，原样搬，不调模型）`)
        // 只撤开始那一刻的快照：期间新进来的消息一律不动
        const after = tailSpanAfter(session, anchorSeq)
        const newcomers = after ? Math.max(0, after.shadowedSeqs.length - span.shadowedSeqs.length) : 0
        if (newcomers > 0) log('TRIM_NEWCOMERS', `root=${root.rootId} 期间新增 ${newcomers} 个节点，一律不撤`)
        const carrier = await writeCarrier(session, span, raw)

        root.chain = ''
        root.recent = ''
        root.recentPending = false
        root.cursorSeq = Number(carrier && carrier.seq !== undefined ? carrier.seq : span.end)
        root.lastCompressedAt = Date.now()
        root.compressions = (root.compressions || 0) + 1
        root.fallbackOffer = null
        root.holdAuto = false
        persist()

        log('TRIM_RAW_DONE', `root=${root.rootId} 放入 ${real.length} 条原文 撤回 ${span.shadowedSeqs.length} 节点 chars=${raw.length}`)
        return { ok: true, raw: true, picked: real.length, removedNodes: span.shadowedSeqs.length, chars: raw.length }
      }

      if (!llm) return { ok: false, error: '没有模型服务' }
      const route = routeOf(session)
      if (!route) return { ok: false, error: '拿不到可用的模型路由，先去会话里选一个模型' }

      const material = materialOf(session, span.shadowedSeqs)
      if (material.text.trim() === '') return { ok: false, error: '这几条里没有新对话可压' }

      log('TRIM_START', `root=${root.rootId} span=${span.start}..${span.end} 取材=${real.length} 条 chars=${material.text.length} prevChars=${material.prevBlock.length}`)

      const block = await compressBlock(llm, {
        provider: route.provider,
        model: route.model,
        prompt: cur().prompt,
        prevBlock: material.prevBlock,
        text: material.text,
        maxChars: cur().maxBlockChars,
        maxInputChars: DEFAULT_MAX_INPUT_CHARS,
        onProgress: (p) => {
          if (p.phase === 'part') {
            log('TRIM_PART', `root=${root.rootId} ${p.part}/${p.parts} 输入=${p.inputChars} 输出=${p.outputChars}`)
            root.progress = { part: p.part, parts: p.parts, at: Date.now() }
          }
          if (p.phase === 'retry') log('TRIM_RETRY_MODEL', `root=${root.rootId} ${p.part}/${p.parts} ${p.error}`)
        },
      })

      const late = tailSpanAfter(session, anchorSeq)
      const lateCount = late ? Math.max(0, late.shadowedSeqs.length - span.shadowedSeqs.length) : 0
      if (lateCount > 0) log('TRIM_NEWCOMERS', `root=${root.rootId} 压缩期间新增 ${lateCount} 个节点，一律不撤`)

      const carrier = await writeCarrier(session, span, `${cur().tag}\n${block}`)

      root.chain = ''
      root.recent = recentRoundsOf(session, real, { rounds: cur().recentRounds, perRound: cur().recentCharsPerRound })
      root.recentPending = true
      root.recentAt = Date.now()
      root.cursorSeq = Number(carrier && carrier.seq !== undefined ? carrier.seq : span.end)
      root.lastCompressedAt = Date.now()
      root.compressions = (root.compressions || 0) + 1
      root.lastModelCompressAt = root.lastCompressedAt
      root.fallbackOffer = null
      root.holdAuto = false
      markSlimPending(root.rootId)
      persist()

      log('TRIM_DONE', `root=${root.rootId} blockChars=${block.length} 撤回 ${span.shadowedSeqs.length} 节点 recentChars=${root.recent.length}`)
      return { ok: true, blockChars: block.length, removedNodes: span.shadowedSeqs.length, picked: real.length }
    } catch (e) {
      log('TRIM_FAIL', (e && e.stack) || String(e))
      offerFallback(root, 'trim', e)
      return { ok: false, error: String((e && e.message) || e) }
    } finally {
      releaseBusy(root.rootId)
      closeGate(root.rootId)
    }
  }

  // ── 动作 ────────────────────────────────────────────────
  /**
   * 锚点消息属于第几轮（按 turn/start 计，从 1 开始）。
   * 客户端跳锚点时靠这个数字去认 DOM 那一行：聊天气泡上带着 data-chat-turn，
   * 比"按 key 反查"稳得多（key 是内部结构，换个版本就变）。
   */
  function turnOfSeq(session, seq) {
    try {
      let turn = 0
      const events = eventsOf(session)
      for (const ev of events) {
        if (!ev) continue
        if (ev.type === 'turn/start') turn += 1
        if (Number(ev.seq) === Number(seq)) return turn > 0 ? turn : null
      }
    } catch { /* 算不出就算了 */ }
    return null
  }

  async function attach(sessionId, messageId) {
    const session = svc('sessions')?.get?.(String(sessionId))
    if (!session) return { ok: false, error: '这个会话还没活着，先打开它再点' }

    const existing = rootOf(state, sessionId)
    if (existing && existing.enabled) {
      if (existing.anchorMessageId === String(messageId ?? '')) {
        return { ok: true, rootId: existing.rootId, anchorSeq: existing.anchorSeq, already: true }
      }
      return { ok: false, error: '这条会话的锚点已经立在另一条消息上了，先取消再重立' }
    }

    let anchorSeq = messageId ? seqOfMessage(session, messageId) : null
    if (anchorSeq === null || anchorSeq === undefined) {
      anchorSeq = Math.max(0, Number(session.seq ?? 0) - 1)
      log('ANCHOR_FALLBACK', `session=${sessionId} seq=${anchorSeq}`)
    }
    // 锚点消息已经被官方压缩吞掉 / 不在面上 → 向后落到最近的存活节点
    const seqs = surfaceSeqs(session)
    if (seqs.length > 0 && seqs.indexOf(Number(anchorSeq)) < 0) {
      const next = seqs.find((seq) => seq >= Number(anchorSeq))
      if (next !== undefined) {
        log('ANCHOR_SNAP', `session=${sessionId} ${anchorSeq} → ${next}（原消息已不在对话面上，向后落到最近的存活节点）`)
        anchorSeq = next
      }
    }

    const root = newRoot(sessionId, anchorSeq, messageId)
    root.anchorTurn = turnOfSeq(session, anchorSeq)
    state.roots[String(sessionId)] = root
    persist()
    log('ATTACH', `session=${sessionId} anchor=${anchorSeq} turn=${String(root.anchorTurn ?? '?')} msg=${String(messageId ?? '')}`)
    return { ok: true, rootId: root.rootId, anchorSeq, anchorTurn: root.anchorTurn ?? null }
  }

  async function detach(sessionId) {
    const root = rootOf(state, sessionId)
    if (!root) {
      log('DETACH_MISS', `session=${sessionId} 不在继承里`)
      return { ok: false, error: '这条会话没在继承' }
    }
    if (isBusy(root.rootId)) {
      log('DETACH_BLOCKED', `root=${root.rootId} 正在压缩，拒绝取消`)
      return { ok: false, error: '正在压缩，等这一趟走完再取消' }
    }
    root.enabled = false
    root.recent = ''
    root.recentPending = false
    // 取消继承就把"要不要退回官方压缩"那张牌一起收掉：会话都不归我们管了，
    // 再弹窗问一句没意义，客户端那边也会因为 enabled=false 而没人应答它。
    root.fallbackOffer = null
    root.holdAuto = false
    persist()
    log('DETACH', `root=${root.rootId}`)
    return { ok: true, rootId: root.rootId }
  }

  // ── 钩子①：一轮结束后量一次，到线就压 ────────────────────
  /** 最近活跃的继承会话（pre-step 拿不到 agent 时的兜底，带时间戳防贴错会话）。 */
  let lastActive = { id: '', at: 0 }
  try {
    const offSessionEvent = ctx.on('session/event', (session, event) => {
      try {
        // 0.2.3 起 agent/pre-step 的入参里**没有 agent 了**（只剩 messages/position/signal/
        // modelSelection），拿不到会话 id 就没法找继承记录——注入会因为查不到记录而静默跳过。
        // 所以在这里顺手记下"最近活跃的会话"，pre-step 时用它兜底。
        if (event && (event.type === 'turn/start' || event.type === 'user/message')) {
          const live = String(session?.id ?? '')
          if (live !== '') {
            const liveRoot = rootOf(state, live)
            if (liveRoot) {
              lastActive = { id: live, at: Date.now() }
              // 主人真的又发消息了：上一轮取消留下的"本轮别压"到此作废
              const src = event.type === 'user/message' ? String((event.data && event.data.source && event.data.source.kind) || '') : ''
              if (liveRoot.holdAuto === true && event.type === 'user/message' && src === 'user') {
                liveRoot.holdAuto = false
                persist()
                log('FALLBACK_HOLD_CLEAR', `root=${live} 收到新消息，恢复自动压缩`)
              }
            }
          }
        }
        if (disposed || !event || event.type !== 'turn/end') return
        const sid = String(session?.id ?? '')
        if (sid === '') return
        const root = rootOf(state, sid)
        if (!root || !root.enabled || isBusy(sid)) return
        // 上一轮压缩失败后主人点了取消：这一轮就当他没点手动压缩、也没到线
        if (root.holdAuto === true) return
        if (dropIfAnchorGone(root)) return

        const pressure = pressureOf(session)
        if (pressure === null) return
        const total = pressure + estTokens(root.chain)
        const gate = effectiveLine(session)
        if (gate.line === null) {
          logSkipOnce(`no-window:${sid}`, `TRIGGER_SKIP root=${sid} reason=no-context-window（这段会话拿不到上下文窗口，没法按百分比算线）`)
          return
        }
        if (total < gate.line) return

        const now = Date.now()
        if (root.lastAttemptAt && now - root.lastAttemptAt < 60_000) return
        root.lastAttemptAt = now
        persist()

        log('TRIGGER', `root=${sid} used=${total} line=${gate.line} window=${gate.window} ratio=${gate.ratio}%`)
        setTimeout(() => { compressOnce(sid).catch(() => {}) }, 80)
      } catch (e) {
        log('HOOK_FAIL', (e && e.stack) || String(e))
      }
    })
    if (typeof offSessionEvent === 'function') disposers.push(offSessionEvent)
  } catch (e) {
    log('HOOK_MOUNT_FAIL', String((e && e.message) || e))
  }

  // ── 开分支：新会话要把锚点一起带过去 ──────────────────────
  //
  // 宿主的分支就是把源会话的事件原样复制一份到新会话，事件 id 一个不差；所以"新会话
  // 里有没有我们的锚点消息"这个问题可以直接靠 id 去认，不需要去挂钩子里的 fork。
  function inheritAnchorOnFork(session, attempt = 0) {
    try {
      const id = String(session?.id ?? '')
      if (id === '') return
      if (rootOf(state, id)) return
      const parents = Object.values(state.roots).filter((r) => r && r.anchorMessageId && r.rootId !== id)
      if (parents.length === 0) return

      for (const parent of parents) {
        let seq = null
        try { seq = seqOfMessage(session, parent.anchorMessageId) } catch { seq = null }
        if (seq === null || seq === undefined) continue

        const root = newRoot(id, seq, parent.anchorMessageId)
        // 开关跟着母体走：母体在压就接着压，母体冻着就只把锚点位置带过去
        root.enabled = parent.enabled === true
        // 母体压过的话，锚点那条已经被遮蔽出表面了：向后落到最近的存活节点
        let anchorSeq = seq
        const seqs = surfaceSeqs(session)
        if (seqs.length > 0 && seqs.indexOf(Number(anchorSeq)) < 0) {
          const next = seqs.find((s) => s >= Number(anchorSeq))
          if (next !== undefined) {
            log('FORK_SNAP', `child=${id} ${anchorSeq} → ${next}`)
            anchorSeq = next
          }
        }
        root.anchorSeq = anchorSeq
        root.cursorSeq = anchorSeq
        root.forkedFrom = parent.rootId
        state.roots[id] = root
        persist()
        log('FORK_INHERIT', `child=${id} from=${parent.rootId} anchor=${anchorSeq} msg=${parent.anchorMessageId} enabled=${root.enabled}`)
        return
      }

      if (attempt < 4) setTimeout(() => inheritAnchorOnFork(session, attempt + 1), 400 * (attempt + 1))
    } catch (e) {
      log('FORK_INHERIT_FAIL', (e && e.stack) || String(e))
    }
  }

  try {
    const offCreated = ctx.on('session/created', (session) => {
      try { inheritAnchorOnFork(session, 0) } catch (e) { log('FORK_HOOK_FAIL', String((e && e.message) || e)) }
    })
    if (typeof offCreated === 'function') disposers.push(offCreated)
  } catch (e) {
    log('FORK_HOOK_MOUNT_FAIL', String((e && e.message) || e))
  }

  /** 「这条材料这次为什么不发」只记一次，别每步刷一行。 */
  const skipLogged = new Set()
  const logSkipOnce = (key, line) => {
    if (skipLogged.has(key)) return
    skipLogged.add(key)
    log(line)
  }

  // ── 钩子②：压缩中排队 + 压完之后注入最近 N 轮原文 ──────────
  try {
    /**
     * 从 pre-step 的 agent 上认出「这条请求属于哪个会话」。
     *
     * 老版本 agent.id 就是会话 id，直接用没问题；0.2.3 起 agent 可能换了命名，
     * 所以按优先级取：session.id → sessionId → session.header.id → agent.id。
     * 认错的后果很直接：rootOf 查不到记录，注入这一步就静默跳过（近期对话不见了）。
     */
    const sessionIdOfAgent = (agent) => {
      try {
        const cands = [
          agent?.session?.id,
          agent?.sessionId,
          agent?.session?.header?.id,
          agent?.session?.header?.sessionId,
          agent?.id,
        ]
        for (const c of cands) {
          if (typeof c === 'string' && c !== '') return c
        }
      } catch { /* 认不出就当没有 */ }
      return ''
    }

    const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
      // 0.2.3 起 payload 里没有 agent 了，只能退到"最近活跃会话"（5 分钟内才算，避免贴错会话）。
      const fromPayload = sessionIdOfAgent(payload?.agent)
      const fresh = Date.now() - lastActive.at < 5 * 60 * 1000
      const waitId = fromPayload || (fresh ? lastActive.id : '')

      // 压缩没写完就先等。热重载后本地 gate 可能没了，但进程级在途表仍知道
      // 旧任务尚未结束；只有任务自己的 finally 能放行，dispose 不能提前放人。
      if (waitId && isBusy(waitId)) {
        log('PRE_STEP_WAIT', `session=${waitId} 正在压缩，这条请求排队等着`)
        await waitForCompression(waitId)
        log('PRE_STEP_WAIT_DONE', `session=${waitId}`)
      }

      let decision
      try {
        decision = await next()
      } catch (error) {
        log('PRE_STEP_NEXT_FAIL', String((error && error.message) || error))
        throw error
      }

      try {
        if (disposed || !decision || decision.kind !== 'enter') return decision
        const root = waitId ? rootOf(state, waitId) : null
        if (!root || root.recentPending !== true) return decision
        if (root.enabled !== true) {
          root.recent = ''
          root.recentPending = false
          persist()
          log('INJECT_DROP', `session=${waitId} reason=detached`)
          return decision
        }
        const recent = typeof root.recent === 'string' ? root.recent.trim() : ''
        if (recent === '') return decision

        const messages = Array.isArray(decision.messages) && decision.messages.length > 0
          ? decision.messages
          : (Array.isArray(payload?.messages) ? payload.messages : [])
        if (messages.length === 0) return decision

        // 从尾巴往前找真正属于主人的那条消息。
        // 判据必须看 source.kind：0.2.3 里「运行环境上下文」也是 role=user、内容还很长，
        // 光看文字开头拦不住（实测 target 一直贴在它身上，落盘和模型都看不到我们的前缀）。
        let targetIndex = -1
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const candidate = messages[i]
          if (!candidate || candidate.role !== 'user') continue
          const srcKind = String((candidate.source && candidate.source.kind) || '')
          if (srcKind !== '' && srcKind !== 'user') continue
          const raw = plainTextOf(candidate)
          const flat = normText(raw)
          if (flat === '') continue
          if (flat.startsWith(normText(cur().tag))) continue
          if (isRuntimeBlock(raw)) continue
          targetIndex = i
          break
        }
        if (targetIndex < 0) {
          logSkipOnce(`no-target:${waitId}`, `INJECT_SKIP session=${waitId} reason=no-user-message-to-attach msgs=${messages.length}`)
          return decision
        }

        // 只在「主人刚发了一条新消息」这一拍发材料。
        // 0.2.3 起一次用户消息会走多个 pre-step（含自动续跑），材料是一次性的，
        // 被中间那些步吃掉，真正的那条消息就什么都看不到了——这就是"注入没生效"的真相。
        // 判据：目标用户消息必须在队尾，后面最多跟一条运行环境快照。
        const tailAfter = messages.slice(targetIndex + 1)
        const ignorableAfter = (m) => {
          if (!m) return false
          const k = String((m.source && m.source.kind) || '')
          return k === 'runtime-context' || isRuntimeBlock(plainTextOf(m))
        }
        const onlyRuntimeAfter = tailAfter.every(ignorableAfter)
        if (!onlyRuntimeAfter || tailAfter.length > 1) {
          logSkipOnce(
            `hold:${waitId}:${targetIndex}${messages.length}`,
            `INJECT_HOLD session=${waitId} reason=not-the-new-user-turn`,
          )
          return decision
        }

        const last = messages[targetIndex]
        const blocks = Array.isArray(last.content) ? last.content : []
        const prefix = `[近期对话]\n${recent}\n\n${cur().injectPrompt}\n\n${INJECT_END_MARK}\n\n`

        const outBlocks = []
        let merged = false
        for (const block of blocks) {
          if (!merged && block && block.type === 'text' && typeof block.text === 'string') {
            outBlocks.push({ ...block, text: `${prefix}${block.text}` })
            merged = true
          } else {
            outBlocks.push(block)
          }
        }
        if (!merged) outBlocks.unshift({ type: 'text', text: prefix.trimEnd() })

        // 除了返回新数组，还把原消息对象就地改掉：
        // 0.2.3 的循环会拿 decision.messages 里的对象直接落盘，就地改能保证下游无论怎么拷
        // 都带走这段前缀（之前只换数组，落盘那份可能还是原对象）。
        try {
          last.content = outBlocks
        } catch { /* 冻结对象就算了，下面还有整数组替换 */ }

        const out = messages.slice()
        out[targetIndex] = { ...last, content: outBlocks }

        root.recentPending = false
        root.recent = ''
        persist()
        // 只记一行到日志（含开头一小段便于核对），不再另落文件：
        // 每压一次多一个 txt 只会堆垃圾，正文在会话里那条消息上本就看得见。
        log('INJECT', `session=${waitId} recent=${recent.length} msg=${String(last.id ?? '')} head=${JSON.stringify(recent.slice(0, 80))}`)

        return { ...decision, messages: out }
      } catch (e) {
        log('INJECT_FAIL', (e && e.stack) || String(e))
        return decision
      }
    })
    if (typeof offPreStep === 'function') disposers.push(offPreStep)
  } catch (e) {
    log('INJECT_MOUNT_FAIL', String((e && e.message) || e))
  }

  // ── HTTP：客户端那一半靠这几条接口读写 ──────────────────
  const json = (res, code, body) => {
    try {
      res.statusCode = code
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(body))
    } catch { /* 连接没了就算了 */ }
  }

  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 1e6) req.destroy() })
    req.on('end', () => resolve(raw))
    req.on('error', () => resolve(''))
  })

  // ── 请求准入 ────────────────────────────────────────────────
  // 这些路由是"本机页面用的私有接口"。谁都能往 127.0.0.1 发请求，所以进业务之前
  // 必须先判断"这请求是不是来自本机那个页面"。两层：
  //   ① 注册时声明 auth 策略 —— 走 DSH 自己的路由准入（connection.admit）；
  //   ② handler 里再判一次 loopback + 同源 —— 老版本 DSH 不认 auth 时靠这道兜底。
  /** handler 内的第二道闸；返回空串 = 放行，否则是拒绝原因。 */
  async function rejectReason(req) {
    const conn = svc('connection')
    // 老版本 DSH 自带这个闸（新版本已移除，改用路由 auth 策略）：有就用官方口径。
    if (conn && typeof conn.requestRejection === 'function') {
      try {
        const verdict = await conn.requestRejection(req)
        if (verdict) return String(verdict)
      } catch { /* 老闸自己抛错就落到下面的本地判定 */ }
    }
    if (!isLoopbackRequest(req, { allowRemote: remoteAllowed() })) return 'not-loopback'
    if (!originAllowed(req.headers?.origin, req.headers?.host)) return 'cross-origin'
    const site = String(req.headers?.['sec-fetch-site'] ?? '')
    if (site !== '' && site !== 'same-origin' && site !== 'none') return 'cross-site'
    return ''
  }

  function setupApi(webServer) {
    const offs = []
    try {
      ctx.effect(() => () => {
        for (const off of offs) { try { off() } catch { /* 忽略 */ } }
        offs.length = 0
      })
    } catch (e) { log('API_EFFECT_FAIL', String((e && e.message) || e)) }

    const route = (path, handler) => {
      const wrapped = async (req, res) => {
        try {
          const denied = await rejectReason(req)
          if (denied !== '') {
            log('API_DENIED', `${path} ${denied}`)
            return json(res, 403, {
              ok: false,
              error: { code: 'origin-not-allowed', message: 'request must come from this machine and this page' },
            })
          }
          await handler(req, res)
        } catch (e) {
          log('API_ERROR', `${path} ${(e && e.message) || e}`)
          json(res, 500, { ok: false, error: String((e && e.message) || e) })
        }
      }
      const base = { kind: 'exact', path }
      try {
        const off = webServer.register({ ...base, auth: hostAuthPolicy, handler: wrapped })
        if (typeof off === 'function') offs.push(off)
        log('API_MOUNTED', path)
        return
      } catch (e) {
        // 旧版 DSH 的 register 可能不认 auth 字段：退回不带策略注册，handler 里那道闸仍然生效。
        try {
          const off = webServer.register({ ...base, handler: wrapped })
          if (typeof off === 'function') offs.push(off)
          log('API_MOUNTED_NOAUTH', `${path} ${(e && e.message) || e}`)
        } catch (e2) {
          log('API_MOUNT_FAIL', `${path} ${(e2 && e2.message) || e2}`)
        }
      }
    }

    const view = (focusId = '') => {
      if (!officialAutoDone) ensureOfficialAuto()
      const sessions = svc('sessions')
      const roots = {}
      for (const [id, r] of Object.entries(state.roots)) {
        // 没点名时保持旧行为（外部调用仍能拿全量）；客户端点名后只细算当前会话。
        const focused = focusId === '' || id === focusId
        const session = focused ? (sessions?.get?.(r.rootId) || null) : null
        const extra = focused && session ? idsAfterAnchor(session, r.anchorSeq) : null
        // 用量 / 窗口 / 百分比：和输入框下面那个百分比同口径（measure().totalTokens ÷ 窗口）。
        const used = session ? pressureOf(session) : null
        const windowSize = session ? contextWindowOf(session) : null
        const gate = session ? effectiveLine(session) : { line: null }
        roots[id] = {
          rootId: r.rootId,
          enabled: r.enabled === true,
          anchorSeq: r.anchorSeq,
          anchorTurn: Number.isSafeInteger(r.anchorTurn) ? r.anchorTurn : (session ? turnOfSeq(session, r.anchorSeq) : null),
          anchorMessageId: r.anchorMessageId || '',
          cursorSeq: r.cursorSeq,
          compressions: r.compressions || 0,
          lastModelCompressAt: r.lastModelCompressAt || 0,
          chainChars: (r.chain || '').length,
          working: isBusy(r.rootId),
          // 分段压缩的进度（第几段/共几段）：客户端据此显示"3/8"，别让人以为卡死。
          progress: isBusy(r.rootId) && r.progress && Number.isSafeInteger(r.progress.part)
            ? { part: r.progress.part, parts: r.progress.parts }
            : null,
          used,
          window: windowSize,
          percent: used !== null && windowSize !== null && windowSize > 0 ? Math.round((used / windowSize) * 100) : null,
          line: gate.line,
          fallback: focused && r.fallbackOffer && r.fallbackOffer.at
            ? {
              at: r.fallbackOffer.at,
              kind: r.fallbackOffer.kind || '',
              message: r.fallbackOffer.message || '',
              official: r.fallbackOffer.official === true,
            }
            : null,
          ...(extra ? { afterIds: extra.afterIds, tailMessageId: extra.tailMessageId } : {}),
        }
      }
      return {
        ok: true,
        roots,
        focusId: focusId || null,
        pollMs: cur().pollMs ?? DEFAULTS.pollMs,
        triggerRatio: cur().triggerRatio,
        busy: [...busy],
      }
    }

    route(`${ROUTE_BASE}/state`, async (req, res) => {
      let focusId = ''
      try { focusId = String(new URL(req.url || '/', 'http://inherit.local').searchParams.get('sessionId') || '') } catch { focusId = '' }
      return json(res, 200, view(focusId))
    })

    route(`${ROUTE_BASE}/attach`, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' })
      const body = JSON.parse((await readBody(req)) || '{}')
      if (!body.sessionId) return json(res, 400, { ok: false, error: '缺 sessionId' })
      const out = await attach(String(body.sessionId), body.messageId ? String(body.messageId) : '')
      return json(res, out.ok ? 200 : 400, out)
    })

    route(`${ROUTE_BASE}/detach`, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' })
      const body = JSON.parse((await readBody(req)) || '{}')
      if (!body.sessionId) return json(res, 400, { ok: false, error: '缺 sessionId' })
      const out = await detach(String(body.sessionId))
      return json(res, out.ok ? 200 : 400, out)
    })

    route(`${ROUTE_BASE}/compress`, async (req, res) => {
      const body = JSON.parse((await readBody(req)) || '{}')
      const root = body.sessionId ? rootOf(state, String(body.sessionId)) : null
      if (!root) return json(res, 400, { ok: false, error: '这条会话没在继承' })
      const out = await compressOnce(root.rootId)
      return json(res, out.ok ? 200 : 400, out)
    })

    route(`${ROUTE_BASE}/trim`, async (req, res) => {
      const body = JSON.parse((await readBody(req)) || '{}')
      const root = body.sessionId ? rootOf(state, String(body.sessionId)) : null
      if (!root) return json(res, 400, { ok: false, error: '这条会话没在继承' })
      const out = await trimNow(root.rootId)
      return json(res, out.ok ? 200 : 400, out)
    })

    // 压缩失败后的二选一：确定 = 退回官方 /compact 压一次；取消 = 清牌、本轮跳过。
    route(`${ROUTE_BASE}/fallback`, async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' })
      const body = JSON.parse((await readBody(req)) || '{}')
      const root = body.sessionId ? rootOf(state, String(body.sessionId)) : null
      if (!root) return json(res, 400, { ok: false, error: '这条会话没在继承' })
      const action = String(body.action || '')
      if (action === 'cancel') {
        clearFallback(root)
        // 「当作用户没点过手动压缩、也没到线」：本轮到下次真正发消息之前不再自动压。
        root.holdAuto = true
        persist()
        log('FALLBACK_CANCEL', `root=${root.rootId} 本轮跳过压缩`)
        return json(res, 200, { ok: true, action: 'cancel' })
      }
      if (action !== 'confirm') return json(res, 400, { ok: false, error: 'action 只能是 confirm 或 cancel' })
      const out = await runOfficialCompact(root)
      return json(res, out.ok ? 200 : 400, out)
    })

    route(`${ROUTE_BASE}/settings`, async (req, res) => {
      if (req.method === 'GET') return json(res, 200, { ok: true, settings: cur(), defaults: { ...DEFAULTS }, limits: LIMITS })
      const body = JSON.parse((await readBody(req)) || '{}')
      const next = { ...(state.settings || {}) }
      if (body.triggerRatio !== undefined) {
        const n = clampInt(body.triggerRatio, LIMITS.triggerRatio)
        if (n !== null) next.triggerRatio = n
      }
      // 旧版客户端还会带 triggerMode / triggerTokens，一律忽略（这两种模式已经删了）。
      delete next.triggerMode
      delete next.triggerTokens
      if (body.maxBlockChars !== undefined) {
        const n = clampInt(body.maxBlockChars, LIMITS.maxBlockChars)
        if (n !== null) next.maxBlockChars = n
      }
      if (body.recentRounds !== undefined) {
        const n = clampInt(body.recentRounds, LIMITS.recentRounds)
        if (n !== null) next.recentRounds = n
      }
      if (body.recentCharsPerRound !== undefined) {
        const n = clampInt(body.recentCharsPerRound, LIMITS.recentCharsPerRound)
        if (n !== null) next.recentCharsPerRound = n
      }
      if (typeof body.provider === 'string') next.provider = body.provider.trim()
      if (typeof body.model === 'string') next.model = body.model.trim()
      if (typeof body.prompt === 'string') {
        // 与 injectPrompt 同一口径：留空 = 回到内置那版，而不是"什么都不做"。
        // 以前这里是 body.prompt.trim() !== '' 才写，清空保存会被静默忽略、
        // 继续沿用旧提示词，和设置页那句"留空默认使用提示词"对不上。
        if (body.prompt.trim() === '') delete next.prompt
        else next.prompt = body.prompt.slice(0, 20000)
      }
      if (body.injectPrompt !== undefined) {
        const inject = String(body.injectPrompt ?? '').trim()
        // 留空 = 用内置那版，而不是留一句空指令（空指令会让模型不知道这段原文是干嘛的）
        if (inject === '') delete next.injectPrompt
        else next.injectPrompt = inject.slice(0, 4000)
      }
      state.settings = next
      persist()
      log('SETTINGS', `ratio=${cur().triggerRatio}% model=${cur().provider}/${cur().model} maxChars=${cur().maxBlockChars} recent=${cur().recentRounds}x${cur().recentCharsPerRound}字`)
      return json(res, 200, { ok: true, settings: cur() })
    })

    route(`${ROUTE_BASE}/models`, async (req, res) => {
      const out = { ok: true, groups: [], default: null }
      try {
        const sc = svc('sessionController')
        if (sc && typeof sc.modelCatalog === 'function') {
          const cat = await sc.modelCatalog()
          out.groups = Array.isArray(cat && cat.groups) ? cat.groups : []
          out.default = (cat && cat.default) ?? null
        }
      } catch (e) {
        log('MODELS_FAIL', String((e && e.message) || e))
        out.ok = false
        out.error = String((e && e.message) || e)
      }
      return json(res, 200, out)
    })

    route(`${ROUTE_BASE}/log`, async (req, res) => {
      return json(res, 200, { ok: true, path: logPath(), text: readLogTail(400) })
    })

    route(`${ROUTE_BASE}/clienterror`, async (req, res) => {
      const body = JSON.parse((await readBody(req)) || '{}')
      log('CLIENT_ERROR', `phase=${body.phase || '?'} message=${body.message || '?'}`)
      if (body.stack) {
        for (const line of String(body.stack).split('\n').slice(0, 8)) log('CLIENT_STACK', line.trim())
      }
      return json(res, 200, { ok: true })
    })

    route(`${ROUTE_BASE}/status`, async (req, res) => {
      const sessions = svc('sessions')
      const rows = Object.values(state.roots).map((r) => {
        const s = sessions?.get?.(r.rootId)
        const used = s ? pressureOf(s) : null
        const windowSize = s ? contextWindowOf(s) : null
        const gate = s ? effectiveLine(s) : { line: null }
        return {
          rootId: r.rootId,
          enabled: r.enabled === true,
          anchorSeq: r.anchorSeq,
          anchorMessageId: r.anchorMessageId || '',
          pressure: used,
          window: windowSize,
          percent: used !== null && windowSize !== null && windowSize > 0 ? Math.round((used / windowSize) * 100) : null,
          line: gate.line,
          chainChars: (r.chain || '').length,
          blockTokens: estTokens(r.chain),
          compressions: r.compressions || 0,
          lastModelCompressAt: r.lastModelCompressAt || 0,
          working: isBusy(r.rootId),
        }
      })
      // 探测口径：优先看有没有活着的继承会话，从它的预设里找官方压缩；
      // 没有活会话才退回顶层服务。这样和 /compact 的真实可用性一致。
      let officialCompact = false
      let officialVia = ''
      const probeId = Object.keys(state.roots).find((id) => svc('sessions')?.get?.(id))
      if (probeId) {
        const found = officialCompactOf(probeId)
        officialCompact = found.service !== null
        officialVia = found.via
      } else {
        officialCompact = !!svc('compaction')
        officialVia = officialCompact ? 'profile' : ''
      }
      return json(res, 200, {
        ok: true,
        build: BUILD,
        dataDir: dataRoot(),
        triggerRatio: cur().triggerRatio,
        officialCompact,
        officialVia,
        roots: rows,
      })
    })
  }

  const ws = svc('webServer')
  if (ws && typeof ws.register === 'function') setupApi(ws)
  else log('API_SKIP', '没有 webServer 服务')

  log('MOUNT_DONE', `build=${BUILD}`)

  return {
    /** 标记"这次卸载只是热重载"：别还原预设，新实例马上会重新接管。 */
    markReplaced() { replaced = true },
    dispose() {
      if (disposed) return
      disposed = true
      for (const off of disposers) { try { off() } catch { /* 忽略 */ } }
      disposers.length = 0
      // 热重载时旧压缩仍在跑：本地 gate 和进程级 promise 都必须留到它的 finally。
      // 真卸载没有下一棒接管，才主动解开等待者，避免请求永远挂住。
      if (!replaced) for (const id of [...gates.keys()]) closeGate(id)
      busy.clear()
      if (officialAutoTimer !== null) {
        try { clearTimeout(officialAutoTimer) } catch { /* 已触发 */ }
        officialAutoTimer = null
      }
      if (replaced) return
      // 等当前 HMR 事务先 unwind，再改预设；同事务里直接 edit 会被宿主判嵌套。
      try {
        const timer = setTimeout(() => {
          void restoreOfficialAuto().catch((e) => log('OFFICIAL_AUTO_RESTORE_FAIL', String((e && e.stack) || e)))
        }, 0)
        timer.unref?.()
      } catch (e) { log('OFFICIAL_AUTO_RESTORE_FAIL', String((e && e.message) || e)) }
    },
  }
}
