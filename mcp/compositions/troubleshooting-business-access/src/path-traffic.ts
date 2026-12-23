import { isIP } from 'node:net'

// 只投影已经返回的 SOC 证据。这里不调用路径查询或事件原文接口，也不确认端到端因果。
type Row = Record<string, unknown>
export type PathTrafficInput = {
  sourceIp: string; targetIp: string; port: number; protocol: string
  windowStartMs: number; windowEndMs: number; sourcePort?: number; translationAtoms?: readonly unknown[]
}
export type PathEventRef = { index: string; id: string }
type Gap = { reason: string; status?: string }
type Failure = { layer: 'response' | 'path' | 'traffic' | 'event'; status?: string; code?: string | number; message?: string; traceId?: string }
type Action = 'ALLOW' | 'DENY' | 'UNKNOWN'
type EventDetail = { sourceAssetId?: number; eventTimeMs: number; deviceUid: string | null; observerIp: string; interfaceName: string | null
  interfaceDirection: string | null; directionId: number | null; reportedAction: string | null; ruleId: string | null; message: string | null }
type Translation = { mappingId: string; sourceId: string; deviceIp: string; evidenceId: string }
type Observation = PathEventRef & {
  translation?: Translation
  match: 'EXACT' | 'PARTIAL'; placement: 'HOP' | 'UNASSIGNED' | 'CANDIDATE'; hopIndex: number | null
  observerIp: string | null; direction: string | null; srcIp: string | null; srcPort: number | null; dstIp: string; dstPort: number
  protocol: string | null; action: Action; reportedAction: string | null; ruleId: string | null; eventTimeMs: number; detail?: EventDetail
}
type DetailRead = PathEventRef & { status: 'VERIFIED' | 'FAILED' | 'NOT_FOUND' | 'MISMATCH' | 'NOT_ELIGIBLE'; reason?: string; failures?: Failure[] }
export type PathTrafficProjection = {
  status: string | null; trafficStatus: string | null; scope: string | null
  requestedWindow: { startMs: number; endMs: number }; returnedWindow: { startMs: number | null; endMs: number | null }
  connectionMatches: boolean; windowMatches: boolean; translationReported?: boolean
  probeWindowRequested: boolean | null; logQueryAttempts: number | null; sameSessionConfirmed: boolean | null
  pagination: { status: 'COMPLETE' | 'INCOMPLETE' | 'UNKNOWN'; truncated: boolean | null; hasMore: boolean | null; nextCursor: string | null; total: number | null }
  observations: Observation[]; returnObservations: Observation[]; confirmedPath: never[]; policyBlock: { status: 'SUPPORTED' | 'UNKNOWN'; confirmed: false }
  flowSummary: { exact: number; partial: number; allowed: number; denied: number; unknownAction: number; excluded: number }
  gaps: Gap[]; failures: Failure[]; detailReads: DetailRead[]
}

