export type Value = Record<string, any>
export type Side = 'source' | 'target'
export type Device = { id: string; name: string; ip: string; interface?: string }
type Gap = { reason: string; status?: string }
export const SOC_LATEST = 'SOC_LATEST' as const
export const object = (v: unknown): v is Value => v !== null && typeof v === 'object' && !Array.isArray(v)
export const records = (v: unknown): Value[] => Array.isArray(v) ? v.filter(object) : []
export const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''
export const enumOf = (v: unknown) => text(v).toUpperCase()
export const timed = (v: unknown): v is string => typeof v === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(v) && Number.isFinite(Date.parse(v))

export const pairId = (input: Value) => `pair:${input.source.ip}->${input.target.ip}`
const endpointLabel = (ip: string, port: number, protocol: string) => `${ip.includes(':') ? `[${ip}]` : ip}:${port}/${protocol.toUpperCase()}`
export const service = (input: Value) => endpointLabel(input.target.ip, input.port, input.protocol)
const deviceLabel = (node: Device) => `${node.name || node.id}${node.ip ? `（${node.ip}）` : ''}`
export const gap = (reason: string): Gap => ({ reason })
export const unusable = (p: Value) => !!p.error || p.success === false || p.collected === false || p.complete === false || p.truncated === true
  || /FAILED|ERROR|UNAVAILABLE|NOT_COLLECTED|CONFLICT|PARTIAL|NOT_SUPPORTED|DENIED/.test(enumOf(p.status))
export const echo = (v: Value, names: string[], expected: unknown) => names.every(name => v[name] === undefined ||
  (typeof v[name] === 'string' || typeof v[name] === 'number') && expected !== undefined && String(v[name]).toLowerCase() === String(expected).toLowerCase())
export const connectionMatches = (v: Value, input: Value) => echo(v, ['srcIp', 'sourceIp'], input.source.ip) && echo(v, ['dstIp', 'targetIp'], input.target.ip)
  && echo(v, ['port', 'dstPort'], input.port) && echo(v, ['protocol'], input.protocol)
export const exactDiagnosis = (v: Value, input: Value) => v.sourceIp === input.source.ip && v.targetIp === input.target.ip && v.port === input.port
  && enumOf(v.protocol) === enumOf(input.protocol) && connectionMatches(v, input)
export const latestAtom = (id: string, objectId: string, predicate: string, value: unknown) => ({
  id, object_id: objectId, predicate, value, observed_at: null, observation_mode: SOC_LATEST,
  applicability: 'applicable', result: 'observed', provenance_verified: true,
})
const onlineValue = (value: unknown) => value === true || ['ONLINE', '在线'].includes(enumOf(value)) ? true
  : value === false || ['OFFLINE', '离线'].includes(enumOf(value)) ? false : null

type OnlineReceipt = { reply: Value; evidence: Value | null; bound: boolean; valid: boolean; signals: Value[]; observed: Value[]; online: boolean | null }
const stateConflict = 'SOC在线标签和可核状态记录不一致，需核对各记录的适用时间与来源'

function readOnlineReceipt(current: unknown, asset: Value): OnlineReceipt {
  const reply = object(current) ? current : {}
  const evidence = object(reply.stateEvidence) ? reply.stateEvidence : null
  const bound = reply.assetId === asset.assetId && reply.ip === asset.ip && Number.isSafeInteger(asset.assetId) && !!text(asset.ip)
  const valid = bound && !unusable(reply)
  const signals = bound ? records(evidence?.signals) : []
  const observed = valid ? signals.filter(signal => signal.validity === 'VALID' && timed(signal.observedAt) && typeof signal.supportsOnline === 'boolean') : []
  return { reply, evidence, bound, valid, signals, observed, online: valid ? onlineValue(reply.online) : null }
}

function conflictingOnlineState(receipt: OnlineReceipt, probes: Value[]) {
  const { online, evidence, observed } = receipt
  const evidenceOnline = onlineValue(evidence?.online)
  const labelled = online !== null && (evidenceOnline !== null && online !== evidenceOnline || observed.some(signal => signal.supportsOnline !== online))
  const contradict = (signals: Value[]) => new Set(signals.map(signal => signal.supportsOnline)).size > 1
  return labelled || contradict(observed) || contradict(probes)
}

function onlineStateGap({ bound, valid, online }: OnlineReceipt, inconsistent: boolean): Gap[] {
  if (!bound) return [gap('SOC状态返回对象与已核资产不一致')]
  if (!valid) return [gap('SOC状态结果失败或不完整，当前状态待核查')]
  if (inconsistent) return [gap(stateConflict)]
  if (online === null) return [gap('SOC未返回明确在线状态')]
  return []
}

