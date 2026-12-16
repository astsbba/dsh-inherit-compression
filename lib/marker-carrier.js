/**
 * dsh-retrace — lib/marker-carrier.js
 *
 * 「遮蔽载体」= 两段结构 —— **读端与写端共用的唯一形状真相**(零 import,纯函数)。
 *
 * 为什么载体改成两段(依据两段载体设计阶段 1.1,官方源码到行):
 * - `assistant/message` 作载体结构性出局:官方 v3 树不接受它带 provenance
 *   (`dsh-session/lib/index.js` —— assistant/message embeds its source stream),
 *   v1→v2 迁移边又无条件剥掉它的 `sourceEventSeqs` ⇒ 今天的遮蔽能力是 v0 独有;
 * - `user/message` 是四种 surface-eligible 类型里唯一能做「任意多节点区间替换」的
 *   (`tool/result` 限单节点,`system/message` v0 无此类型/须匹配打开中 step);
 * - 官方自己就是两段:`dsh-compaction-basic` 写 `compaction/summary`(log-only 审计)
 *   + `user/message`(真正替换);`dsh-compaction-tool-result-pruner` 同理。
 *
 * 形状(第 1 段先写,第 2 段后写——两者都引用更早 seq):
 *   第 1 段 `compaction/prune`(log-only,不投影):
 *     data = { shadowedRange:{start,end}, shadowedSeqs:[…], shadowedTokenCount:n }
 *     —— 官方词表把 data 定为**精确三成员**(无 optional/opaque)⇒ 多一个成员即被拒;
 *        且该类型非 surface-eligible ⇒ 带 surfaceOp/sourceEventSeqs 会在运行时抛错。
 *   第 2 段 `user/message`(真正遮蔽):
 *     data = { role, id, content, source }(官方词表同样精确四成员)
 *     surfaceOp = {op:'replace',start,end}(v0)/ {op:'replace',startSeq,endSeq}(v3)
 *     sourceEventSeqs = [<第 1 段 seq>, …全部被遮蔽节点]
 *     source.kind = 'model'(≠'user':见下)
 *
 * ⭐ 轮边界:轮边界谓词(`isRoundBoundaryEvent`)只认 `data.source.kind === 'user'`。
 * 载体若写 `kind:'user'` 就会被当成「真实用户输入」→ 切分交换轮 → round/tail 遮蔽
 * 段整体偏移(实测官方**不拦**,照样 load 且能力看着正常)。故载体一律 `kind:'model'`
 * (官方 `messageSourceValue` 对 `kind:'model'` 只要求 provider/model 非空串,与
 * message 角色无关 ⇒ 合法;v2→v3 的 SOURCE_KINDS 同样含 'model')。
 *
 * 关联读法(本文件即规则) —— **写侧 / 读侧分别如实**:
 *   写侧:`sourceEventSeqs = [<第 1 段 seq>, …全部被遮蔽节点]`(审计 seq 置首,权威);
 *   读侧:兼容**不含审计 seq 的历史形态** —— 该形态靠「审计段与载体段**紧邻**
 *         (审计.seq = 载体.seq − 1)且 `审计.shadowedRange === 载体的 surfaceOp 区间`」
 *         判定,**不可仅凭区间一致**:否则"审计段在、载体段在很远处或根本不存在"的
 *         真孤儿会被误判成成对 —— 容错反而掩盖要检出的缺陷。
 *         三选一判成对 = `isAuditPairedWithCarrier`(纯谓词)/ `pairedAuditOf`(带读取器)。
 * 被遮蔽节点 = 该数组里**从区间起点起**的连续段(有审计引导项时审计 seq 在区间之外,
 * 先于写入、数值上也更大)。旧形态(assistant/message + data.editor)的
 * `sourceEventSeqs` 本就以 `surfaceOp.start` 开头 ⇒ 切片结果 = 原数组。
 *
 * 纯模块:零 import、零平台依赖(动态插件 realm 可 inline,浏览器/Node 同构)。
 */