const object = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v)
const row = (v: unknown): Row => object(v) ? v : {}
const text = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v.trim() : null
const identity = (v: unknown): string | null => typeof v === 'string' && v.length > 0 && v.trim() === v && !/[\u0000-\u001f\u007f]/.test(v) ? v : null
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)
const count = (v: unknown) => integer(v) && v >= 0 ? v : null
const port = (v: unknown) => integer(v) && v > 0 && v <= 65535 ? v : null
const bool = (v: unknown) => typeof v === 'boolean' ? v : null
const upper = (v: unknown) => text(v)?.toUpperCase() ?? null
const key = ({ index, id }: PathEventRef) => JSON.stringify([index, id])
const missing = (v: unknown) => v === undefined || v === null
const has = (v: Row, name: string) => Object.hasOwn(v, name)
const actionOf = (value: unknown): Action => {
  const action = upper(value)
  return /^(PASS|PERMIT|ALLOW)$/.test(action ?? '') ? 'ALLOW' : /^(BLOCK|DENY|DROP|REJECT)$/.test(action ?? '') ? 'DENY' : 'UNKNOWN'
}
const safeText = (value: unknown) => text(value)
  ?.replace(/((?:password|passwd|token|api[_-]?key|secret|authorization|cookie)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|Bearer\s+[^\s"'<>]+|[^\s,;&<>]+)/gi, '$1[REDACTED]')
  .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]').slice(0, 2048) ?? null

function readFailure(value: Row, layer: Failure['layer']): Failure | null {
  const error = row(value.error), status = text(value.status ?? error.status)
  const codeValue = error.code ?? value.code ?? value.statusCode ?? value.httpStatus
    ?? (integer(value.status) ? value.status : integer(error.status) ? error.status : null)
  const code = integer(codeValue) ? codeValue : safeText(codeValue)
  const badCode = code !== null && ![0, 200, '0', '200', 'OK', 'SUCCESS'].includes(code)
  const badStatus = /FAIL|ERROR|UNAVAILABLE|FORBIDDEN|UNAUTHORI[ZS]ED|PERMISSION|DENIED|NOT_SUPPORTED|NOT_COLLECTED|TIMEOUT|\b40[13]\b|\b5\d{2}\b/.test(status?.toUpperCase() ?? '')
  if (!badCode && !badStatus && !value.error && !(value instanceof Error) && value.success !== false && value.ok !== false
    && value.cached !== true && value.collected !== false && value.isError !== true) return null
  const message = safeText(error.message ?? error.msg ?? value.message ?? value.msg ?? value.reason ?? value.error)
  const traceId = text(error.traceId ?? value.traceId ?? value.requestId)
  return { layer, ...(status ? { status } : {}), ...(code !== null ? { code } : {}), ...(message ? { message } : {}), ...(traceId ? { traceId } : {}) }
}

function envelope(payload: unknown, layer: 'path' | 'event') {
  const root = row(payload)
  const wrapped = has(root, 'data'), data = wrapped ? row(root.data) : root
  const failures = [wrapped && readFailure(root, 'response'), readFailure(data, layer)].filter((f): f is Failure => !!f)
  return { root, data, failures, valid: object(payload) && (!wrapped || object(root.data)) }
}

function upstreamGaps(value: unknown): Gap[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const record = row(item), reason = safeText(typeof item === 'string' ? item : record.reason ?? record.message ?? record.code)
    const status = text(record.status ?? record.code)
    return reason ? [{ reason: reason.replace('已按探测执行时段查询', '已按指定历史时段查询既有日志（未发探测）'), ...(status ? { status } : {}) }] : []
  })
}

function pagination(sources: Row[], valid: boolean, excluded: number, unique: number, partialStatus: boolean): PathTrafficProjection['pagination'] {
  const rows = sources.flatMap(source => [source, row(source.pagination)])
  const values = (name: string) => rows.flatMap(entry => has(entry, name) ? [entry[name]] : [])
  const truncations = values('truncated'), more = values('hasMore'), complete = values('complete')
  const cursors = values('nextCursor'), totals = values('total')
  const truncated = truncations.includes(true) ? true : truncations.includes(false) ? false : null
  const hasMore = more.includes(true) ? true : more.includes(false) ? false : null
  const nextCursor = cursors.map(text).find(Boolean) ?? null
  const counts = [...new Set(totals.map(count))], total = counts.length === 1 ? counts[0] ?? null : null
  const invalid = [...truncations, ...more, ...complete].some(v => typeof v !== 'boolean')
    || counts.includes(null) || counts.length > 1 || cursors.some(v => !missing(v) && v !== '' && text(v) === null)
  const missingPages = truncated === true || hasMore === true || nextCursor !== null || complete.includes(false)
    || partialStatus || total !== null && total > unique
  const status = missingPages ? 'INCOMPLETE' : !valid || invalid || excluded > 0 || total !== null && total !== unique ? 'UNKNOWN'
    : complete.includes(true) || hasMore === false || total !== null ? 'COMPLETE' : 'UNKNOWN'
  return { status, truncated, hasMore, nextCursor, total }
}

