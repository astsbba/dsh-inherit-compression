/**
 * dsh-retrace — Version index fold (pure, zero imports).
 *
 * Rewritten per PLAN.md v0.3: the old "hand-written
 * VersionIndex service + custom jsonl index" design is scrapped. This module
 * is the pure fold consumed by the official `ctx.sessionProjections`
 * projection unit (lib/projection/versions.js) — the framework owns the
 * session/event subscription, the per-session watermark cache, checkpoint
 * persistence and cold-read restore; this file owns only deterministic state
 * transitions over one session's committed events.
 *
 * Boundary semantics mirror the official surface fold (`foldSurface` in
 * `@deepseek-ai/dsh-session/surface`): an append pushes the event seq onto
 * the surface; a replace splices [start..end] out and inserts the
 * replacement's own seq. Every replacement event closes a "version" — our
 * markers (recall / edit / regenerate / restore), compaction checkpoints, or
 * any other future surface replacer. Between two boundaries the fold also
 * accumulates the session's touched files (parsing tool calls and tool
 * results), so each version records what artifacts changed in its window.
 *
 * The state is plain JSON only (arrays, no Set/Map) so the projection cache
 * can persist it verbatim (`dsh-session-projection-cache` validates rows
 * with `z.json()`).
 */

import { carrierContentText, carrierLegacyText, carrierAuditSeq, isCarrierMarkerEvent, isLegacyMarkerEvent, spanRangeOf } from './marker-carrier.js'

export const MARKER_ID_PREFIX = 'retrace'

/**
 * Every marker-id prefix this build can classify. `MARKER_ID_PREFIX` is the
 * prefix NEW markers are written with; the rest are LEGACY prefixes from
 * earlier plugin names (dsh-message-editor). RENAME RULE: when the plugin
 * changes identity again, keep the retired prefix here so markers written
 * under the previous name keep classifying correctly.
 */
export const MARKER_ID_PREFIXES = [MARKER_ID_PREFIX, 'message-editor']

/** Timeline keeps the most recent N versions; full history stays replayable from the log. */
export const VERSION_LIMIT = 200

// ---------------------------------------------------------------------------
// Official-equivalent predicates
// ---------------------------------------------------------------------------
// Semantics copied from the official contracts (not code) and locked by unit
// tests, so this module stays import-free and runnable in every realm:
//   isReplacementSurfaceEvent — @deepseek-ai/dsh-session/surface
//   isCompactCheckpointSource — @deepseek-ai/dsh-compaction/checkpoint

// 面词表以**内核**为单一真相:@deepseek-ai/dsh-session 的 lib/types/surface.js
// `SURFACE_EVENT_TYPES` = 5 型(system/developer/user/assistant/tool-result),
// `isSurfaceEvent` = 该 5 型 且 带 surfaceOp 标记。这里照抄同型(test/
// session-v4-vocab.test.js 把本模块谓词与内核谓词逐型对照,词表漂移即红)。
// 历史:v3 基座(DSH Desktop 2.0.9 / dsh-session 0.1.5-rc.1)的 eligibility 表
// 一度漏掉 `system/message`(v3 会话语料里 system/message replace 实有 9 条),
// forkmap 少算面节点;v4 再补 `developer/message`。replace 区间形状 v0 {start,end} /
// v3 {startSeq,endSeq} 两种都由 marker-carrier#spanRangeOf 读。
const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

/** Whether an event is surface-eligible AND carries a surfaceOp marker. */
export function isSurfaceEvent(event) {
  return SURFACE_EVENT_TYPES.has(event?.type) && event.surfaceOp !== undefined
}

/** Whether an event shadowed an existing surface range (append is the only non-replacement). */
export function isReplacementSurfaceEvent(event) {
  return isSurfaceEvent(event) && event.surfaceOp !== 'append'
}

/** Whether a message source identifies a compaction checkpoint (`plugin: compact`). */
export function isCompactCheckpointSource(source) {
  return Boolean(source) && source.kind === 'plugin' && source.plugin === 'compact'
}

/** Map a marker event id prefix to a user-facing version kind. */
export function kindFromMarkerId(id) {
  if (typeof id !== 'string') return 'edit'
  for (const p of MARKER_ID_PREFIXES) {
    const prefix = `${p}-`
    if (!id.startsWith(prefix)) continue
    const op = id.slice(prefix.length).split('-')[0]
    if (op === 'recall' || op === 'edit' || op === 'regenerate' || op === 'restore') return op
  }
  return 'edit'
}