function onlineStateAtoms(which: Side, assetId: number, { observed, online }: OnlineReceipt, inconsistent: boolean, confirmed: boolean) {
  const subject = `asset:${assetId}`, predicate = `${which}-online`
  const cause_id = which === 'source' ? 'source-abnormal' : 'target-offline'
  const atoms: Value[] = observed.map((signal, index) => ({
    ...latestAtom(`${which}-online-${index}`, subject, predicate, signal.supportsOnline), cause_id, observed_at: signal.observedAt,
  }))
  if (online !== null && !inconsistent) atoms.push(latestAtom(`${which}-soc-latest`, subject, predicate, online))
  if (confirmed) atoms.push(latestAtom(`${which}-current-probe`, subject, predicate, online))
  return atoms
}

function onlineLabel(online: boolean | null, inconsistent: boolean) {
  if (inconsistent) return '状态记录不一致，待核查'
  if (online === null) return '状态待核查'
  return online ? '在线' : '离线'
}

export function projectLatestState(which: Side, current: unknown, asset: Value, options: {
  recordedOnly: string
  currentProbe?: (signal: Value, evidence: Value) => boolean
}) {
  const receipt = readOnlineReceipt(current, asset)
  const { reply, evidence, bound, valid, signals, observed, online } = receipt
  const { currentProbe, recordedOnly } = options
  const probes = valid && evidence && currentProbe ? signals.filter(signal => currentProbe(signal, evidence)) : []
  const inconsistent = conflictingOnlineState(receipt, probes)
  const confirmed = online !== null && !inconsistent && probes.some(signal => signal.supportsOnline === online)
  const gaps = onlineStateGap(receipt, inconsistent)
  if (valid && online !== null && !observed.length && !confirmed) gaps.push(gap(recordedOnly))
  const source_observations = signals.map(signal => ({ source: signal.source, observedAt: signal.observedAt, outcome: signal.outcome,
    validity: signal.validity, validUntil: signal.validUntil, supportsOnline: signal.supportsOnline }))
  const label = which === 'source' ? '源端' : '目标'
  return { assetId: asset.assetId, ip: asset.ip, online: valid && !inconsistent ? reply.online : null, onlineBasis: valid ? reply.onlineBasis : null,
    assetType: (bound && reply.assetType) || asset.assetType || null, os: (bound && (reply.os ?? reply.osType)) || asset.os || null,
    stateEvidence: bound ? evidence : null, observation_mode: SOC_LATEST, source_observations,
    atoms: onlineStateAtoms(which, asset.assetId, receipt, inconsistent, confirmed), gaps,
    conflicts: inconsistent ? [{ reason: stateConflict }] : [], message: `SOC最新记录：${label} ${asset.ip} ${onlineLabel(online, inconsistent)}` }
}

type PortReport = 'formal' | 'journey'
const listenerStatuses = { formal: { LISTENING: 'listening' }, journey: {
  LISTENING: 'listening', OPEN: 'listening', NOT_LISTENING: 'not-listening', CLOSED: 'not-listening',
} } as const

function readPortReceipt(payload: unknown, input: Value, report: PortReport) {
  const reply = object(payload) ? payload : {}
  const state = enumOf(reply.status)
  const optionalAsset = report === 'formal' && input.target.assetId === undefined
  const matches = echo(reply, ['ip'], input.target.ip) && (optionalAsset || echo(reply, ['assetId', 'targetAssetId'], input.target.assetId))
    && echo(reply, ['port'], input.port) && echo(reply, ['protocol'], input.protocol)
  const bound = matches && reply.ip === input.target.ip && reply.port !== undefined && reply.protocol !== undefined
  const failed = !object(payload) || unusable(reply)
  const usable = matches && !failed
  return { state, matches, bound, usable, failed, noRecord: usable && bound && state === 'NO_RECORD' }
}

function portListenerEvidence(receipt: ReturnType<typeof readPortReceipt>, input: Value, atoms: readonly Value[], report: PortReport) {
  const { state, usable, bound } = receipt
  const ignored = report === 'formal' ? ['NO_RECORD', 'CLOSED', 'OPEN'] : ['NO_RECORD']
  const subject = pairId(input)
  const checked = usable && !ignored.includes(state) ? atoms.filter(atom => atom.object_id === subject
    && ['listener-state', 'service-state'].includes(atom.predicate) && atom.applicability === 'applicable'
    && atom.result === 'observed' && atom.provenance_verified === true && timed(atom.observed_at)) : []
  const observed = checked.filter(atom => atom.predicate === 'listener-state').map(atom => atom.value)
  const statuses: Readonly<Record<string, string>> = listenerStatuses[report]
  const reported = bound && usable && Object.hasOwn(statuses, state) ? statuses[state] : null
  const disagreement = new Set([...observed, ...(reported ? [reported] : [])]).size > 1
  const listener = disagreement ? null : reported ?? observed[0] ?? null
  const latest = reported && !disagreement ? [latestAtom('target-latest-listener', subject, 'listener-state', reported)] : []
  return { listener, disagreement, atoms: disagreement ? [] : [...checked, ...latest] }
}