/**
 * 本插件 marker id 前缀清单(NEW markers 用第一个;其余是历史插件名,改名后仍须能识别)。
 *
 * ⚠️ 这里只导出**清单**、不导出单数常量:本模块与 host-core 会被 inline 进同一个
 * 动态插件作用域(generate-dynamic 逐个 strip import/export),而 host-core 已导出
 * `MARKER_ID_PREFIX`(公开面 ./host-core 的一部分)⇒ 同名再声明即 `Identifier …
 * has already been declared`。两份取值由单测钉住相等(test/marker-carrier.test.js)。
 */
export const MARKER_ID_PREFIXES = ['retrace', 'message-editor']

/** 第 1 段(审计载体,log-only)。 */
export const AUDIT_EVENT_TYPE = 'compaction/prune'
/** 第 1 段 data 的精确成员(官方词表,一个都不能多)。 */
export const AUDIT_DATA_KEYS = ['shadowedRange', 'shadowedSeqs', 'shadowedTokenCount']

/** 第 2 段(遮蔽载体,surface)。 */
export const CARRIER_EVENT_TYPE = 'user/message'
/** 第 2 段 data 的精确成员(官方词表,一个都不能多)。 */
export const CARRIER_DATA_KEYS = ['role', 'id', 'content', 'source']
/** 第 2 段的 source.kind(见文件头「轮边界」)。 */
export const CARRIER_SOURCE_KIND = 'model'

/**
 * 留痕文案(定稿形态,不带品牌前缀)——遮蔽在模型上下文里留一句人读说明:
 * 读者应理解为「撤回痕迹」,而非「用户发了空消息」。
 * 依据:实测 `content: []` 会投影成一条 `role:'user', len:0` 的空消息(误读为
 * 用户发了空消息);带说明文本则读者读到撤回痕迹。
 *
 * 就事论事说「撤回」——**去掉"归档"措辞**。
 * 「归档」在真机上是误导:内容既没有归档、也不是只读,它就在日志里,而且这条
 * marker 上的「恢复显示」按钮能真的把它找回来(见 host-core 的 unhide /
 * UNHIDE_TRACE_TEXT)。⚠️ 历史日志里的旧文案(『…原消息已归档…』)仍然存在 ⇒
 * 读端规则不能只认新串:lib/summary-gate.js 的 PLACEHOLDER_PATTERNS 同时保留旧串。
 *
 * 【本 fork 改动 2026-11-15】正文改成零宽空格,不再写人读说明。
 * 原因:这是**模型上下文里那条占位消息的正文**,旧文案等于当着模型的面说
 * 「此处内容已被撤回」——模型读得到,于是撤回几次之后它会反过来问
 * 「你为什么要撤回消息」(用户实测)。零宽空格既非空 content(不会投影成
 * 一条 len:0 的空白用户消息),又几乎不可见,模型不会顺着这句话问下去。
 * 界面上的撤回标记与「恢复显示」不受影响:那些是客户端按 marker 类型自己
 * 渲染的,不读这条正文。旧文案仍被 summary-gate 认作占位。
 */
export const TRACE_TEXT = '\u200B'

// ─────────────────────────────────────────────────────────────────────────────
// 自动收起默认关闭(需显式开启)
//
// true = 被判定为「自动收起来源」的 marker 在最底层写入器处直接拒写
// (手动 recall / edit / regenerate 与用户显式折叠照常写)。调度器侧同一开关;
// 开启自动收起需两处一起解除。
export const AUTOFOLD_HARD_DISABLED = true

/**
 * 判定「自动收起来源」:op = 'fold' 且(调用方自报自动来源,或未显式声明用户发起)。
 *
 * - 用户发起 = `meta.userInitiated === true`(手动 fold 入口打标);
 * - 自动来源 = `meta.autoFoldSource === true`(自动层打标;与 userInitiated 冲突时
 *   按自动来源处理,fail-closed);
 * - 未打标的 fold(未知调用方)同样按自动来源处理(fail-closed);
 * - 其余 op(recall / edit / regenerate / restore)不属于折叠,恒 false。
 * @param {{op?: string, userInitiated?: boolean, autoFoldSource?: boolean}} meta
 * @returns {boolean}
 */
