/**
 * 继承功能自检：不碰真实会话、不调真实模型。
 *   node selftest-inherit.mjs
 */
import assert from 'node:assert/strict'
import {
  chunkConversation,
  collectStream,
  compressBlock,
  flattenMessages,
  memoryPayload,
  stripInjected,
  INJECT_END_MARK,
} from './lib/inherit-compress.js'
import { triggerLineFor } from './lib/inherit.js'

// ① 分段必须完整覆盖原文，每段不越界。
const source = Array.from({ length: 300 }, (_, i) => `对方：第 ${i} 句 ${'甲乙丙丁'.repeat(30)}`).join('\n\n')
const chunks = chunkConversation(source, 5000)
assert.ok(chunks.length > 2)
assert.equal(chunks.join(''), source)
assert.ok(chunks.every((part) => part.length > 0 && part.length <= 5000))
console.log(`ok  分段完整：${source.length} 字 → ${chunks.length} 段，逐字还原一致`)

// ② 新版结束标记与旧版注入块都要剥干净，只留下对方真正写的正文。
const original = '哥，这句才是我真正发的。\n第二行也留着。'
const wrapped = `[近期对话]\n<对方>旧话\n<我>旧答复\n\n任意自定义指令\n\n${INJECT_END_MARK}\n\n${original}`
assert.equal(stripInjected(wrapped), original)
const legacy = `[近期对话]\n旧话\n\n以上是你与对方近期的对话记录，下面是对方当前发送的消息。请结合注入的记忆和近期对话，自然延续此前的交流。在保持核心人设的基础上，根据后续经历、关系变化及记忆内容动态更新和调整当前人设，并严格仿照近期对话中的说话方式、语气和表达习惯，给出符合当前情境的回答。\n\n\n${original}`
assert.equal(stripInjected(legacy), original)
assert.equal(flattenMessages([{ role: 'user', content: [{ type: 'text', text: wrapped }] }]), `对方：${original}`)
assert.equal(memoryPayload('[记忆注入]\n我是空可，这是上一版记忆。'), '我是空可，这是上一版记忆。')
console.log('ok  注入剥除：新版、旧版都只留正文；旧记忆不再冒充对方原话')

// ③ 假模型逐次滚压：所有原文都送进去，每次请求都不超上限，prevBlock 逐棒交接。
function fakeLlm(calls, { failFirst = false } = {}) {
  return {
    stream(options) {
      const index = calls.length
      calls.push(options)
      return (async function* () {
        if (failFirst && index === 0) throw new Error('Request timed out.')
        yield { type: 'text-delta', text: `第 ${index + 1} 棒合并记忆` }
      })()
    },
  }
}

const calls = []
const progress = []
const result = await compressBlock(fakeLlm(calls), {
  provider: 'test',
  model: 'fake',
  prompt: '测试提示词',
  prevBlock: '上一版记忆',
  text: source,
  maxChars: 800,
  maxInputChars: 8000,
  onProgress: (p) => progress.push(p),
})
assert.equal(result, `第 ${calls.length} 棒合并记忆`)
assert.ok(calls.length > 2)
for (const [index, call] of calls.entries()) {
  const body = call.messages[0].content[0].text
  assert.ok(body.length <= 8000, `第 ${index + 1} 次请求 ${body.length} 字超限`)
  if (index === 0) assert.ok(body.includes('【上一版记忆'))
  else assert.ok(body.includes(`第 ${index} 棒合并记忆`))
}
const fed = progress.filter((p) => p.phase === 'part').reduce((sum, p) => sum + p.inputChars, 0)
assert.equal(fed, source.length)
console.log(`ok  滚动压缩：${calls.length} 次请求全部 ≤8000 字，${fed} 字原文全部送入`)

// ④ 上一版记忆自身超长也不能截断，照样切片进入。
const longCalls = []
const longProgress = []
const longPrevious = '旧'.repeat(13000)
await compressBlock(fakeLlm(longCalls), {
  provider: 'test', model: 'fake', prompt: '短', prevBlock: longPrevious, text: source,
  maxChars: 800, maxInputChars: 8000, onProgress: (p) => longProgress.push(p),
})
const longFed = longProgress.filter((p) => p.phase === 'part').reduce((sum, p) => sum + p.inputChars, 0)
assert.equal(longFed, source.length + longPrevious.length)
assert.ok(longCalls.every((call) => call.messages[0].content[0].text.length <= 8000))
console.log('ok  超长旧记忆：也完整切片，未按输出上限截掉')

// ⑤ 超时重试一次，重试后正常交棒。
const retryCalls = []
await compressBlock(fakeLlm(retryCalls, { failFirst: true }), {
  provider: 'test', model: 'fake', text: '一小段对话', maxInputChars: 8000,
})
assert.equal(retryCalls.length, 2)
console.log('ok  超时恢复：首次超时后重试一次并成功')

// ⑤-b 中断流只能判失败，半截 text-delta 不得当摘要返回。
await assert.rejects(
  () => collectStream((async function* () {
    yield { type: 'text-delta', text: '写到一半的旧记忆' }
    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '用户中断' } } }
  })()),
  /用户中断/,
)
console.log('ok  中断拒收：aborted 后的半截文本不会进入记忆载体')

// ⑤-c 标题清理只认旧会话编号与插件名，普通括号标题原样保留。
const { stripTitlePrefix } = await import('./lib/title-prefix.js')
assert.equal(stripTitlePrefix('[项目笔记] 周末计划'), '[项目笔记] 周末计划')
assert.equal(stripTitlePrefix('[IMPORTANT] 别动'), '[IMPORTANT] 别动')
assert.equal(stripTitlePrefix('[a1b2c3d4] 旧会话'), '旧会话')
assert.equal(stripTitlePrefix('【retrace】旧会话'), '旧会话')
console.log('ok  标题边界：普通标题不动，旧编号与插件前缀才清理')

// ⑥ 自动触发线的纯逻辑：窗口、百分比、上下边界。
assert.equal(triggerLineFor(1000000, 70), 700000)
assert.equal(triggerLineFor(null, 70), null)
assert.equal(triggerLineFor(0, 70), null)
assert.ok(699999 < triggerLineFor(1000000, 70))
assert.ok(700000 >= triggerLineFor(1000000, 70))
console.log('ok  触发线：100 万窗口 × 70% = 70 万，窗口缺失时不触发')

console.log('\n全部自检通过。')
