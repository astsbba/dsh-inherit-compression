/**
 * dsh-inherit-compression · 压缩
 *
 * 把「上一版记忆 + 锚点之后新增的对话」交给用户指定的模型，按用户自己的提示词
 * 压成一块可以直接塞回会话的前情记忆。只走 ctx.llm，不碰 DSH 自带压缩。
 * 大段输入按对话边界切片滚动合并：限制的是单次请求大小，不是取材范围。
 */

export const DEFAULT_PROMPT = [
  '你是一个长期记忆压缩器，服务对象是一个正在延续的会话。',
  '把给你的这段对话压成一份可以直接塞回会话的「前情记忆」，让读到它的人能毫不费力地接着聊下去。',
  '',
  '必须保留：',
  '1. 人物、称呼、关系、说话习惯，尤其是对方的语气、偏好、雷点。',
  '2. 已经确定的事实、决定、结论、数字、路径、名字、接口名。',
  '3. 正在进行但还没做完的事，以及下一步本来打算做什么。',
  '4. 踩过的坑和已经排除的方案，不要让人再踩一遍。',
  '',
  '必须丢掉：',
  '1. 寒暄、客套、重复确认。',
  '2. 已经作废的中间过程。',
  '3. 大段贴过来的原文，只留它解决了什么。',
  '',
  '写法要求：',
  '- 用第二人称对「正在接着聊的人」说话，不用第三人称转述视角。',
  '- 按主题分段，不按时间流水账。',
  '- 直接给结论和上下文，不要写「用户说」「助手回答」这类壳子。',
  '- 篇幅按信息密度给，一般不超过一千二百字。',
].join('\n')

/**
 * 单次请求能塞多少字。
 *
 * 这个值直接决定压缩要等多久：一次请求 → 模型只回一次；切成八段 → 要回八次，
 * 每段都重新排队等模型，于是三十秒变成三分钟。
 * 实测同一模型整段吞过 66 万字（二十一秒）、79 万字也能一次吃完；
 * 这里放到 100 万字（留出提示词与输出的余量后仍能一口吃下八十万），
 * 绝大多数会话就是一次请求，真超过才切段兜底。
 */
export const DEFAULT_MAX_INPUT_CHARS = 900000
export const INJECT_END_MARK = '[近期对话结束]'

/**
 * 剔掉我们自己贴进用户消息的那一整块「近期对话」，只留下他真正写的正文。
 * 新版认固定结束标记；旧版认两句历史指令；最后的排版兜底只处理历史遗留。
 */
export function stripInjected(text) {
  const raw = String(text ?? '')
  if (!raw.includes('[近期对话]')) return raw
  let out = raw
  out = out.replace(/\[近期对话\][\s\S]*?\[近期对话结束\][ \t]*\n*/g, '')
  out = out.replace(/\[近期对话\][\s\S]*?给出符合当前情境的回答。[ \t]*\n*/g, '')
  out = out.replace(/\[近期对话\][\s\S]*?请你根据上述内容做出符合人设的回答。[ \t]*\n*/g, '')
  out = out.replace(/\[近期对话\][\s\S]*?\n\n\n/g, '')
  return out.trim()
}

/** 记忆载体是 role=user，不能因此把它当成对方原话；摘掉标签还给 prevBlock。 */
export function memoryPayload(text, tag = '[记忆注入]') {
  const clean = stripInjected(text).trim()
  const prefix = String(tag ?? '').trim()
  if (prefix !== '' && clean.startsWith(prefix)) return clean.slice(prefix.length).trim()
  return clean
}

/** 把若干消息拍平成一段纯文本。 */
export function flattenMessages(messages, { tools = true, oneLine = false, compact = false } = {}) {
  const out = []
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    if (!tools && (m.role === 'tool' || m.role === 'system')) continue
    const pieces = []
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b) continue
        if (b.type === 'text' && typeof b.text === 'string') {
          const clean = stripInjected(b.text)
          if (clean.trim() !== '') pieces.push(clean)
        } else if (tools && b.type === 'tool-call') pieces.push(`[调用工具 ${b.name}] ${String(b.arguments ?? '').slice(0, 400)}`)
        else if (b.type === 'image') pieces.push('[图片]')
        else if (b.type === 'file') pieces.push('[文件]')
      }
    }
    let text = pieces.join('\n').trim()
    if (text === '') continue
    if (oneLine || compact) text = text.replace(/[ \t]*\n[\s]*/g, ' ').replace(/\s{2,}/g, ' ').trim()
    if (text === '') continue
    const me = compact ? '<我>' : '我'
    const other = compact ? '<对方>' : '对方'
    const tag = m.role === 'assistant' ? me : m.role === 'user' ? other : m.role === 'tool' ? '工具结果' : '系统'
    const stripped = (oneLine || compact) ? text.replace(/^(我|对方|助手|<我>|<对方>)\s*[：:]\s*/, '') : text
    const body = stripped === '' ? text : stripped
    out.push(compact ? `${tag}${body}` : `${tag}：${body}`)
  }
  return out.join(compact ? '\n' : '\n\n')
}

/**
 * 切成完整覆盖原文的片段。优先落在消息之间的空行，其次换行，最后才硬切。
 * chunks.join('') === 原文，任何字符都不会因为分段被吃掉。
 */