export function isAutoFoldSource(meta) {
  if (String(meta?.op ?? '') !== 'fold') return false
  return meta?.autoFoldSource === true || meta?.userInitiated !== true
}

/** 该 id 是否为本插件 marker id(当前或历史前缀)。 */
export function isMarkerId(id, prefixes = MARKER_ID_PREFIXES) {
  return typeof id === 'string' && prefixes.some((p) => id.startsWith(`${p}-`))
}

/**
 * surfaceOp 的区间端点(双形状探测,读端宽进)。
 * v0 运行时 = `{op,start,end}`;v3 运行时 = `{op,startSeq,endSeq}`。
 * 两棵树都要求键数**精确为 3** 且键名精确 ⇒ 混写(同时带 start 与 startSeq)
 * 在这里一并被拒(返回 null),交由调用方按下标/形状自行判定。
 * @returns {{start:number, end:number}|null}
 */
export function spanRangeOf(surfaceOp) {
  if (!surfaceOp || typeof surfaceOp !== 'object' || Array.isArray(surfaceOp)) return null
  if (surfaceOp.op !== 'replace') return null
  const keys = Object.keys(surfaceOp)
  if (keys.length !== 3) return null
  const sorted = [...keys].sort().join(',')
  const v0 = sorted === 'end,op,start'
  const v3 = sorted === 'endSeq,op,startSeq'
  if (!v0 && !v3) return null
  const start = v0 ? surfaceOp.start : surfaceOp.startSeq
  const end = v0 ? surfaceOp.end : surfaceOp.endSeq
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  return { start, end }
}

/**
 * 第 2 段(遮蔽载体)判定:user/message + replace + 本插件 marker id。
 * 旧形态(assistant/message + `data.editor`)由 `isLegacyMarkerEvent` 单独判定
 * ——读端两种形态并存(历史日志里旧 marker 仍在,识别不得因改造而失效)。
 */
export function isCarrierMarkerEvent(event) {
  if (event?.type !== CARRIER_EVENT_TYPE) return false
  if (!spanRangeOf(event.surfaceOp)) return false
  return isMarkerId(event.data?.id)
}

/** 旧形态判定(2026-09 改造前的 marker:assistant/message + data.editor)。 */
export function isLegacyMarkerEvent(event) {
  return event?.type === 'assistant/message' && Boolean(event?.data?.editor)
}

/**
 * 第 1 段(审计事件)的 seq —— 第 2 段 `sourceEventSeqs` 的首元素(无则 null)。
 *
 * ⚠️ 该定位**依赖顶层数组**:顶层被事件管道整条剥掉时它必然返回 null(见
 * `carrierShadowedSeqs` 的兜底链——那里不靠本函数也能取到被遮蔽段)。
 */
export function carrierAuditSeq(event) {
  const range = spanRangeOf(event?.surfaceOp)
  const seqs = Array.isArray(event?.sourceEventSeqs) ? event.sourceEventSeqs : null
  if (!range || !seqs || seqs.length === 0) return null
  if (seqs[0] === range.start) return null // 旧形态/无审计引用:首元素即区间起点
  return Number.isSafeInteger(seqs[0]) ? seqs[0] : null
}

/**
 * 客户端「审计上下文」的 kind —— 第 1 段审计事件的读端上下文(见本文件末尾的
 * `auditContextDefinition`)。
 */
export const AUDIT_CONTEXT_KIND = 'retrace-audit'