function portEvidenceMessage(subject: string, listener: unknown, noRecord: boolean) {
  if (noRecord) return `SOC暂无 ${subject} 端口记录，待核查监听状态`
  if (listener === 'listening' || listener === 'not-listening') {
    return `SOC记录 ${subject} ${listener === 'listening' ? '已监听' : '未监听'}；不代表该业务连接状态`
  }
  return `目标服务 ${subject} 的监听状态待核查`
}

export function projectPortFacts(payload: unknown, input: Value, atoms: readonly Value[], report: PortReport) {
  const receipt = readPortReceipt(payload, input, report)
  const { state, matches, bound, usable, failed, noRecord } = receipt
  const evidence = portListenerEvidence(receipt, input, atoms, report)
  const { listener, disagreement } = evidence
  const subject = service(input)
  const gaps = [
    ...(!matches ? [gap('SOC端口记录与冻结的目标、协议或端口不匹配')] : []),
    ...(failed ? [gap('SOC端口结果失败或不完整，不能当作无记录')] : []),
    ...(state === 'NO_RECORD' && !bound && matches ? [gap('SOC未回显完整端口对象，不能确认该目标无记录')] : []),
    ...(disagreement ? [gap('SOC监听记录不一致，需核对记录时间及来源')] : []),
    ...(!listener ? [gap(`待核查 ${subject} 的监听进程与服务状态`)] : []),
  ]
  const detail = bound && usable && !disagreement && state !== 'NO_RECORD' && state ? state : 'UNKNOWN'
  return { observation_mode: SOC_LATEST, status_detail: noRecord ? 'NO_RECORD' : detail,
    atoms: evidence.atoms, message: portEvidenceMessage(subject, listener, noRecord), gaps }
}


