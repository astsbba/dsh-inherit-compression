/**
 * 官方 /compact 兼容性验证（只碰副本，不动任何真实会话）。
 *
 * 做法：拿一份真实会话日志复制到临时目录 → 解压、解析 → 按官方文档写的形态
 * 追加「官方压缩」那四段事件 → 用严格连续扫描 + 帧重建 + 表面折叠三重校验，
 * 确认日志没被写坏、表面折叠正确，并检查我们的读取分类能不能认对。
 *
 *   node selftest-official-compat.mjs [会话文件路径]
 */
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/** 解压 + 解析，并做一次"严格连续扫描"：帧可解、每行 JSON、seq 严格递增。 */
function readLog(buffer) {
  const text = zstdDecompressSync(buffer).toString('utf8')
  assert.ok(text.endsWith('\n'), '日志结尾必须是单个换行')
  const lines = text.split('\n')
  assert.equal(lines[lines.length - 1], '', '日志必须正好以换行收尾')
  const events = []
  let prev = -1
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]
    assert.ok(line.trim() !== '', `第 ${i + 1} 行是空行`)
    const ev = JSON.parse(line)
    if (i === 0) {
      // 头行（type=session）按日志格式不带 seq
      assert.equal(ev.type, 'session', '第一行必须是会话头')
      events.push(ev)
      continue
    }
    const seq = Number(ev.seq)
    assert.ok(Number.isSafeInteger(seq) && seq >= 0, `第 ${i + 1} 行 seq 非法`)
    assert.ok(seq > prev, `seq 不连续：第 ${i + 1} 行 ${seq} ≤ 上一行 ${prev}`)
    prev = seq
    events.push(ev)
  }
  return { text, events }
}

/** 文本 → zstd → 再解压，确认能原样重建（roundtrip）。 */
function roundtrip(text) {
  const back = zstdDecompressSync(zstdCompressSync(Buffer.from(text, 'utf8'))).toString('utf8')
  assert.equal(back, text, '帧重建后内容不一致')
  return back
}

// ── 找一份真实会话文件（优先用参数，否则挑最小的那个）──
function findSessionFile() {
  if (process.argv[2]) return process.argv[2]
  const root = join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'sessions')
  const found = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { walk(full); continue }
      if (/^session\.v4\.jsonl\.zstd$|^session\.v3\.jsonl\.zstd$|^session\.jsonl\.zstd$/.test(name)) {
        found.push({ full, size: st.size })
      }
    }
  }
  if (existsSync(root)) walk(root)
  found.sort((a, b) => a.size - b.size)
  // 挑一个"真的有对话"的会话：解压后至少 30 行事件，空壳会话测不出东西。
  for (const row of found) {
    try {
      const text = zstdDecompressSync(readFileSync(row.full)).toString('utf8')
      if (text.split('\n').filter((line) => line.trim() !== '').length >= 30) return row.full
    } catch { /* 读不了就跳过 */ }
  }
  const usable = found.find((row) => row.size > 20 * 1024) || found[0]
  if (!usable) throw new Error('找不到可用的会话文件')
  return usable.full
}

const sourceFile = findSessionFile()
const { classifyEventKind } = await import('./lib/inherit.js')