/** 第 1 段 data 的**识别**规则(只认形状,不抛;与 contract.js 的断言同词表)。 */
function isAuditData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const keys = Object.keys(data)
  if (keys.length !== AUDIT_DATA_KEYS.length) return false
  if (!AUDIT_DATA_KEYS.every((key) => Object.hasOwn(data, key))) return false
  const range = data.shadowedRange
  if (!range || typeof range !== 'object' || Array.isArray(range)) return false
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) return false
  const seqs = data.shadowedSeqs
  return Array.isArray(seqs) && seqs.length > 0 && seqs.every((seq) => Number.isSafeInteger(seq))
}

/** 第 1 段事件(或它的 data)是否带本插件可识别的审计形状。 */
export function isAuditEvent(eventOrData) {
  const data = eventOrData && typeof eventOrData === 'object' && 'data' in eventOrData ? eventOrData.data : eventOrData
  return isAuditData(data)
}

/**
 * 从第 1 段审计记录取「被遮蔽 seq」——**校验后才采用**。
 *
 * 规则(缺一不采用,返回 []):① 审计记录的 `shadowedRange` 与载体区间逐值相等
 * (官方 shadow-price 协议本身就是按区间配对 claim;区间不等 = 不是本载体的审计段
 * —— 官方 `compaction-tool-result-pruner` 也写 `compaction/prune`,两侧同词表,
 * 因此**区间相等是区分「谁写的」的唯一规则**);② `shadowedSeqs` 非空且首尾 === 区间
 * 端点(官方语义约束:列全被遮蔽节点)。
 * @param {object} audit - 第 1 段事件,或它的 data(客户端读者只拿得到 data)
 * @param {object} event - 第 2 段载体(提供区间)
 * @returns {number[]} 不采用时 []
 */
export function shadowedSeqsOfAudit(audit, event) {
  const range = spanRangeOf(event?.surfaceOp)
  if (!range) return []
  const data = audit && typeof audit === 'object' && 'data' in audit ? audit.data : audit
  if (!isAuditData(data)) return []
  if (data.shadowedRange.start !== range.start || data.shadowedRange.end !== range.end) return []
  const seqs = data.shadowedSeqs.slice()
  if (seqs[0] !== range.start || seqs[seqs.length - 1] !== range.end) return []
  return seqs
}

/**
 * 读侧「审计段 ↔ 载体段」配对判定(单一真相;见下方判定口径)。
 *
 * **写侧规范(权威)**:`sourceEventSeqs[0] = 审计段 seq`。读侧为兼容历史形态采用
 * 三选一 —— 但**容错不得丢掉紧邻性**:
 *   ① `sourceEventSeqs[0] === 审计段.seq`(现行写侧形态);
 *   ② 审计段.seq **出现在** `sourceEventSeqs` 中(非首位;未来若有人放后面);
 *   ③ 历史形态(顶层数组只含区间节点、不含审计 seq,甚至整条被管道剥掉)⇒
 *      **审计段与载体段紧邻**(`载体.seq === 审计.seq + 1`)**且**
 *      `审计.shadowedRange === 载体 surfaceOp 区间`。
 *
 * ⚠️ 第 ③ 条**同时**要求紧邻 + 区间一致:只认区间一致会把"审计段在、载体段在很远处
 * 或根本不存在"的真孤儿误判为成对 —— 容错把要检出的缺陷掩盖掉,是唯一不可接受的
 * 结果。写侧 `assertPairing` **保持严格**(我们自己永远写审计首位,不该容忍自己的偏差)。
 *
 * @param {object} audit - 候选审计事件(`compaction/prune`)
 * @param {object} carrier - 候选载体事件(`user/message` + replace + 本插件 marker id)
 * @returns {{paired: boolean, via: 'ref-first'|'ref-anywhere'|'adjacent-range'|null}}
 */
