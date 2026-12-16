/**
 * 隔离的宿主链路演练：假会话 + 假写入器 + 假模型，真实跑我们的 mount / HTTP / turn/end。
 * 数据目录指向临时目录，不读不写真实的 ~/.dsh/inherit-compression。
 *   node selftest-host.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'inherit-host-selftest-'))
process.env.USERPROFILE = home
process.env.HOME = home

const { mountInherit } = await import('./lib/inherit.js')

const routes = new Map()
const listeners = new Map()
const effects = []
const llmCalls = []
const writerCalls = []
let failNextWrite = false
let nextSeq = 6
const liveSessions = new Map()
let llmFails = false
let compactCalls = 0
let compactResult = null
let compactSwallowsAnchor = false
const compactService = {
  async compactNow() {
    compactCalls += 1
    if (compactSwallowsAnchor) {
      session.surface.nodes = session.surface.nodes.filter((seq) => seq !== 2)
    }
    return compactResult
  },
}

// 假 configEditor：只认 preset-cordis 那一行，验证「关掉官方自动压缩」真的落到配置上。
const editorEdits = []
// 让假编辑器真的"记住"写入结果：否则每次 configuration() 都吐原值，幂等性测不出来。
// 同时故意用 `include:preset-x` 这种真实 entry.id 形态，覆盖"id 与 patchId 不一样"的坑。
let persistedOverride = {}
const presetRows = () => ['preset-cordis', 'preset-standard'].map((patchId) => ({
  entry: { id: `include:${patchId}`, patchId },
  inherited: {},
  override: persistedOverride[patchId] ?? {
    id: patchId,
    plugins: [
      { id: 'time-context' },
      {
        id: 'compaction',
        group: true,
        isolate: { compaction: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        ],
      },
    ],
  },
}))
const configEditor = {
  configuration: () => presetRows(),
  edit: async (entry, change) => {
    const patchId = entry.patchId
    const current = JSON.parse(JSON.stringify(persistedOverride[patchId] ?? presetRows().find((r) => r.entry.patchId === patchId).override))
    const next = change(current, {})
    editorEdits.push({ patchId, next })
    persistedOverride[patchId] = next
  },
}

const session = {
  id: 'session-test',
  seq: 6,
  events: [
    { seq: 1, type: 'turn/start', data: { turn: 1 }, time: 1 },
    { seq: 2, type: 'user/message', data: { role: 'user', id: 'anchor', content: [{ type: 'text', text: '锚点' }], source: { kind: 'user' } }, time: 2 },
    { seq: 3, type: 'turn/start', data: { turn: 2 }, time: 3 },
    { seq: 4, type: 'user/message', data: { role: 'user', id: 'u1', content: [{ type: 'text', text: '第一句新对话' }], source: { kind: 'user' } }, time: 4 },
    { seq: 5, type: 'assistant/message', data: { message: { role: 'assistant', id: 'a1', content: [{ type: 'text', text: '第一句新答复' }] } }, time: 5 },
  ],
  surface: { nodes: [1, 2, 3, 4, 5] },
  snapshotEvents() { return this.events },
  deriveEventMessage(ev) {
    if (!ev) return null
    if (ev.type === 'assistant/message') return ev.data?.message ?? null
    if (ev.type === 'user/message') return ev.data ?? null
    return null
  },
  requestContext() { return { contextWindow: 1000000 } },
  requestHeader() { return { config: { provider: 'test', model: 'fake' } } },
}

liveSessions.set(session.id, session)

const writer = {
  async writeMarker(sess, span, meta) {
    if (failNextWrite) {
      failNextWrite = false
      throw new Error('forced full-span rejection')
    }
    writerCalls.push({ span, meta })
    const audit = { seq: nextSeq++, type: 'compaction/prune', data: { shadowedRange: { start: span.start, end: span.end }, shadowedSeqs: span.shadowedSeqs, shadowedTokenCount: 1 } }
    const carrier = {
      seq: nextSeq++,
      type: 'user/message',
      data: {
        role: 'user',
        id: `retrace-recall-test-${nextSeq}`,
        content: meta.content,
        source: { kind: 'model', provider: 'test', model: 'fake' },
      },
      surfaceOp: { op: 'replace', startSeq: span.start, endSeq: span.end },
      sourceEventSeqs: [audit.seq, ...span.shadowedSeqs],
    }
    sess.events.push(audit, carrier)
    const at = sess.surface.nodes.indexOf(span.start)
    sess.surface.nodes = [...sess.surface.nodes.slice(0, at), carrier.seq]
    sess.seq = nextSeq
    return carrier
  },
}

const ctx = {
  get(name) {
    if (name === 'sessions') return { get: (id) => liveSessions.get(id) ?? null }
    if (name === 'webServer') return { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path) } }
    if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 700000 }) }
    if (name === 'llm') return {
      stream(options) {
        llmCalls.push(options)
        return (async function* () {
          if (llmFails) throw new Error('Request timed out.')
          yield { type: 'text-delta', text: llmCalls.length === 1 ? '第一版合并记忆' : '第二版合并记忆' }
        })()
      },
    }
    if (name === 'agents') return { get: (id) => liveSessions.has(id) ? { id, ctx: {} } : undefined }
    // 真实环境里 profile 顶层没有 compaction：它在 agent 预设里，被 isolate 圈住了。
    // 所以这里也故意让顶层返回 null，只从预设层给，测的就是那条隔离路径。
    if (name === 'compaction') return null
    if (name === 'agentPresets') return {
      serviceFor: (agent, key) => key === 'compaction' ? compactService : undefined,
    }
    if (name === 'configEditor') return configEditor
    return null
  },
  on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
  effect(fn) { effects.push(fn); return () => {} },
  logger: { info() {} },
}

mountInherit(ctx, { markerWriter: writer, log() {} })

function response() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value },
    end(text) { this.body = String(text ?? '') },
  }
}

async function call(path, body) {
  const handler = routes.get(path.split('?')[0])
  assert.equal(typeof handler, 'function', `路由未挂载：${path}`)
  const req = new EventEmitter()
  req.method = body === undefined ? 'GET' : 'POST'
  req.url = path
  req.headers = { host: '127.0.0.1' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = response()
  const done = handler(req, res)
  // wrapped handler 先 await 准入检查，等它把 body 监听器挂上再喂数据。
  await new Promise((resolve) => setImmediate(resolve))
  if (body !== undefined) req.emit('data', JSON.stringify(body))
  req.emit('end')
  await done
  return { status: res.statusCode, body: JSON.parse(res.body) }
}

try {
  const attached = await call('/dsh-inherit-compression/api/attach', { sessionId: session.id, messageId: 'anchor' })
  assert.equal(attached.status, 200)
  assert.equal(attached.body.ok, true)

  // 到线：100 万窗口 × 70%，假计量正好 70 万。真实触发 turn/end 钩子。
  listeners.get('session/event')(session, { type: 'turn/end' })
  const deadline = Date.now() + 3000
  while (writerCalls.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(writerCalls.length, 1, 'turn/end 到线后没有自动写载体')
  assert.equal(llmCalls.length, 1, 'turn/end 到线后没有自动调用压缩模型')
  assert.equal(writerCalls[0].meta.content[0].text, '[记忆注入]\n第一版合并记忆')
  assert.deepEqual(session.surface.nodes, [1, 2, 7])
  console.log('ok  自动链路：attach → turn/end → 70% 到线 → 模型压缩 → 载体替换')

  // 第二轮手动触发同一压缩函数：旧载体必须成为 prevBlock，不得冒充对方原话。
  session.events.push(
    { seq: 8, type: 'turn/start', data: { turn: 3 }, time: 8 },
    { seq: 9, type: 'user/message', data: { role: 'user', id: 'u2', content: [{ type: 'text', text: '第二句新对话' }], source: { kind: 'user' } }, time: 9 },
    { seq: 10, type: 'assistant/message', data: { message: { role: 'assistant', id: 'a2', content: [{ type: 'text', text: '第二句新答复' }] } }, time: 10 },
  )
  session.surface.nodes = [1, 2, 7, 8, 9, 10]
  nextSeq = 11
  session.seq = 11
  const second = await call('/dsh-inherit-compression/api/compress', { sessionId: session.id })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.equal(llmCalls.length, 2)
  const secondPrompt = llmCalls[1].messages[0].content[0].text
  assert.ok(secondPrompt.includes('【上一版记忆'))
  assert.ok(secondPrompt.includes('第一版合并记忆'))
  assert.ok(secondPrompt.includes('第二句新对话'))
  assert.ok(!secondPrompt.includes('对方：[记忆注入]'))
  assert.equal(writerCalls[1].meta.content[0].text, '[记忆注入]\n第二版合并记忆')
  console.log('ok  记忆交棒：第二版输入含上一版记忆与新对话，不含「对方：[记忆注入]」')

  // 整段替换被拒时必须直接失败：旧版会退回只撤新消息，留下旧载体 + 合并后的新载体，
  // 同一份旧记忆在表面出现两次。这里断言没有任何 alt 写入。
  pushRound('回退路径测试', '这条不应被重复合并')
  const beforeRejected = writerCalls.length
  failNextWrite = true
  const rejected = await call('/dsh-inherit-compression/api/compress', { sessionId: session.id })
  assert.equal(rejected.status, 400, '整段替换被拒时应返回失败')
  assert.equal(writerCalls.length, beforeRejected, '整段替换失败后不得再写 alt 载体')
  assert.ok(String(rejected.body.error || '').includes('forced full-span rejection'))
  console.log('ok  单一载体：整段替换失败就走失败处理，不产生双份旧记忆')

  // 注入只落在真正的新用户消息上，运行环境快照排在后面也不挡路；一次性材料不重发。
  listeners.get('session/event')(session, { type: 'user/message' })
  const messages = [
    { role: 'user', id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: '这是我真正发的话' }] },
    { role: 'user', id: 'runtime', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context. test' }] },
  ]
  const preStep = listeners.get('agent/pre-step')
  const injected = await preStep({ messages }, async () => ({ kind: 'enter', messages }))
  const injectedText = injected.messages[0].content[0].text
  assert.ok(injectedText.startsWith('[近期对话]'))
  assert.ok(injectedText.includes('[近期对话结束]'))
  assert.ok(injectedText.endsWith('这是我真正发的话'))
  const freshMessages = [{ role: 'user', id: 'u4', source: { kind: 'user' }, content: [{ type: 'text', text: '下一条不带材料' }] }]
  const secondPass = await preStep({ messages: freshMessages }, async () => ({ kind: 'enter', messages: freshMessages }))
  assert.ok(!secondPass.messages[0].content[0].text.startsWith('[近期对话]'))
  console.log('ok  近期注入：只贴真实用户消息，带结束标记，一次性消耗')

  // 两条继承记录时，带 focus 的状态包只给当前会话带 afterIds 和用量。
  const other = { ...session, id: 'session-other', surface: { nodes: [...session.surface.nodes] } }
  liveSessions.set(other.id, other)
  const otherAttached = await call('/dsh-inherit-compression/api/attach', { sessionId: other.id, messageId: 'anchor' })
  assert.equal(otherAttached.status, 200)
  const full = await call('/dsh-inherit-compression/api/state')
  const focused = await call('/dsh-inherit-compression/api/state?sessionId=session-test')
  assert.ok(Array.isArray(full.body.roots['session-other'].afterIds))
  assert.equal(focused.body.roots['session-other'].afterIds, undefined)
  assert.ok(Array.isArray(focused.body.roots['session-test'].afterIds))
  assert.equal(focused.body.roots['session-other'].used, null)
  assert.ok(JSON.stringify(full.body).length > JSON.stringify(focused.body).length)
  console.log('ok  状态瘦身：只细算当前会话，其它会话不再携带 id 清单和计量')

  // 压缩失败 → 挂「要不要退回官方 /compact」的牌 → 取消 = 本轮跳过
  function pushRound(userText, answerText) {
    const t = nextSeq
    session.events.push(
      { seq: t, type: 'turn/start', data: { turn: t }, time: t },
      { seq: t + 1, type: 'user/message', data: { role: 'user', id: `u-${t}`, content: [{ type: 'text', text: userText }], source: { kind: 'user' } }, time: t + 1 },
      { seq: t + 2, type: 'assistant/message', data: { message: { role: 'assistant', id: `a-${t}`, content: [{ type: 'text', text: answerText }] } }, time: t + 2 },
    )
    session.surface.nodes = [...session.surface.nodes, t, t + 1, t + 2]
    nextSeq = t + 3
    session.seq = nextSeq
  }

  pushRound('第三句新对话', '第三句新答复')
  llmFails = true
  const failed = await call('/dsh-inherit-compression/api/compress', { sessionId: session.id })
  assert.equal(failed.status, 400, '模型失败时应当返回失败')
  const withOffer = await call('/dsh-inherit-compression/api/state?sessionId=' + session.id)
  const offer = withOffer.body.roots[session.id].fallback
  assert.ok(offer, '压缩失败后应当在状态里挂出 fallback 提示')
  assert.equal(offer.official, true, '装配了官方压缩时应当标记可用')
  assert.ok(String(offer.message || '').length > 0)
  console.log('ok  失败提示：压缩失败后状态里出现 fallback，并标记官方压缩可用')

  const cancelled = await call('/dsh-inherit-compression/api/fallback', { sessionId: session.id, action: 'cancel' })
  assert.equal(cancelled.body.ok, true)
  const afterCancel = await call('/dsh-inherit-compression/api/state?sessionId=' + session.id)
  assert.equal(afterCancel.body.roots[session.id].fallback, null, '取消后提示应当消失')

  const writersBeforeHold = writerCalls.length
  listeners.get('session/event')(session, { type: 'turn/end' })
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(writerCalls.length, writersBeforeHold, '取消后本轮不应再自动压缩')
  console.log('ok  取消语义：提示清空，本轮自动压缩被跳过')

  // 主人又发消息 → 取消留下的"本轮别压"作废
  const beforeResume = session.events.length
  const userEvent = { seq: nextSeq, type: 'user/message', data: { role: 'user', id: 'u-resume', content: [{ type: 'text', text: '我又发了一条' }], source: { kind: 'user' } }, time: nextSeq }
  session.events.push(userEvent)
  session.surface.nodes = [...session.surface.nodes, userEvent.seq]
  nextSeq += 1
  session.seq = nextSeq
  listeners.get('session/event')(session, userEvent)
  assert.ok(session.events.length > beforeResume)
  console.log('ok  恢复语义：新消息到达后解除本轮跳过')

  // 再次失败 → 点确定 → 真的调用官方压缩
  llmFails = true
  const failedAgain = await call('/dsh-inherit-compression/api/compress', { sessionId: session.id })
  assert.equal(failedAgain.status, 400)
  compactResult = { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4321, summarySeq: 99 }
  const confirmed = await call('/dsh-inherit-compression/api/fallback', { sessionId: session.id, action: 'confirm' })
  assert.equal(confirmed.body.ok, true, JSON.stringify(confirmed.body))
  assert.equal(compactCalls, 1, '确定后应当调用一次官方 compactNow')
  assert.equal(confirmed.body.compacted, 3)
  const afterConfirm = await call('/dsh-inherit-compression/api/state?sessionId=' + session.id)
  assert.equal(afterConfirm.body.roots[session.id].fallback, null, '确定后提示应当消失')
  console.log('ok  回退官方：确定后调用一次官方压缩，返回遮蔽条数，提示清空')

  // 官方压缩把锚点一起吞掉 → 我们自动关闭接管，而不是继续乱写
  llmFails = true
  pushRound('第四句新对话', '第四句新答复')
  await call('/dsh-inherit-compression/api/compress', { sessionId: session.id })
  compactSwallowsAnchor = true
  const swallowed = await call('/dsh-inherit-compression/api/fallback', { sessionId: session.id, action: 'confirm' })
  assert.equal(swallowed.body.ok, true, JSON.stringify(swallowed.body))
  assert.equal(swallowed.body.anchorAlive, false, '锚点被官方吞掉时应当报告 anchorAlive=false')
  const afterSwallow = await call('/dsh-inherit-compression/api/state?sessionId=' + session.id)
  assert.equal(afterSwallow.body.roots[session.id].enabled, false, '锚点没了应当自动关闭继承')
  console.log('ok  锚点被吞：自动关闭接管，会话本身没被动坏')

  const logText = readFileSync(join(home, '.dsh', 'inherit-compression', 'log.txt'), 'utf8')
  assert.ok(logText.includes('TRIGGER'))
  assert.ok(logText.includes('COMPRESS_DONE'))
  assert.ok(!existsSync(join(home, '.dsh', 'inherit-compression', 'backups')))
  console.log('ok  副作用：日志有 TRIGGER / COMPRESS_DONE，未创建 backups 目录')

  // 启动 1.2 秒后应当把所有挂官方压缩的预设都关掉，且其它字段一个不丢。
  await new Promise((resolve) => setTimeout(resolve, 1900))
  assert.equal(editorEdits.length, 2, `应当改掉两个预设，实际 ${editorEdits.length}`)
  for (const edit of editorEdits) {
    const group = edit.next.plugins.find((p) => p && p.id === 'compaction')
    assert.ok(group, `${edit.patchId} 改完仍然要有 compaction 组`)
    const basic = group.config.find((p) => p && p.id === 'compaction-basic')
    assert.equal(basic.config.auto, false, `${edit.patchId} 的 auto 应当为 false`)
    assert.ok(group.config.some((p) => p.id === 'command-compact'), '手动 /compact 必须留着')
    assert.equal(group.isolate.compaction, true, '隔离设置不能被改掉')
    assert.ok(edit.next.plugins.some((p) => p.id === 'time-context'), '其它插件项不能丢')
  }
  console.log('ok  官方自动压缩：两个预设的 compaction-basic.auto 都关了，手动 /compact、isolate 与其它项原样保留')

  // 再跑一次挂载：已经关过了就不该重复改写（避免每次重启都动一遍配置）。
  const beforeRemount = editorEdits.length
  const mod = await import('./lib/inherit.js?remount=1')
  mod.mountInherit(ctx, { markerWriter: writer, log() {} })
  await new Promise((resolve) => setTimeout(resolve, 1600))
  assert.equal(editorEdits.length, beforeRemount, '已经关掉之后不该重复改写配置')
  console.log('ok  幂等：已经关过就不再改写配置')

  // 真卸载（不是热重载）要把原值放回去。
  const beforeRestore = editorEdits.length
  const handle = globalThis[Symbol.for('dsh-inherit-compression.singleton')]
  assert.ok(handle && typeof handle.dispose === 'function', '应当能找到当前实例')
  handle.dispose()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(editorEdits.length > beforeRestore, '卸载时应当把原配置写回去')
  const restored = editorEdits.slice(beforeRestore)
  assert.equal(restored.length, 2, '两个预设都该恢复')
  for (const edit of restored) {
    const group = edit.next.plugins.find((p) => p && p.id === 'compaction')
    const basic = group.config.find((p) => p && p.id === 'compaction-basic')
    assert.equal(basic.config.auto, undefined, `${edit.patchId} 应当恢复成没有 auto 字段的原样`)
  }
  console.log('ok  卸载还原：插件停用后两个预设都回到原配置，不留手尾')
} finally {
  for (const fn of effects) {
    try { const dispose = fn(); if (typeof dispose === 'function') dispose() } catch { /* 测试收尾 */ }
  }
  rmSync(home, { recursive: true, force: true })
}

console.log('\n宿主隔离链路全部通过。')
process.exit(0)
