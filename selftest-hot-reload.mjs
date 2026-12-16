/**
 * 热重载闸门回归：旧压缩未结束时，dispose + 新实例都不能提前放行 pre-step。
 * 全程假会话、假模型、临时 home，不碰真实数据。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'inherit-hot-reload-'))
process.env.USERPROFILE = home
process.env.HOME = home
const { mountInherit } = await import('./lib/inherit.js')

const routes = new Map()
const listeners = new Map()
let releaseModel
let markModelStarted
const modelStarted = new Promise((resolve) => { markModelStarted = resolve })
const modelText = new Promise((resolve) => { releaseModel = resolve })
const session = {
  id: 'session-gate',
  seq: 4,
  events: [
    { seq: 1, type: 'user/message', time: 1, data: { role: 'user', id: 'anchor', content: [{ type: 'text', text: '锚点' }], source: { kind: 'user' } } },
    { seq: 2, type: 'user/message', time: 2, data: { role: 'user', id: 'u1', content: [{ type: 'text', text: '新话' }], source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', time: 3, data: { message: { role: 'assistant', id: 'a1', content: [{ type: 'text', text: '新答复' }] } } },
  ],
  surface: { nodes: [1, 2, 3] },
  snapshotEvents() { return this.events },
  deriveEventMessage(ev) { return ev.type === 'assistant/message' ? ev.data.message : ev.type === 'user/message' ? ev.data : null },
  requestContext() { return { contextWindow: 1000000 } },
  requestHeader() { return { config: { provider: 'test', model: 'fake' } } },
}
const writer = {
  async writeMarker(sess, span, meta) {
    const audit = { seq: 4, type: 'compaction/prune', data: { shadowedRange: { start: span.start, end: span.end }, shadowedSeqs: span.shadowedSeqs, shadowedTokenCount: 1 } }
    const carrier = { seq: 5, type: 'user/message', data: { role: 'user', id: 'carrier', content: meta.content, source: { kind: 'model', provider: 'test', model: 'fake' } }, surfaceOp: { op: 'replace', startSeq: span.start, endSeq: span.end } }
    sess.events.push(audit, carrier)
    sess.surface.nodes = [1, 5]
    sess.seq = 6
    return carrier
  },
}
const ctx = {
  get(name) {
    if (name === 'sessions') return { get: (id) => id === session.id ? session : null }
    if (name === 'webServer') return { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path) } }
    if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 700000 }) }
    if (name === 'llm') return {
      stream() {
        return (async function* () {
          markModelStarted()
          const text = await modelText
          yield { type: 'text-delta', text }
        })()
      },
    }
    return null
  },
  on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
  effect() { return () => {} },
}

function response() {
  return { statusCode: 0, body: '', setHeader() {}, end(text) { this.body = String(text ?? '') } }
}
async function call(path, body) {
  const handler = routes.get(path)
  assert.equal(typeof handler, 'function')
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = path
  req.headers = { host: '127.0.0.1' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = response()
  const done = handler(req, res)
  await new Promise((resolve) => setImmediate(resolve))
  req.emit('data', JSON.stringify(body))
  req.emit('end')
  await done
  return { status: res.statusCode, body: JSON.parse(res.body) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  mountInherit(ctx, { markerWriter: writer, log() {} })
  const attached = await call('/dsh-inherit-compression/api/attach', { sessionId: session.id, messageId: 'anchor' })
  assert.equal(attached.status, 200)
  const compressing = call('/dsh-inherit-compression/api/compress', { sessionId: session.id })
  await modelStarted

  const messages = [{ role: 'user', id: 'next', source: { kind: 'user' }, content: [{ type: 'text', text: '下一条' }] }]
  const next = async () => ({ kind: 'enter', messages })
  const firstPreStep = listeners.get('agent/pre-step')
  let firstSettled = false
  const first = firstPreStep({ agent: { id: session.id }, messages }, next).then((out) => { firstSettled = true; return out })
  await sleep(60)
  assert.equal(firstSettled, false, '压缩未结束时 pre-step 不应进入')

  // 模拟 HMR：第二份实例顶掉旧实例。旧压缩 promise 仍未完成。
  mountInherit(ctx, { markerWriter: writer, log() {} })
  const secondPreStep = listeners.get('agent/pre-step')
  let secondSettled = false
  const second = secondPreStep({ agent: { id: session.id }, messages }, next).then((out) => { secondSettled = true; return out })
  await sleep(60)
  assert.equal(firstSettled, false, '热重载 dispose 不得放行旧请求')
  assert.equal(secondSettled, false, '新实例必须接管在途等待，不得放行新请求')

  releaseModel('完整摘要')
  const compressed = await compressing
  assert.equal(compressed.status, 200, JSON.stringify(compressed.body))
  await Promise.all([first, second])
  assert.equal(firstSettled, true)
  assert.equal(secondSettled, true)
  console.log('ok  热重载闸门：旧实例 dispose 不提前放行，新实例接着等，压缩 finally 后双方才进入')

  const handle = globalThis[Symbol.for('dsh-inherit-compression.singleton')]
  handle?.dispose()
} finally {
  const handle = globalThis[Symbol.for('dsh-inherit-compression.singleton')]
  try { handle?.dispose() } catch { /* 测试收尾 */ }
  rmSync(home, { recursive: true, force: true })
}
console.log('\n热重载闸门自检通过。')
process.exit(0)