export function isAuditPairedWithCarrier(audit, carrier) {
  if (!isAuditEvent(audit) || !isCarrierMarkerEvent(carrier)) return { paired: false, via: null }
  const auditSeq = Number.isSafeInteger(audit.seq) ? audit.seq : null
  const seqs = Array.isArray(carrier.sourceEventSeqs)
    ? carrier.sourceEventSeqs.filter((seq) => Number.isSafeInteger(seq))
    : []
  if (auditSeq !== null && seqs.length > 0 && seqs[0] === auditSeq) return { paired: true, via: 'ref-first' }
  if (auditSeq !== null && seqs.includes(auditSeq)) return { paired: true, via: 'ref-anywhere' }
  // ③ 历史形态:紧邻 + 区间一致(**两条都要**)
  const range = spanRangeOf(carrier.surfaceOp)
  if (auditSeq === null || !range || !Number.isSafeInteger(carrier.seq)) return { paired: false, via: null }
  if (carrier.seq !== auditSeq + 1) return { paired: false, via: null }
  const data = audit.data
  if (!isAuditData(data)) return { paired: false, via: null }
  if (data.shadowedRange.start !== range.start || data.shadowedRange.end !== range.end) return { paired: false, via: null }
  return { paired: true, via: 'adjacent-range' }
}

/**
 * 载体的配对审计段(读侧入口;带按 seq 取事件的读取器)。
 *
 * 候选顺序:先按 `sourceEventSeqs`(① 首位 / ② 任意位),再按**紧邻**(③)。
 * 每个候选都用 `isAuditPairedWithCarrier` 判定 —— 判定逻辑只有一份。
 * @param {object} carrier
 * @param {(seq:number)=>object|undefined} eventAt
 * @returns {{seq:number, event:object, via:string}|null}
 */
export function pairedAuditOf(carrier, eventAt) {
  if (typeof eventAt !== 'function') return null
  const seqs = Array.isArray(carrier?.sourceEventSeqs)
    ? carrier.sourceEventSeqs.filter((seq) => Number.isSafeInteger(seq))
    : []
  const adjacent = Number.isSafeInteger(carrier?.seq) ? carrier.seq - 1 : null
  const candidates = [...new Set([...seqs, ...(adjacent === null ? [] : [adjacent])])]
  for (const seq of candidates) {
    const audit = eventAt(seq)
    const verdict = isAuditPairedWithCarrier(audit, carrier)
    if (verdict.paired) return { seq, event: audit, via: verdict.via }
  }
  return null
}

/**
 * 审计段是否**被某个载体配对**(孤儿判定的唯一规则;同上判定口径)。
 * 孤儿 = `!isAuditPairedWithSomeCarrier(audit, log)`。
 * @param {object} audit
 * @param {object[]} carriers - 日志里全部载体候选
 * @returns {{paired: boolean, via: string|null, carrierSeq: number|null}}
 */
export function isAuditPairedWithSomeCarrier(audit, carriers) {
  for (const carrier of carriers) {
    const verdict = isAuditPairedWithCarrier(audit, carrier)
    if (verdict.paired) return { paired: true, via: verdict.via, carrierSeq: Number.isSafeInteger(carrier.seq) ? carrier.seq : null }
  }
  return { paired: false, via: null, carrierSeq: null }
}

/**
 * 客户端侧的审计上下文定义(Cordis Conversation Definition)——**只参与取值,不建视图**
 * (无 target/buildViewNode ⇒ 不产生任何对话行;定义注册与匹配由 `register` 服务按
 * kind 收敛,读端用 `reader.previous(AUDIT_CONTEXT_KIND)` 取本载体之前那一条审计上下文)。
 *
 * 为什么客户端需要它:客户端只能按 kind 取**相邻上下文**,没有「按 seq 取任意事件」的
 * 接口 ⇒ 顶层 `sourceEventSeqs` 一旦被事件管道剥掉,载体自身再也拼不出被遮蔽集合
 * (0.4.12 的 `data.shadowedSeqs` 冗余已随官方词表收紧而取消)。
 */
export function auditContextDefinition() {
  return {
    kind: AUDIT_CONTEXT_KIND,
    match: (event) => (event?.type === AUDIT_EVENT_TYPE && isAuditData(event.data)
      ? { id: `audit:${Number(event.seq)}`, role: 'start' }
      : null),
    start: (_context, match) => match.event.data,
    update: (context) => context.state,
  }
}