// 可选的会话映射来自独立诊断原子。只接受能关联到此事件的唯一有效转换，不能用静态 NAT 配置补造五元组。
function returnTranslation(ref: PathEventRef, time: number, input: PathTrafficInput, event: Row): Translation | undefined {
  if (input.translationAtoms?.length !== 1 || !input.sourcePort) return
  const atom = row(input.translationAtoms[0]), value = row(atom.value), association = row(value.eventRef)
  const original = row(value.original), translated = row(value.translated)
  const deviceIp = identity(value.deviceIp), mappingId = identity(value.mappingId)
  const sourceId = identity(atom.source_id), evidenceId = identity(atom.id)
  const start = timestamp(atom.observed_at), end = timestamp(value.validUntil)
  if (atom.predicate !== 'nat-translation' || atom.object_id !== 'pair:' + input.sourceIp + '->' + input.targetIp
    || atom.applicability !== 'applicable' || atom.result !== 'observed' || atom.provenance_verified !== true
    || !mappingId || !sourceId || !evidenceId || !deviceIp || !isIP(deviceIp)
    || mappingId === ref.id || sourceId === ref.index || sourceId === ref.id
    || association.id !== ref.id || association.index !== ref.index || start === null || end === null || start > time || end <= time
    || original.srcIp !== input.sourceIp || original.srcPort !== input.sourcePort || original.dstIp !== input.targetIp
    || original.dstPort !== input.port || upper(original.protocol) !== upper(input.protocol)
    || upper(translated.protocol) !== upper(input.protocol) || !isIP(identity(translated.srcIp) ?? '') || !isIP(identity(translated.dstIp) ?? '')
    || !port(translated.srcPort) || !port(translated.dstPort)
    || translated.srcIp !== event.dstIp || translated.srcPort !== event.dstPort
    || translated.dstIp !== event.srcIp || translated.dstPort !== event.srcPort
    || ['srcIp','dstIp','srcPort','dstPort'].every(key => original[key] === translated[key])) return
  return { mappingId, deviceIp, sourceId, evidenceId }
}

function observation(value: Row, ref: PathEventRef, input: PathTrafficInput, placement: Observation['placement'], hopIndex: number | null): Observation | null {
  const srcIp = identity(value.srcIp), dstIp = identity(value.dstIp), dstPort = port(value.dstPort), obsProtocol = upper(value.protocol)
  const srcPort = port(value.srcPort), direction = upper(value.direction), eventTimeMs = value.eventTimeMs
  // 回程需要服务端发往原客户端的反向五元组。未冻结源端口时只作同类回程观察。
  const reverse = direction === 'REVERSE' || direction === 'RETURN'
  if (reverse) {
    if (!integer(eventTimeMs) || eventTimeMs < input.windowStartMs || eventTimeMs >= input.windowEndMs
      || !srcIp || !dstIp || srcPort === null || dstPort === null || obsProtocol !== upper(input.protocol)) return null
    const native = srcIp === input.targetIp && srcPort === input.port && dstIp === input.sourceIp
      && (input.sourcePort === undefined || dstPort === input.sourcePort)
    const translation = native ? undefined : returnTranslation(ref, eventTimeMs, input, value)
    if (!native && !translation) return null
    return { ...ref, match: input.sourcePort === undefined ? 'PARTIAL' : 'EXACT', placement, hopIndex, ...(translation && { translation }),
      observerIp: identity(value.observerIp), direction, srcIp, srcPort, dstIp, dstPort, protocol: obsProtocol,
      action: actionOf(value.action), reportedAction: safeText(value.action), ruleId: identity(value.ruleId), eventTimeMs }
  }
  // 没有时间或目标服务端点不能归入本窗。出现明确错对象/错协议/错源端口则排除，不降格成部分匹配。
  if (!integer(eventTimeMs) || eventTimeMs < input.windowStartMs || eventTimeMs >= input.windowEndMs
    || dstIp !== input.targetIp || dstPort !== input.port || !missing(value.srcIp) && srcIp !== input.sourceIp
    || !missing(value.protocol) && obsProtocol !== upper(input.protocol) || !missing(value.srcPort) && (srcPort === null || input.sourcePort !== undefined && srcPort !== input.sourcePort)) return null
  const observerIp = identity(value.observerIp)
  const match = srcIp && srcPort !== null && obsProtocol && direction === 'FORWARD' ? 'EXACT' : 'PARTIAL'
  return { ...ref, match, placement, hopIndex, observerIp, direction, srcIp, srcPort, dstIp, dstPort, protocol: obsProtocol,
    action: actionOf(value.action), reportedAction: safeText(value.action), ruleId: identity(value.ruleId), eventTimeMs }
}