// 精确项与目的项可能包含同一 JSON 记录；键序差异不应把一条记录计两次。
function jsonKey(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jsonKey).join(',')}]`
  if (object(v)) return `{${Object.keys(v).sort().map(key => `${JSON.stringify(key)}:${jsonKey(v[key])}`).join(',')}}`
  return JSON.stringify(v) ?? 'undefined'
}

export function flowFacts(payload: unknown, input: Value) {
  const p = object(payload) ? payload : {}
  if (enumOf(p.status) !== 'AVAILABLE' || unusable(p) || !connectionMatches(p, input)
    || !Array.isArray(p.exact) || !Array.isArray(p.destination) || [...p.exact, ...p.destination].some(log => !object(log))) {
    return { observation_mode: SOC_LATEST, atoms: [], message: 'SOC 业务流量记录未完整取得',
      gaps: [gap('流量数据不可用、不完整或对象不匹配；不能当作零匹配，实际连接待核实')] }
  }
  const match = (log: Value) => log.srcIp === input.source.ip && log.dstIp === input.target.ip && log.dstPort !== undefined
    && log.protocol !== undefined && connectionMatches(log, input)
  // destination 允许其他源或服务；exact 若含错对象，不把不一致的上游响应伪装成完整空集。
  if (p.exact.some((log: Value) => !match(log))) return { observation_mode: SOC_LATEST, atoms: [], message: 'SOC精确流量列表与冻结连接不一致',
    gaps: [gap('精确流量命中项有缺字段或不匹配，不能确认这一查询窗的放行或阻断数量')] }
  const exact = [...p.exact, ...p.destination.filter(match)]
  const unique = [...new Map<string, Value>(exact.map(log => [jsonKey(log), log])).values()]
  const passed = unique.filter(log => /^(PASS|PERMIT|ALLOW)$/.test(enumOf(log.action))).length
  const blocked = unique.filter(log => /^(BLOCK|DENY|DROP|REJECT)$/.test(enumOf(log.action))).length
  return { observation_mode: SOC_LATEST, atoms: [], flow_summary: { count: unique.length, passed_count: passed, failed_count: blocked },
    message: unique.length ? `该业务流量记录 ${unique.length} 条：放行 ${passed} 条，阻断 ${blocked} 条` : 'SOC未查到该业务连接的流量记录',
    gaps: [...(passed + blocked < unique.length ? [gap(`${unique.length - passed - blocked}条匹配记录的动作未确认`)] : []),
      gap(unique.length ? '仅是SOC查询窗内该方向、目标服务的流量观察；不是故障会话或源端当前访问实测' : '精确流量记录为空不证明放行、阻断或该访问正常')] }
}

const validDeviceId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v)
export const deviceId = (v: unknown) => validDeviceId(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : ''
export const gapRecords = (v: unknown): Gap[] => Array.isArray(v) ? v.flatMap(entry => {
  const reason = text(typeof entry === 'string' ? entry : entry?.reason)
  return reason ? [{ reason }] : []
}) : []
export const uniqueGaps = (entries: Gap[]) => [...new Map(entries.map(entry => [entry.reason, entry])).values()]

function candidatePolicyCheck(candidate: Value, device: Device) {
  const config = object(candidate.configuration) ? candidate.configuration : {}
  const count = Number(config.unreadableCount)
  const unreadable = Number.isSafeInteger(count) && count > 0 ? count : 0
  const bound = !unusable(candidate) && !config.error && config.success !== false && config.collected !== false && echo(config, ['deviceId'], candidate.deviceId)
  const groups = records(config.aclGroups)
  const hasVerdict = (verdict: string) => enumOf(config.verdict) === verdict || groups.some(group => !unusable(group) && enumOf(group.verdict) === verdict)
  return { object: deviceLabel(device), deviceId: candidate.deviceId, status: 'unknown',
    message: candidatePolicyMessage(bound && hasVerdict('DENY'), bound && hasVerdict('PERMIT'), bound && enumOf(config.verdict) === 'NO_RULE', unreadable),
    scope: 'CANDIDATE_DEVICE', count: unreadable }
}

function candidatePolicyMessage(deny: boolean, permit: boolean, noRule: boolean, unreadable: number) {
  if (deny) return `已采集配置存在阻断策略${permit ? '及放行规则' : ''}，待确认该设备的路径关联及规则适用性`
  if (permit) return `已采集配置包含放行规则${unreadable ? `；${unreadable}项规则未能解析` : ''}，待确认该设备的路径关联及规则适用性`
  if (noRule && !unreadable) return '候选配置未返回命中规则；默认动作与设备路径关联待核查'
  return '策略数据待核查'
}

export function candidatePolicyFacts(payload: unknown, input?: Value) {
  const p = object(payload) ? payload : {}, same = !input || connectionMatches(p, input)
  const usable = object(payload) && same && Array.isArray(p.candidatePolicies) && !unusable(p)
  const related = usable ? records(p.candidatePolicies).filter(candidate => validDeviceId(candidate.deviceId)) : []
  const duplicate = related.length !== new Set(related.map(candidate => candidate.deviceId)).size
  const valid = usable && !duplicate && related.length === p.candidatePolicies.length
  const candidates = valid ? related : []
  const devices: Device[] = candidates.map(candidate => ({ id: candidate.deviceId, name: text(candidate.deviceName), ip: text(candidate.deviceIp) }))
  const checks = candidates.map((candidate, index) => candidatePolicyCheck(candidate, devices[index]))
  return { related_devices: devices, candidate_policy_checks: checks, atoms: [], observation_mode: SOC_LATEST,
    message: devices.length ? `已查询相关设备 ${devices.length} 台，经过顺序待路径确认` : 'SOC未取得可用的候选设备策略',
    gaps: uniqueGaps([...gapRecords(p.trafficEvidence?.gaps), ...gapRecords(p.gaps),
      gap(devices.length ? '候选配置及相关设备不证明实际经过顺序、规则生效或放行/阻断' : valid ? '无已返回候选设备策略，不证明无设备或无过滤' : '候选策略数据不可用、对象不明或不完整')]) }
}


function policyEvidenceMessage(verdict: string, ruleId: unknown, permit: boolean, deny: boolean) {
  if (deny) return `已采集配置命中阻断策略${ruleId ? `（${ruleId}）` : ''}，实际生效待核查`
  if (verdict === 'NO_TRANSIT_FILTER') return '配置记录该设备无过境过滤'
  if (permit) return '配置判定策略放行，实际连接待核查'
  if (verdict === 'NO_RULE') return '未命中阻断策略，默认动作待核查'
  return '该设备策略数据待核查'
}

export function policyFacts(payload: unknown, devices: readonly Device[], input: Value) {
  const p = object(payload) ? payload : {}, hops = records(p.hops)
  const ids = devices.map(device => device.id)
  const usable = object(payload) && !unusable(p) && connectionMatches(p, input) && Array.isArray(p.hops)
    && hops.length === p.hops.length && ids.every(validDeviceId) && new Set(ids).size === ids.length
    && new Set(hops.map(hop => deviceId(hop.deviceId))).size === hops.length && hops.every(hop => ids.includes(deviceId(hop.deviceId)))
  const checks = devices.map(device => {
    const hop = usable ? hops.find(entry => deviceId(entry.deviceId) === device.id) : null
    const verified = !!hop && connectionMatches(hop, input) && !unusable(hop)
    const verdict = verified ? enumOf(hop.verdict) : ''
    const permit = ['PERMIT', 'ALLOW', 'NO_TRANSIT_FILTER'].includes(verdict), deny = ['DENY', 'BLOCK', 'DROP'].includes(verdict)
    const ruleId = verified ? hop.ruleId ?? null : null
    const message = policyEvidenceMessage(verdict, ruleId, permit, deny)
    return { object: deviceLabel(device), deviceId: device.id, status: permit ? 'normal' : deny ? 'abnormal' : 'unknown', verdict, message, ruleId }
  })
  const coverage = usable && devices.length > 0 && hops.length === devices.length && checks.every(check => check.status !== 'unknown')
  const verdict = checks.some(check => check.status === 'abnormal') ? 'DENY' : coverage ? 'ALLOW' : null
  return { policy_checks: checks, atoms: verdict ? [latestAtom('path-latest-policy', pairId(input), 'path-verdict', verdict)] : [],
    observation_mode: SOC_LATEST, gaps: [
      ...(!coverage && devices.length ? [gap('部分经过设备缺少可核策略或默认动作，不能把部分证据作为完整策略结论')] : []),
      ...(checks.some(check => check.status !== 'unknown') ? [gap('配置匹配不证明策略对故障会话实际生效')] : []),
    ] }
}

const sameRun = (report: Value, item: Value) => !!text(report.run_id) && item.run_id === report.run_id
  && (item.protocol === undefined || enumOf(item.protocol) === enumOf(report.input?.protocol))
  && (item.port === undefined || item.port === report.input?.port)
export const savedItems = (report: Value) => records(report.items).filter(item => sameRun(report, item))
export const observedItems = (report: Value) => savedItems(report).filter(item => item.execution_status === 'completed' && !unusable(item))
export const usableFlow = (value: unknown): value is Value => object(value) && ['count', 'passed_count', 'failed_count'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)
  && value.passed_count + value.failed_count <= value.count
export const last = (items: Value[], match: (item: Value) => boolean) => items.findLast(match)
export const savedPath = (item: Value) => item.check === 'configuration-path' && object(item.business_path)
  && (item.execution_status === 'completed' && !unusable(item)
    // 本结点后继策略回执失败，不抹去已成功读取的独立路径回执；仅用于事实展示。
    || item.execution_status === 'failed' && item.status === 'partial' && records(item.request_attempts).some(attempt =>
      attempt.name === 'get_reachability_path_by_ip' && attempt.status === 'completed' && attempt.response_received === true))


const observedAtom = (item: Value, objectId: string, predicate: string, read: (value: unknown) => boolean) => records(item.atoms).some(atom =>
  atom.object_id === objectId && atom.predicate === predicate && atom.result === 'observed' && atom.applicability === 'applicable'
  && atom.provenance_verified === true && (atom.observation_mode === SOC_LATEST || timed(atom.observed_at)) && read(atom.value))
export const boundState = (report: Value, item: Value, side: Side, value: boolean) => {
  const endpoint = report.input?.[side], assetId = report.scope?.[side]?.assetId ?? endpoint?.assetId
  return item.check === `${side}-soc-state` && item.ip === endpoint?.ip && Number.isSafeInteger(assetId) && item.assetId === assetId
    && observedAtom(item, `asset:${assetId}`, `${side}-online`, v => v === value)
}
export const hasAbnormal = (item: Value, key: string) => records(item[key]).some(check => check.status === 'abnormal')
export const observedListener = (input: Value, item: Value, value: string) => item.check === 'portEvidence'
  && observedAtom(item, pairId(input), 'listener-state', v => v === value)
export const hasPathBlock = (input: Value, item: Value) => item.check === 'configuration-path'
  && (item.business_path?.complete === true && hasAbnormal(item, 'policy_checks')
    || observedAtom(item, pairId(input), 'path-verdict', v => v === 'DENY' || v === 'BLOCKED'))


function modelPathReceipt(payload: unknown, input: Value) {
  const p = object(payload) ? payload : {}, diagnosis = object(p.diagnosis) ? p.diagnosis : null
  const exact = diagnosis && exactDiagnosis(diagnosis, input)
  const same = connectionMatches(p, input) && (!diagnosis || exact)
  const route: unknown[] | null = Array.isArray(p.routeOnlyPath) ? p.routeOnlyPath : null
  const ids = (route ?? []).map(node => deviceId(object(node) ? node.deviceId ?? node.id : node))
  const failed = !object(payload) || unusable(p) || !!diagnosis && unusable(diagnosis)
  const nat = (value: Value) => value.natApplied === true || !!text(value.viaSrcIp) && value.viaSrcIp !== input.source.ip
    || !!text(value.viaDstIp) && value.viaDstIp !== input.target.ip
  const translated = same && (nat(p) || !!diagnosis && nat(diagnosis))
  const gaps = same ? uniqueGaps([...gapRecords(diagnosis?.gaps), ...gapRecords(p.gaps)]) : []
  const complete = !failed && same && !translated && route !== null && ids.every(validDeviceId) && new Set(ids).size === ids.length
    && (ids.length > 0 || p.reason === 'l2_same_segment')
  return { p, diagnosis, exact, same, route, ids, failed, translated, gaps, complete }
}

function orderedPathDevices(p: Value, route: unknown[] | null, ids: string[]): Device[] {
  const metadata = [...records(p.nodes), ...records(p.devices), ...records(route)]
  return ids.map(id => {
    const n = metadata.find(node => String(node.deviceId ?? node.id ?? node.assetId) === id) ?? {}
    return { id, name: text(n.name ?? n.deviceName ?? n.hostname), ip: text(n.ip ?? n.deviceIp ?? n.managementIp),
      ...(text(n.interface) ? { interface: text(n.interface) } : {}) }
  })
}

function orderedLinkChecks(edges: Value[], nodes: Device[]) {
  return nodes.slice(0, -1).map((from, index) => {
    const to = nodes[index + 1], matches = edges.filter(edge => String(edge.source ?? edge.from) === from.id && String(edge.target ?? edge.to) === to.id)
    const edge = matches.length === 1 && !unusable(matches[0]!) ? matches[0] : null
    const state = enumOf(edge?.status ?? edge?.state)
    return { object: `${deviceLabel(from)} → ${deviceLabel(to)}`, status: state === 'UP' ? 'normal' : state === 'DOWN' ? 'abnormal' : 'unknown',
      message: state === 'UP' ? 'SOC记录接口链路正常' : state === 'DOWN' ? 'SOC记录接口链路异常' : 'SOC路由模型列经此段；接口链路状态待核查',
      ...(text(edge?.interface) ? { interface: text(edge?.interface) } : {}) }
  })
}

function pathEvidenceMessage(path: ReturnType<typeof modelPathReceipt>, modelNormal: boolean) {
  if (!path.same) return 'SOC返回路径与报障连接不一致，待核查'
  if (path.translated) return '路径存在地址转换，待关联转换前后设备路径与策略'
  if (path.gaps.length && !path.complete) return `SOC 路径判定缺少证据：${path.gaps.map(entry => entry.reason).join('；')}`
  if (path.failed) return 'SOC路径数据不可用或不完整'
  if (!path.complete) return 'SOC尚未返回完整设备路径，待核实实际首跳、经过设备及回程'
  return modelNormal ? 'SOC路由模型判定可达，不代表当前连接成功' : '已取得SOC有序设备路径，实际转发待核查'
}

export function pathFacts(payload: unknown, input: Value) {
  const path = modelPathReceipt(payload, input)
  const { p, diagnosis, exact, same, route, ids, failed, translated, gaps, complete } = path
  const devices = complete ? orderedPathDevices(p, route, ids) : []
  const nodes: Device[] = [{ id: `asset:${input.source.assetId ?? input.source.ip}`, ip: input.source.ip, name: '源端' }, ...devices,
    { id: `asset:${input.target.assetId ?? input.target.ip}`, ip: input.target.ip, name: '目标' }]
  const link_checks = complete ? orderedLinkChecks(records(p.edges), nodes) : []
  const model = diagnosis ?? p
  const reachable = !failed && same && (diagnosis ? diagnosis.portEvaluated === true : p.reachable === true) && enumOf(model.verdict) === 'REACHABLE'
    && model.reachable !== false
  const linkAbnormal = link_checks.some(check => check.status === 'abnormal')
  const modelNormal = reachable && complete && !gaps.length && !linkAbnormal
  const message = pathEvidenceMessage(path, modelNormal)
  if (!complete && (!gaps.length || !same || translated)) gaps.push(gap(message))
  if (link_checks.some(check => check.status === 'unknown')) gaps.push(gap('有序设备路径不等同于相邻接口链路状态，部分链路未核实'))
  // 精确配置模型的拒绝只支持候选，不构造成生效判据；不从 reachable=false 推导拒绝。
  const deny = diagnosis && exact && !failed && !translated && diagnosis.portEvaluated === true && ['DENY', 'BLOCKED'].includes(enumOf(diagnosis.verdict))
  return { business_path: { complete, nodes, devices, status: modelNormal ? 'normal' : 'unknown', message }, link_checks, devices,
    translated: Boolean(translated), message, gaps,
    atoms: deny ? [latestAtom('configuration-model-deny', pairId(input), 'path-verdict', 'DENY')] : [], observation_mode: SOC_LATEST }
}

const sides: readonly Side[] = ['source', 'target']
const sideLabel = (side: Side) => side === 'source' ? '源端' : '目标端'

export function identityBlocker(identities?: Value) {
  const ambiguous = sides.filter(side => identities?.[side]?.status === 'ambiguous')
  if (ambiguous.length) return { kind: 'endpoint-identity-ambiguity', sides: ambiguous,
    reason: `${ambiguous.map(side => `${sideLabel(side)} ${identities?.[side]?.requested?.ip}`).join('、')} 命中多个独立端点；请先从候选清单提供对应 assetId。` }
}

export function endpointIdentities(facts: Value[]) {
  return facts.findLast(fact => fact.check === 'unique-endpoints')?.endpoint_identities
}

/** 仅投影身份挡住的主诊断检查，不构造为已执行事实或伪造节点/回执。 */
export function identityBlockedChecks(blocker: NonNullable<ReturnType<typeof identityBlocker>>, facts: Value[]) {
  const configured = [
    { check: 'source-soc-state', title: '源端状态', requires: ['source'], observations: ['source-soc-state'] },
    { check: 'target-soc-state', title: '目标状态', requires: ['target'], observations: ['target-soc-state'] },
    { check: 'pathEvidence', title: '链路与路由', requires: sides, observations: ['configuration-path', 'pathEvidence', 'routeEvidence'] },
    { check: 'policyEvidence', title: '策略放行或阻断', requires: sides, observations: ['policyEvidence'] },
    { check: 'portEvidence', title: '目标监听与服务', requires: sides, observations: ['portEvidence'] },
    { check: 'authentication', title: '业务应用认证', requires: sides, observations: ['application-authentication', 'authentication'] },
  ]
  return configured.flatMap(({ check, title, requires, observations }) => {
    const blocking_sides = blocker.sides.filter(side => requires.includes(side))
    if (!blocking_sides.length || facts.some(fact => observations.includes(fact.check) && fact.execution_status !== 'not_executed')) return []
    const reason = `${blocking_sides.map(sideLabel).join('、')}有多个候选，未冻结对应端点；本轮未执行${title}检查。${check === 'authentication' ? '确认端点后仍需核对业务应用认证证据来源。' : ''}`
    return [{ check, title, reason, blocking_sides, status: 'not_checked', execution_status: 'not_executed', executed: false }]
  })
}

export function businessAccessReport(input: Value, { runId, shared }: { runId: string; shared: Value }, terminal: string,
  { includeEndpointVerification = false, additionalGaps = [] }: { includeEndpointVerification?: boolean; additionalGaps?: Value[] } = {}): Value {
  const facts = Object.values<Value>(shared.facts)
  const identities = endpointIdentities(facts)
  const blocker = identityBlocker(identities)
  const unexecuted = blocker ? identityBlockedChecks(blocker, facts) : []
  const causes: Value[] = shared.causes
  const confirmed = !blocker && causes.some(cause => cause.status === 'confirmed') && !causes.some(cause => cause.status === 'conflict')
  const items = [...facts].sort((left, right) => left.id.localeCompare(right.id))
  const readonlyChecksExecuted = items.some(item => item.execution_point?.kind === 'SOC_READONLY' && item.execution_status !== 'not_executed')
  const verification = includeEndpointVerification ? items.findLast(item => item.check === 'endpointVerification')?.endpoint_verification : undefined
  const gapStatuses = ['unknown', 'unavailable', 'failed', 'partial']
  const incompleteItems = items.filter(item => gapStatuses.includes(item.status))
  return {
    kind: 'business-access', status: confirmed ? 'complete' : 'incomplete', conclusion: confirmed ? 'confirmed' : 'inconclusive',
    terminal, run_id: runId, diagnostic_id: shared.diagnostic_id ?? runId, generated_at: new Date().toISOString(), input, scope: shared.scope,
    execution_status: 'unverified', readonly_checks_executed: readonlyChecksExecuted, active_probes_executed: false,
    ...(identities ? { endpoint_identities: identities } : {}),
    ...(blocker ? { identity_blocker: blocker, unexecuted_checks: unexecuted } : {}),
    ...(verification ? { endpoint_verification: verification } : {}),
    ...(shared.diagnostic_loop?.stop_reason ? { stop_reason: shared.diagnostic_loop.stop_reason } : {}),
    message: blocker?.reason ?? '本稿保留冻结对象、时间分离、原子事实、候选状态和每轮判断；外层执行状态仍由受管Run回执确认，业务结论保持无法判定，不代表SOC能力不足或业务故障已确认。',
    items, item_count: items.length, causes, rounds: shared.rounds, raw_receipts: Object.values(shared.receipts),
    gaps: [...items.flatMap(item => item.gaps ?? []), ...incompleteItems.map(item => ({ check: item.check, status: item.status, reason: item.message ?? item.reason })),
      ...unexecuted, ...additionalGaps],
    recommendations: [{ title: '后续复验（未执行）', message: '仅在取得真实只读能力合同、适用性、前置和预算后由用户发起新验收；不改策略、不重启、不自动处置。' }],
    recovery: '按原run_id查询已完成节点与原HTML，不重新诊断；本包不提交外部写请求。',
  }
}

export function businessReportConclusionItems(result: Value): Value[] {
  const { items, identity_blocker: blocker, endpoint_identities: identities } = result
  // 保留已读回的原始 partial 事实，统一结论将此类身份歧义显示为待确认。
  if (!blocker || Object.values<Value>(identities ?? {}).some(item => item.status === 'failed')) return items
  return items.map((item: Value) => item.check === 'unique-endpoints' && item.status === 'partial' && item.execution_status === 'completed'
    ? { ...item, status: 'unknown' } : item)
}

export function applyEndpointIdentityRecommendation(result: Value, conclusion: Value) {
  const blocker: ReturnType<typeof identityBlocker> = result.identity_blocker
  if (!blocker) return
  const primary = {
    recommendationId: 'endpoint-identity', title: `先确认${blocker.sides.map(sideLabel).join('和')}资产身份`,
    category: '核查建议(只读)', owner: '提问方或资产台账维护方', prerequisites: ['从候选清单确认与本次业务连接相符的资产'],
    authorization: '仅确认资产选择；不变更配置或探测', risk: '不得按候选顺序自动选择',
    completionCriteria: '为未确认端提供与原 IP 相符的 assetId', verificationMethod: '按已确认 IP 和 assetId 发起新的只读排查，再看依赖检查的实际回执',
    state: 'PENDING', stateLabel: 'PENDING(待处理)',
  }
  const partial = conclusion.partialFailures
  partial.notExecuted = [...new Set([...partial.notExecuted, ...result.unexecuted_checks.map((item: Value) => item.check)])]
  conclusion.primaryRecommendation = primary
  conclusion.followupRecommendations = []
  conclusion.recommendationLifecycle = [{ recommendationId: primary.recommendationId, state: primary.state, stateLabel: primary.stateLabel }]
  conclusion.verificationMethod = primary.verificationMethod
  result.recommendations = [{ ...primary, message: blocker.reason }]
  result.recovery = `${primary.verificationMethod}；原 Run 仍可回读，不改变本次冻结范围。`
}

/** 按当前真实响应结构给具体缺口。SOC 自带的 gaps与日志窗原样保留。 */
export function evidenceSummary(input: Value) {
  const p = input.payload ?? {}, iso = (v: any) => Number.isFinite(v) ? new Date(v).toISOString() : null
  const list = (v: any) => Array.isArray(v) ? v : []
  if (input.check === 'portEvidence') {
    const empty = !p.recordedAt && !p.source && !p.service
    return { status: p.status ?? 'unknown', source_window: null, gaps: [
      `SOC端口证据 status=${p.status ?? '缺失'}${empty ? '，recordedAt/source/service 均为空' : ''}`,
      '端口无记录不等于未监听；也不证明端口开放或服务正常'] }
  }
  if (input.check === 'policyEvidence') {
    const exact = list(p.exact), destination = list(p.destination)
    return { status: p.status ?? 'unknown', source_window: p.sinceEpochMs ? { from: iso(p.sinceEpochMs), scope: 'POLICY_FLOW', note: 'SOC日志查询起始，不等于用户故障起点或历史窗' } : null, gaps: [
      `SOC策略流证据 status=${p.status ?? '缺失'}，exact=${exact.length}项，destination=${destination.length}项`,
      exact.length || destination.length ? '静态候选策略不等于实际生效，未证明该五元组被阻断' : '无精确目的项可评估；空结果不证明放行，也不证明阻断'] }
  }
  if (input.check === 'pathEvidence') {
    const tv = p.trafficEvidence ?? {}, candidates = list(p.candidatePolicies)
    const applicability = [...new Set(candidates.map((c: Value) => c?.applicability).filter(Boolean))].join('/') || '无候选'
    return { status: p.status ?? 'unknown', source_window: Number.isFinite(tv.windowStartMs) || Number.isFinite(tv.windowEndMs) ? { from: iso(tv.windowStartMs), to: iso(tv.windowEndMs), scope: tv.scope ?? '未知范围', note: 'SOC返回的日志查询窗，不代表用户故障起点或历史窗' } : null, gaps: [
      `pathEvidence sameSessionConfirmed=${p.sameSessionConfirmed === true}，logQueryAttempts=${p.logQueryAttempts ?? 0}，probeWindowRequested=${p.probeWindowRequested === true}`,
      ...list(tv.gaps),
      `候选策略${candidates.length}项，applicability=${applicability}；适用性未确认，不作为策略阻断确认`] }
  }
  if (input.check === 'routeEvidence') {
    return { status: p.status ?? 'unknown', source_window: null, gaps: [
      `SOC路由候选 status=${p.status ?? '缺失'}，candidates=${list(p.candidates).length}项`,
      ...list(p.gaps),
      '静态路由候选不证明实际转发、首跳或回程'] }
  }
  return { status: 'unknown', source_window: null, gaps: ['当前检查无已适配的响应结构；保留原文，不推断'] }
}