export function chunkConversation(text, maxChars) {
  const raw = String(text ?? '')
  const limit = Math.max(1, Math.floor(Number(maxChars) || 1))
  if (raw === '') return []
  if (raw.length <= limit) return [raw]
  const chunks = []
  let rest = raw
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit)
    if (cut < Math.floor(limit * 0.55)) cut = rest.lastIndexOf('\n', limit)
    if (cut < Math.floor(limit * 0.55)) cut = limit
    // 硬切落在高位代理上会让表情变成半个字符；让开一格，宁可这段短一个码元。
    const code = rest.charCodeAt(cut - 1)
    if (cut > 0 && code >= 0xd800 && code <= 0xdbff) cut -= 1
    if (cut <= 0) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest !== '') chunks.push(rest)
  return chunks
}

/** 从流式响应里攒出完整文本。 */
export async function collectStream(stream) {
  let text = ''
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    if (chunk.type === 'finish' && chunk.reason && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
      // 中断前收到的 text-delta 只是半截摘要，绝不能拿它替换完整原文。
      throw new Error((chunk.reason.failure && chunk.reason.failure.message) || (chunk.reason.kind === 'aborted' ? '模型输出被中断' : '模型调用失败'))
    }
  }
  return text.trim()
}

/** 输出超限时尽量在句读或换行处收，不直接剁在半句话中间。 */
function capMemory(text, maxChars) {
  const raw = String(text ?? '').trim()
  if (!(maxChars > 0) || raw.length <= maxChars) return raw
  const head = raw.slice(0, maxChars)
  let cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'))
  if (cut < Math.floor(maxChars * 0.7)) cut = maxChars
  return head.slice(0, cut).trim()
}

/**
 * 压一次，返回新的记忆块。
 *
 * 单次请求的用户正文不超过 maxInputChars。超过就把新对话切片，每片都和上一版
 * 记忆滚动合并；前一片的输出是后一片的 prevBlock。上一版记忆本身过大时也先切片
 * 滚压，不为了凑上限把它截断。
 */
export async function compressBlock(llm, {
  provider,
  model,
  prompt,
  prevBlock,
  text,
  maxChars = 4000,
  maxInputChars = DEFAULT_MAX_INPUT_CHARS,
  signal,
  onProgress,
}) {
  const systemPrompt = prompt || DEFAULT_PROMPT
  const outputCap = Math.max(500, Math.floor(Number(maxChars) || 4000))
  const inputCap = Math.max(8000, Math.floor(Number(maxInputChars) || DEFAULT_MAX_INPUT_CHARS))
  const chunkCap = Math.max(2000, inputCap - outputCap - systemPrompt.length - 1800)

  const progress = (info) => { try { onProgress?.(info) } catch { /* 进度回调不影响压缩 */ } }

  /** 一次请求跑完一整套 units（滚动合并），返回最终记忆块。 */
  const runUnits = async (units) => {
    let current = String(prevBlock ?? '').trim()
    if (current.length > outputCap) {
      for (const part of chunkConversation(current, chunkCap)) units.unshift({ kind: 'old', text: part })
      current = ''
    }
    const total = units.length
    for (let index = 0; index < total; index += 1) {
      const unit = units[index]
      const sections = []
      if (current !== '') sections.push(`【上一版记忆，需要一并融进新的记忆里】\n${current}`)
      const heading = unit.kind === 'old'
        ? `【上一版记忆较长，这是它的第 ${index + 1}/${total} 段】`
        : total > 1
          ? `【本轮新增的对话 · 第 ${index + 1}/${total} 段】`
          : '【本轮新增的对话】'
      sections.push(`${heading}\n${unit.text}`)
      sections.push(`现在输出合并后的完整记忆，最多 ${outputCap} 字。只输出记忆正文，不要前言，不要代码块围栏。`)
      const body = sections.join('\n\n')
      if (body.length > inputCap) throw new Error(`压缩请求仍超过输入上限：${body.length} > ${inputCap}`)

      let raw = ''
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const stream = llm.stream({
            provider,
            model,
            system: systemPrompt,
            messages: [{ role: 'user', content: [{ type: 'text', text: body }] }],
            temperature: 0.3,
            signal,
          })
          raw = await collectStream(stream)
          break
        } catch (error) {
          const message = String((error && error.message) || error)
          const retryable = /timed?\s*out|ETIMEDOUT|ECONNRESET|fetch failed|网络|超时/i.test(message)
          if (!retryable || attempt === 2 || signal?.aborted) throw error
          progress({ phase: 'retry', part: index + 1, parts: total, inputChars: unit.text.length, error: message })
        }
      }
      if (raw === '') throw new Error('压缩返回了空内容')
      current = capMemory(raw, outputCap)
      progress({ phase: 'part', part: index + 1, parts: total, inputChars: unit.text.length, outputChars: current.length })
    }
    return current
  }

  const whole = String(text ?? '')
  if (whole.trim() === '' && String(prevBlock ?? '').trim() === '') throw new Error('没有可压缩的内容')

  // ① 先整段一次压：这是最快路径（一次请求一次模型往返）。
  //    以前 66 万字整段压只用二十一秒；切成八段就要八次往返，慢到三分钟。
  const singleShot = whole.length + String(prevBlock ?? '').length <= chunkCap
  if (singleShot) return await runUnits([{ kind: 'new', text: whole }])

  // ② 太长才切段兜底，逐段滚动合并。
  const units = []
  for (const part of chunkConversation(whole, chunkCap)) units.push({ kind: 'new', text: part })
  return await runUnits(units)
}