function compatible(events: Observation[]): boolean {
  // 某个来源缺字段不掩盖两个非空值冲突，也不把多个不完整副本拼成一个精确观测。
  return (['observerIp', 'direction', 'srcIp', 'srcPort', 'dstIp', 'dstPort', 'protocol', 'reportedAction', 'ruleId', 'eventTimeMs'] as const).every(field => {
    const values = events.map(event => typeof event[field] === 'string' && field === 'reportedAction' ? upper(event[field]) : event[field])
    return new Set(values.filter(value => value !== null)).size <= 1
  })
}

export function projectPathTraffic(payload: unknown, input: PathTrafficInput): PathTrafficProjection {
  const { root, data, valid, failures } = envelope(payload, 'path'), traffic = row(data.trafficEvidence)
  const trafficFailure = readFailure(traffic, 'traffic')
  if (trafficFailure) failures.push(trafficFailure)
  const scope = text(traffic.scope), status = text(data.status), trafficStatus = text(traffic.status)
  const probeWindowRequested = bool(data.probeWindowRequested)
  const requestedWindow = { startMs: input.windowStartMs, endMs: input.windowEndMs }
  const returnedWindow = { startMs: count(traffic.windowStartMs), endMs: count(traffic.windowEndMs) }
  const connectionMatches = !!identity(input.sourceIp) && !!identity(input.targetIp) && port(input.port) !== null && !!upper(input.protocol)
    && (input.sourcePort === undefined || port(input.sourcePort) !== null)
    && [data, traffic].every(item => [item.sourcePort, item.srcPort].every(value => missing(value) || input.sourcePort === undefined || value === input.sourcePort))
    && data.sourceIp === input.sourceIp && data.targetIp === input.targetIp && data.port === input.port && upper(data.protocol) === upper(input.protocol)
  // 半开窗连用不会重复归属边界事件；不得用上游窗反向填补缺失的冻结输入。
  const windowMatches = probeWindowRequested === true && count(input.windowStartMs) !== null && integer(input.windowEndMs)
    && input.windowStartMs < input.windowEndMs && returnedWindow.startMs === input.windowStartMs && returnedWindow.endMs === input.windowEndMs
  const gaps = [...upstreamGaps(root === data ? undefined : root.gaps), ...upstreamGaps(data.gaps), ...upstreamGaps(traffic.gaps)]
  const addGap = (status: string, reason: string) => gaps.push({ status, reason })
  const resultStatus = [upper(status), upper(trafficStatus)]
  const partialStatus = resultStatus.some(value => value === 'PARTIAL' || value === 'TRUNCATED')
  const available = valid && failures.length === 0 && resultStatus.every(value => value === 'AVAILABLE' || value === 'PARTIAL' || value === 'TRUNCATED')
  const usable = available && connectionMatches && windowMatches && scope === 'OPNSENSE_DECISIONS'
  if (!available) addGap('UNAVAILABLE', 'SOC 未取得可核的路径流量结果，不能按零匹配解释')
  if (!connectionMatches) addGap('CONNECTION_MISMATCH', 'SOC 未回显冻结的原连接，或回显的端点、目标端口、协议不符')
  if (!windowMatches) addGap('WINDOW_MISMATCH', 'SOC 未确认请求的查询窗，或返回的查询窗与冻结范围不一致')
  if (scope !== 'OPNSENSE_DECISIONS') addGap('SCOPE_UNKNOWN', '未核实路径流量观察的采集范围')

  const grouped = new Map<string, (Observation | null)[]>()
  let excluded = 0, arraysValid = true
  const ingest = (list: unknown, placement: Observation['placement'], hopIndex: number | null) => {
    if (!Array.isArray(list)) { arraysValid = false; return }
    for (const item of list) {
      const r = row(item), id = identity(r.id), index = identity(r.index)
      if (!id || !index) { excluded++; continue }
      const ref = { index, id }, k = key(ref)
      if (!grouped.has(k)) grouped.set(k, [])
      grouped.get(k)!.push(observation(r, ref, input, placement, hopIndex))
    }
  }
  if (usable) {
    ingest(traffic.unassigned, 'UNASSIGNED', null)
    if (!Array.isArray(traffic.hops)) arraysValid = false
    else traffic.hops.forEach((hop, i) => {
      const h = row(hop), failure = readFailure(h, 'traffic')
      if (failure) { failures.push(failure); arraysValid = false }
      else ingest(h.observations, 'HOP', i)
    })
    if (!missing(data.candidatePolicies)) {
      if (!Array.isArray(data.candidatePolicies)) arraysValid = false
      else data.candidatePolicies.forEach(candidate => {
        const c = row(candidate), failure = readFailure(c, 'path')
        if (failure) { failures.push(failure); arraysValid = false }
        else if (!object(candidate) || has(c, 'observations')) ingest(c.observations, 'CANDIDATE', null)
      })
    }
  }
  const observations: Observation[] = [], returnObservations: Observation[] = []
  let conflicts = 0
  for (const versions of grouped.values()) {
    const validEvents = versions.filter((event): event is Observation => event !== null)
    if (validEvents.length !== versions.length || !compatible(validEvents)) {
      excluded++
      if (validEvents.length > 0) conflicts++
      continue
    }
    const hops = [...new Set(validEvents.flatMap(event => event.hopIndex === null ? [] : [event.hopIndex]))]
    // 上游明确未分配优先于任何候选或 hop 镜像；多 hop 归属也不能猜一个。
    const unassigned = validEvents.some(event => event.placement === 'UNASSIGNED') || hops.length > 1
    const placement = unassigned ? 'UNASSIGNED' : hops.length === 1 ? 'HOP' : 'CANDIDATE'
    const event = [...validEvents].sort((a, b) => Number(b.match === 'EXACT') - Number(a.match === 'EXACT')
      || Number(b.action !== 'UNKNOWN') - Number(a.action !== 'UNKNOWN')
      || Number(b.observerIp !== null) - Number(a.observerIp !== null) || Number(b.ruleId !== null) - Number(a.ruleId !== null))[0]!
    const group = event.direction === 'REVERSE' || event.direction === 'RETURN' ? returnObservations : observations
    group.push({ ...event, placement, hopIndex: placement === 'HOP' ? hops[0]! : null })
  }
  const page = pagination(root === data ? [data, traffic] : [root, data, traffic], usable && arraysValid && failures.length === 0, excluded, observations.length + returnObservations.length, partialStatus)
  const exact = observations.filter(event => event.match === 'EXACT')
  const allowed = exact.filter(event => event.action === 'ALLOW').length, denied = exact.filter(event => event.action === 'DENY').length
  const partial = observations.length - exact.length
  if (usable && !arraysValid) addGap('INVALID_OBSERVATIONS', '部分观察列表缺失、不可用或格式无效')
  if (excluded) addGap('EXCLUDED_OBSERVATIONS', `排除 ${excluded} 项不能按事件标识、时间窗或原连接严格核对的观察`)
  if (conflicts) addGap('CONFLICTING_OBSERVATIONS', `同一 index+id 的 ${conflicts} 项记录存在冲突，未计入流量结论`)
  if (partial) addGap('PARTIAL_MATCH', `${partial} 条窗内观察仅部分匹配；未计入原连接的放行/拒绝统计`)
  if (page.status !== 'COMPLETE') addGap(`PAGINATION_${page.status}`, '未证实路径流量结果完整；不能把已返回数量当作全部日志数量')
  if (usable && exact.length === 0) addGap('NO_VERIFIED_MATCH', '已返回片段未核出精确观察；不证明放行、阻断或无业务流量')
  if (denied) addGap('NO_END_TO_END_FAILURE', '只观察到原连接的防火墙拒绝；无独立同次端到端失败证据，不确认根因')
  if (observations.length) addGap('PATH_UNCONFIRMED', '上游观察及 hop 归属不证明实际经过顺序、完整路径或连接结果')
  return { status, trafficStatus, scope, requestedWindow, returnedWindow, connectionMatches, windowMatches, probeWindowRequested,
    ...(input.translationAtoms?.length || data.natApplied === true ? { translationReported: true } : {}),
    logQueryAttempts: count(data.logQueryAttempts), sameSessionConfirmed: bool(data.sameSessionConfirmed), pagination: page,
    observations, returnObservations, confirmedPath: [], policyBlock: { status: denied ? 'SUPPORTED' : 'UNKNOWN', confirmed: false },
    flowSummary: { exact: exact.length, partial, allowed, denied, unknownAction: exact.length - allowed - denied, excluded }, gaps, failures, detailReads: [] }
}

