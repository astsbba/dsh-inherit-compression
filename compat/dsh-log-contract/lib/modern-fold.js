/**
 * DSH 0.3 compatibility shim for dsh-log-contract.
 * DSH 0.3 stopped exporting the pure foldSurface function from @deepseek-ai/dsh-session.
 * This reproduces the v3/v4 surface replay rules for offline validation.
 */
const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

function isEventSeq(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isReplaceOp(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const op = value
  return (
    Object.keys(op).length === 3 &&
    Object.hasOwn(op, 'op') && Object.hasOwn(op, 'startSeq') && Object.hasOwn(op, 'endSeq') &&
    op.op === 'replace' && isEventSeq(op.startSeq) && isEventSeq(op.endSeq)
  )
}

function assertProvenance(event, shadowedSeqs) {
  const raw = event.sourceEventSeqs
  if (event.type === 'assistant/message' && raw !== undefined) {
    throw new Error('assistant/message embeds its source stream and cannot carry sourceEventSeqs')
  }
  const sources = new Set()
  if (raw !== undefined) {
    if (!Array.isArray(raw)) throw new Error(`sourceEventSeqs on event at seq ${event.seq} must be an array when present`)
    if (raw.length === 0 && event.type !== 'assistant/message') {
      throw new Error('sourceEventSeqs must not be empty except on assistant/message')
    }
    for (const source of raw) {
      if (!isEventSeq(source)) throw new Error(`session event "${event.type}" sourceEventSeqs must densely contain non-negative safe integers`)
      if (sources.has(source)) throw new Error('sourceEventSeqs must not contain duplicates')
      sources.add(source)
      if (source >= event.seq) throw new Error(`sourceEventSeqs must reference earlier events: ${source} >= current seq ${event.seq}`)
    }
  }
  const missing = shadowedSeqs.filter((seq) => !sources.has(seq))
  if (missing.length > 0) {
    throw new Error(`surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.join(', ')}`)
  }
}

export function modernFoldSurface(events) {
  const state = { nodes: [], replaceGeneration: 0 }
  const replacements = []
  for (const [index, event] of events.entries()) {
    if (event.seq !== index) {
      throw new Error(`session event seq ${event.seq} is not contiguous; expected ${index}`)
    }
    const eligible = SURFACE_EVENT_TYPES.has(event.type)
    if (!eligible) {
      if (event.surfaceOp !== undefined) {
        throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry surfaceOp`)
      }
      if (event.sourceEventSeqs !== undefined) {
        throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry sourceEventSeqs`)
      }
      continue
    }
    const op = event.surfaceOp
    if (op === undefined) {
      throw new Error(`session event "${event.type}" is surface-eligible and requires a surfaceOp marker`)
    }
    if (op === 'append') {
      assertProvenance(event, [])
      state.nodes.push(event.seq)
      continue
    }
    if (!isReplaceOp(op)) {
      throw new Error(`session event "${event.type}" carries an invalid replace surfaceOp`)
    }
    const startIdx = state.nodes.indexOf(op.startSeq)
    const endIdx = state.nodes.indexOf(op.endSeq)
    if (startIdx === -1) throw new Error(`surface replace: start seq ${op.startSeq} not found in surface`)
    if (endIdx === -1) throw new Error(`surface replace: end seq ${op.endSeq} not found in surface`)
    if (startIdx > endIdx) {
      throw new Error(`surface replace: start seq ${op.startSeq} (index ${startIdx}) is after end seq ${op.endSeq} (index ${endIdx})`)
    }
    const shadowedSeqs = state.nodes.slice(startIdx, endIdx + 1)
    assertProvenance(event, shadowedSeqs)
    if (event.type === 'tool/result' && shadowedSeqs.length !== 1) {
      throw new Error('tool/result surface replacement must rewrite exactly one current node')
    }
    state.nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    state.replaceGeneration += 1
    replacements.push({ seq: event.seq, start: op.startSeq, end: op.endSeq, shadowedSeqs })
  }
  return { nodes: [...state.nodes], replacements }
}