/**
 * 载体的**被遮蔽 seq 列表**(单一取值口径)。
 *
 * 读法:从 `sourceEventSeqs` 里**区间起点**那一项起截(审计 seq 在区间之外);
 * 找不到区间起点(无 surfaceOp / 旧数据缺失)时原样返回,保持 0.4.x 的口径。
 *
 * 兜底链(顶层 provenance 被事件管道剥掉/截断时;取自 `pairedAuditOf` 的配对审计,
 * 再经 `shadowedSeqsOfAudit` 要求区间**端点吻合**,与官方语义约束同规则):
 *   ① 引用:审计 seq 在 `sourceEventSeqs` 首位 / 任意位 → `eventAt` 取该段;
 *   ② 相邻:审计段与本载体**紧邻**写盘(官方 shadow-price 协议要求两者紧邻)且区间一致;
 *   ③ 旧字段:本事件 `data.shadowedSeqs`(0.4.12 形态的冗余)。
 * ⚠️ 客户端没有 `eventAt`(只能按 kind 取相邻上下文)⇒ 那边走
 * `AUDIT_CONTEXT_KIND` 上下文 + `shadowedSeqsOfAudit`,同一规则。
 *
 * @param {object} event
 * @param {(seq:number)=>object|undefined} [eventAt] - 可选:按 seq 取事件。
 * @returns {number[]}
 */
export function carrierShadowedSeqs(event, eventAt) {
  const top = Array.isArray(event?.sourceEventSeqs)
    ? event.sourceEventSeqs.filter((s) => Number.isSafeInteger(s))
    : []
  const range = spanRangeOf(event?.surfaceOp)
  if (top.length > 0) {
    // 无区间(如外部 checkpoint 形态)→ 顶层数组即被遮蔽段,原样返回
    if (!range) return top
    // 官方 provenance 要求**列全被遮蔽节点**且区间起点是首节点 ⇒ 数组里必有区间起点;
    // 起点之前的部分是审计 seq 引导项。找不到起点 = 顶层数组不完整(事件管道被截断),
    // 落到下面的兜底路径,而不是把不完整的数组当成被遮蔽段。
    const at = top.indexOf(range.start)
    if (at >= 0 && top[top.length - 1] === range.end) return top.slice(at)
  }
  // 兜底路径(顶层被事件管道剥掉/截断时):若调用方给了事件读取器,
  // 取配对审计段(`pairedAuditOf`:① 首位引用 / ② 任意位引用 / ③ 紧邻+区间一致)
  // 的 `data.shadowedSeqs`(官方合法成员)——读侧配对规则只有一份。
  if (typeof eventAt === 'function') {
    const paired = pairedAuditOf(event, eventAt)
    if (paired) {
      const byPaired = shadowedSeqsOfAudit(paired.event, event)
      if (byPaired.length > 0) return byPaired
    }
  }
  const inner = event?.data?.shadowedSeqs
  return Array.isArray(inner) ? inner.filter((s) => Number.isSafeInteger(s)) : []
}

/** 载体的 content 文本(读端:留痕/说明文本 = 人读部分)。 */
export function carrierContentText(event) {
  const content = event?.data?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

/** 载体的派生文本字段(旧形态取 editor.text;新形态按需派生,此处给空,由读端决定)。 */
export function carrierLegacyText(event) {
  const text = event?.data?.editor?.text
  return typeof text === 'string' ? text : ''
}

/**
 * 本模块**只承载「载体形状」**:两段结构、被遮蔽集合、人读文本的**读取**。
 *
 * 「结构化业务元数据 → 人读文本」的序列化属**业务侧概念**(字段名与文案都是业务
 * 词表),不在通用层:它由宿主装配成**注入面**交给写入器(lib/adapter/dsh-writer.js
 * 的 `deriveContentText`)。通用层因此零业务词汇,也不需要"没有业务数据时恒空"的
 * 分支——注入面缺席 = 该宿主本就没有结构化业务数据。
 */