const timestamp = (value: unknown) => integer(value) ? value
  : typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null

/** 入参须是调用方已按需、有界读取的同一 index+id 的 GET 回执；本函数只绑定及投影结构化原文。 */
export function mergePathEventDetail(projected: PathTrafficProjection, eventRef: PathEventRef, payload: unknown): PathTrafficProjection {
  const { index, id } = eventRef
  const event = [...projected.observations, ...projected.returnObservations].find(obs => obs.index === index && obs.id === id && obs.match === 'EXACT')
  const append = (status: DetailRead['status'], reason?: string, failures?: Failure[], detail?: EventDetail): PathTrafficProjection => ({
    ...projected, detailReads: [...projected.detailReads, { index, id, status, ...(reason ? { reason } : {}), ...(failures?.length ? { failures } : {}) }],
    observations: detail ? projected.observations.map(obs => obs === event ? { ...obs, detail } : obs) : projected.observations,
    returnObservations: detail ? projected.returnObservations.map(obs => obs === event ? { ...obs, detail } : obs) : projected.returnObservations,
  })
  if (!event) return append('NOT_ELIGIBLE', '原文引用不属于本次已核的精确观察')
  const { data, failures, valid } = envelope(payload, 'event')
  if (failures.length) return append('FAILED', 'SOC 事件原文读取失败', failures)
  if (!valid || data.index !== index || data.id !== id) return append('MISMATCH', '事件原文缺少或未回显同一 index+id')
  if (data.found === false) return append('NOT_FOUND', 'SOC 未返回该 index+id 的事件原文')
  if (data.found !== true) return append('MISMATCH', '事件原文未明确返回 found=true')
  const source = row(data.source), ocsf = row(source.ocsf), device = row(ocsf.device)
  const src = row(ocsf.src_endpoint), dst = row(ocsf.dst_endpoint), connection = row(ocsf.connection_info)
  const raw = row(row(ocsf.unmapped).opnsense), rawAction = actionOf(raw.action), ruleId = identity(row(ocsf.firewall_rule).uid)
  const times = [source.time, ocsf.time].filter(value => !missing(value)).map(timestamp)
  const observerIp = identity(device.ip)
  const opposed = [ocsf.action, ocsf.disposition, ocsf.activity_name].some(value => {
    const action = upper(value)
    return event.action === 'DENY' && /^(PASS|PERMIT|ALLOW)(ED)?$|^PERMITTED$/.test(action ?? '')
      || event.action === 'ALLOW' && /^(BLOCK|DENY|DROP|REJECT|BLOCKED|DENIED|DROPPED|REJECTED)$/.test(action ?? '')
  })
  if (!times.length || !times.every(time => time === event.eventTimeMs) || !observerIp || !event.observerIp || observerIp !== event.observerIp
    || opposed || data.complete === false || data.truncated === true || source.cached === true || ocsf.cached === true
    || src.ip !== event.srcIp || port(src.port) !== event.srcPort || dst.ip !== event.dstIp || port(dst.port) !== event.dstPort
    || upper(connection.protocol_name) !== event.protocol || rawAction !== event.action
    || event.action === 'UNKNOWN' && upper(raw.action) !== upper(event.reportedAction)
    || event.ruleId !== null && ruleId !== event.ruleId) return append('MISMATCH', '原文的时间、采集设备、连接、动作或规则与精确观察不一致')
  // OPNsense 的接口 in/out 不是被查询连接的 FORWARD/REVERSE，不用二者相等作为条件。
  return append('VERIFIED', undefined, undefined, {
    ...(integer(source.source_asset_id) && source.source_asset_id > 0 && { sourceAssetId: source.source_asset_id }),
    eventTimeMs: event.eventTimeMs, deviceUid: identity(device.uid), observerIp,
    interfaceName: text(device.interface_name), interfaceDirection: text(raw.direction), directionId: count(connection.direction_id),
    reportedAction: safeText(raw.action), ruleId, message: safeText(ocsf.message) })
}