/**
 * Classify a replacement boundary event into a version kind.
 * 1. our carriers — the two-segment shape (`user/message` + replace + id
 *    `retrace-<op>-…`) and the legacy shape (`assistant/message` + `data.editor`);
 * 2. compaction checkpoints are user/message with the `plugin: compact` source;
 * 3. anything else is a generic `replace`.
 * 两种形态的规则来自 lib/marker-carrier.js(单一真相),本模块只分类。
 */
export function classifyBoundaryKind(event) {
  if (isLegacyMarkerEvent(event)) return kindFromMarkerId(event.data?.message?.id)
  if (isCarrierMarkerEvent(event)) return kindFromMarkerId(event.data?.id)
  if (isCompactCheckpointSource(event?.data?.source)) return 'compaction'
  return 'replace'
}

// ---------------------------------------------------------------------------
// Touched-file extraction (pure)
// ---------------------------------------------------------------------------

/** Tool name → write intent. Unknown tools are ignored unless meta.path says otherwise. */
const WRITE_TOOLS = /(?:^|\.)(fs\.(?:write|edit|create|append)|edit|patch|apply-patch)(?:$|\.)/i
const DELETE_TOOLS = /(?:^|\.)(fs\.(?:remove|delete|rename)|rm|del)(?:$|\.)/i

function classifyToolIntent(name) {
  if (typeof name !== 'string') return null
  if (DELETE_TOOLS.test(name)) return 'delete'
  if (WRITE_TOOLS.test(name)) return 'write'
  return null
}

/** Map a window file entry to its version mode against the previous versions. */
function fileMode(state, path, window) {
  if (window.intent === 'delete') return 'deleted'
  return state.knownFiles.includes(path) ? 'modified' : 'created'
}

/**
 * The seqs a boundary reports as replaced (for `what.replaced`):
 * the live splice's shadowed nodes when the span was on the surface, else the
 * marker's own citation with its audit-seq guide item removed (the audit is not
 * a message; `carrierAuditSeq` is the read-side predicate for that item).
 * @param {object} event
 * @param {number[]|null} shadowedSeqs
 * @returns {number[]}
 */
export function replacedSeqsOfBoundary(event, shadowedSeqs) {
  if (Array.isArray(shadowedSeqs)) return shadowedSeqs
  const cited = Array.isArray(event?.sourceEventSeqs)
    ? event.sourceEventSeqs.filter((seq) => Number.isSafeInteger(seq))
    : []
  const audit = carrierAuditSeq(event)
  return audit === null ? cited : cited.filter((seq) => seq !== audit)
}

function extractMarkerText(event, kind) {
  if (kind === 'compaction') return ''
  // 旧形态:editor.text(被替换原文摘要)。
  // 新形态:原文不再随载体存储(改由读端从日志按需派生)⇒ 取第 2 段 content 的
  // 留痕/摘要文本(撤回说明,或业务侧派生的人读摘要文本),它就是该边界在时间线上的说明。
  const legacy = carrierLegacyText(event)
  if (legacy) return legacy
  return carrierContentText(event)
}

/**
 * Close a version at a replacement boundary (window files frozen, window cleared).
 *
 * `shadowedSeqs` are the surface seqs the splice removed (surface order). The
 * fold records only the boundary itself; the human-readable digest of WHAT it
 * replaced is built from the log at operation time and stored as the plugin's
 * own artifact (lib/boundary-what.js + lib/llm-summary.js), so neither the wire
 * nor the durable checkpoint carries it.
 */
function freezeVersion(state, event, shadowedSeqs = null) {
  const boundarySeq = event.seq
  const kind = classifyBoundaryKind(event)
  const files = Object.entries(state.windowFiles)
    .map(([path, window]) => ({ path, mode: fileMode(state, path, window) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const record = {
    versionId: `v${boundarySeq}`,
    boundarySeq,
    createdAt: typeof event.time === 'number' ? event.time : 0,
    kind,
    markerText: extractMarkerText(event, kind),
    touchedFiles: files,
    messageCount: state.surface.length,
    git: null,
  }
  const versions = [...state.versions, record]
  if (versions.length > VERSION_LIMIT) versions.splice(0, versions.length - VERSION_LIMIT)
  const knownFiles = [...state.knownFiles]
  for (const file of files) {
    if (!knownFiles.includes(file.path)) knownFiles.push(file.path)
  }
  return { ...state, versions, windowFiles: {}, knownFiles }
}