const work = mkdtempSync(join(tmpdir(), 'inherit-official-'))
try {
  // ── ① 读副本（只读源文件，不写）──
  const raw = readFileSync(sourceFile)
  const { text: plain, events } = readLog(raw)
  const lastSeq = events.reduce((max, ev) => Math.max(max, Number(ev.seq) || 0), 0)
  console.log(`ok  副本解析：${events.length} 条事件，末号 seq=${lastSeq}（源：${sourceFile.split(/[\\/]/).slice(-2).join('/')}）`)

  // ── ② 原样校验基线：连续扫描 + 帧重建 ──
  roundtrip(plain)
  console.log('ok  基线健康：seq 连续、帧重建一致')

  // ── ③ 按官方文档的形态追加一次官方压缩 ──
  // compaction/start（manual：turn 为 null）→ compaction/summary → user/message(replace) → compaction/end
  const surfaceNow = []
  const SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'tool/result', 'developer/message'])
  for (const ev of events) {
    if (!SURFACE_TYPES.has(ev.type)) continue
    const op = ev.surfaceOp
    if (op === 'append' || op === undefined) { surfaceNow.push(ev.seq); continue }
    if (op && op.op === 'replace') {
      const s = surfaceNow.indexOf(op.startSeq ?? op.start)
      const e = surfaceNow.indexOf(op.endSeq ?? op.end)
      if (s !== -1 && e !== -1 && s <= e) surfaceNow.splice(s, e - s + 1)
      surfaceNow.push(ev.seq)
    }
  }
  assert.ok(surfaceNow.length >= 3, `这份会话的表面节点太少（${surfaceNow.length}），换一份再测`)
  console.log(`ok  当前表面：${surfaceNow.length} 个节点`)

  // 官方压缩只压"旧历史"，保留尾部：取表面上前 1/3 作为被替换范围
  const cutIndex = Math.max(1, Math.floor(surfaceNow.length / 3))
  const startSeq = surfaceNow[0]
  const endSeq = surfaceNow[cutIndex - 1]
  const shadowedSeqs = surfaceNow.slice(0, cutIndex)

  let seq = lastSeq
  const officialEvents = [
    { seq: ++seq, type: 'compaction/start', data: { turn: null } },
    {
      seq: ++seq,
      type: 'compaction/summary',
      data: {
        summary: '【官方压缩摘要】这是一段测试用的官方摘要。',
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        shadowedTokenCount: 12345,
        provider: 'test',
        model: 'fake',
      },
    },
    {
      seq: ++seq,
      type: 'user/message',
      data: {
        role: 'user',
        id: `compact-checkpoint-test-${seq}`,
        content: [{ type: 'text', text: '【官方压缩摘要】这是一段测试用的官方摘要。' }],
        source: { kind: 'compact-checkpoint', compactionId: 'test-compaction' },
      },
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [seq - 1],
    },
    { seq: ++seq, type: 'compaction/end', data: {} },
  ]

  const patched = plain + officialEvents.map((ev) => JSON.stringify(ev)).join('\n') + '\n'

  // ── ④ 校验：seq 连续、帧重建一致、表面折叠正确 ──
  readLog(Buffer.from(zstdCompressSync(Buffer.from(patched, 'utf8'))))
  roundtrip(patched)
  console.log('ok  日志安全：追加官方压缩事件后，seq 连续、帧重建一致')

  const folded = []
  for (const line of patched.split('\n').filter((l) => l.trim() !== '')) {
    const ev = JSON.parse(line)
    if (!SURFACE_TYPES.has(ev.type)) continue
    const op = ev.surfaceOp
    if (op === 'append' || op === undefined) { folded.push(ev.seq); continue }
    if (op && op.op === 'replace') {
      const s = folded.indexOf(op.startSeq ?? op.start)
      const e = folded.indexOf(op.endSeq ?? op.end)
      if (s !== -1 && e !== -1 && s <= e) folded.splice(s, e - s + 1)
      folded.push(ev.seq)
    }
  }
  const checkpointEv = officialEvents[2]
  assert.ok(folded.includes(checkpointEv.seq), '折叠后表面里应当有官方检查点')
  for (const old of shadowedSeqs) {
    assert.ok(!folded.includes(old), `被官方压掉的节点 ${old} 不该还在表面上`)
  }
  console.log(`ok  表面折叠：压掉 ${shadowedSeqs.length} 个节点，检查点 ${checkpointEv.seq} 成为新节点`)

  // ── ⑤ 我们的读取分类：官方检查点不能被当成对方原话 ──
  assert.equal(classifyEventKind(checkpointEv), 'official-checkpoint')
  assert.equal(classifyEventKind({ type: 'user/message', data: { source: { kind: 'user' } } }), 'message')
  assert.equal(classifyEventKind({ type: 'user/message', data: { source: { kind: 'model' } } }), 'scaffold')
  assert.equal(classifyEventKind({ type: 'compaction/prune', data: {} }), 'skip')
  assert.equal(classifyEventKind({ type: 'compaction/summary', data: {} }), 'message')
  console.log('ok  读取分类：官方检查点单独识别，不会被当成对方说的话')

  // ── ⑥ 反向：先有我们的载体，再被官方压掉 ──
  let seq2 = seq
  const ourCarrier = {
    seq: ++seq2,
    type: 'user/message',
    data: {
      role: 'user',
      id: `retrace-recall-test-${seq2}`,
      content: [{ type: 'text', text: '[记忆注入]\n我们自己的记忆块' }],
      source: { kind: 'model', provider: 'test', model: 'fake' },
    },
    surfaceOp: { op: 'append' },
  }
  const round2 = patched + JSON.stringify(ourCarrier) + '\n'
  readLog(Buffer.from(zstdCompressSync(Buffer.from(round2, 'utf8'))))
  assert.equal(classifyEventKind(ourCarrier), 'scaffold')

  // 官方第二次压缩把我们的载体一起吞掉
  const folded2 = [...folded, ourCarrier.seq]
  const start2 = folded2[0]
  const end2 = folded2[folded2.length - 2]
  const shadowed2 = folded2.slice(0, folded2.length - 1)
  let seq3 = seq2
  const official2 = [
    { seq: ++seq3, type: 'compaction/start', data: { turn: null } },
    {
      seq: ++seq3,
      type: 'compaction/summary',
      data: {
        summary: '【官方压缩摘要】第二次。',
        shadowedRange: { start: start2, end: end2 },
        shadowedSeqs: shadowed2,
        shadowedTokenCount: 999,
        provider: 'test',
        model: 'fake',
      },
    },
    {
      seq: ++seq3,
      type: 'user/message',
      data: {
        role: 'user',
        id: `compact-checkpoint-test-${seq3}`,
        content: [{ type: 'text', text: '【官方压缩摘要】第二次。' }],
        source: { kind: 'compact-checkpoint', compactionId: 'test-compaction-2' },
      },
      surfaceOp: { op: 'replace', startSeq: start2, endSeq },
      sourceEventSeqs: [seq3 - 1],
    },
    { seq: ++seq3, type: 'compaction/end', data: {} },
  ]
  const round3 = round2 + official2.map((ev) => JSON.stringify(ev)).join('\n') + '\n'
  readLog(Buffer.from(zstdCompressSync(Buffer.from(round3, 'utf8'))))
  roundtrip(round3)
  const folded3 = []
  for (const line of round3.split('\n').filter((l) => l.trim() !== '')) {
    const ev = JSON.parse(line)
    if (!SURFACE_TYPES.has(ev.type)) continue
    const op = ev.surfaceOp
    if (op === 'append' || op === undefined) { folded3.push(ev.seq); continue }
    if (op && op.op === 'replace') {
      const s = folded3.indexOf(op.startSeq ?? op.start)
      const e = folded3.indexOf(op.endSeq ?? op.end)
      if (s !== -1 && e !== -1 && s <= e) folded3.splice(s, e - s + 1)
      folded3.push(ev.seq)
    }
  }
  assert.ok(!folded3.includes(ourCarrier.seq), '我们的载体被官方覆盖后不该还在表面上')
  assert.equal(folded3.filter((s) => s === official2[2].seq).length, 1)
  console.log('ok  共存场景：我们的载体被官方覆盖后正常退出表面，日志依然连续可重建')

  console.log('\n官方压缩兼容性验证全部通过（全程只操作临时副本）。')
} finally {
  rmSync(work, { recursive: true, force: true })
}
process.exit(0)
