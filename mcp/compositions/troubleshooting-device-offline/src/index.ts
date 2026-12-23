import { preparingAlert } from './alert-ready.ts'
import { isIP } from 'node:net'
import { offlineEvidenceLoop } from './evidence-loop.ts'
import { controlledDiagnosticProposal } from '@harness-platform/security-operations/controlled-diagnostic-proposal.ts'
import { unpack, rows, type Soc } from '@harness-platform/security-operations/action-api.ts'
import { faultReportArtifacts } from './generated/fault-report/index.mjs'
import { buildConclusion } from '@harness-platform/security-operations/reports/conclusion.ts'
import { diagnosticTime, candidateStates } from '@harness-platform/security-operations/diagnostic-context.ts'
import { assessDevice, bindingCondition, candidateRules, databaseTime, deviceAtoms, deviceEvents, disabledPlugins, eventQuery, eventRead, eventReceipt, identityAtom, collectionRoute, observerPath, statusSignals, unregisteredEventIp, usable } from './device-evidence.ts'

type Value = Record<string, any>
type Context = { runId: string; nodeId: string; signal: AbortSignal; shared: Value; progress(value: Value): void; call<T>(call: () => Promise<T>): Promise<T> }
const endpoint = { type: 'object', additionalProperties: false, required: ['ip'], properties: { ip: { type: 'string', minLength: 1 }, assetId: { type: 'integer', minimum: 1 }, assetType: { type: 'string', minLength: 1 }, physicalVirtual: { type: 'string', enum: ['physical', 'virtual', 'unknown'] }, managementObject: { type: 'string', minLength: 1 } } }
export const inputSchema = { type: 'object', additionalProperties: false, required: ['asset'], properties: {
  asset: endpoint, observer: endpoint,
  resume_run_id: { type: 'string', pattern: '^run-[0-9a-f-]{36}$', description: '公开延续入口：继承同冻结范围、同版本已保存诊断；未知执行不重放。' },
   faultStartedAt: { type: ['string', 'null'], description: '故障起点未知可省略或null；当前观察不强制历史窗口。' },
  from: { type: 'string', description: '固定查询窗口起点，ISO-8601且带Z或UTC偏移。' },
  to: { type: 'string', description: '固定查询窗口终点，ISO-8601且带Z或UTC偏移。' },
} }
const timed = (value: unknown): value is string => typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))
const object = (value: any): value is Value => value !== null && typeof value === 'object' && !Array.isArray(value)
// Use only the network dimensions needed to compare two observation points.
function comparisonNetwork(asset: Value) {
  if (!object(asset.network)) return {}
  const network = Object.fromEntries(['vlan','gateway','accessDeviceId','policyDomain','egressId','natDomain']
    .filter(key => typeof asset.network[key] === 'string' || Number.isSafeInteger(asset.network[key]))
    .map(key => [key,asset.network[key]]))
  return Object.keys(network).length ? {network} : {}
}
function redact(value: any): any {
  if (Array.isArray(value)) return value.map(redact)
  if (!object(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, /password|token|api.?key|secret|private.?key|credential|authorization/i.test(key) ? '[REDACTED]' : redact(entry)]))
}
// 采集配置可能含密钥、命令和任意嵌套配置。仅保留核对绑定所需的字段。
function publicConfiguration(value: any) {
  if (Array.isArray(value)) return value.map(publicConfiguration)
  if (!object(value)) return null
  const keys = ['deviceId', 'assetId', 'pluginId', 'pluginType', 'enabled']
  return Object.fromEntries(keys.filter(key => ['number', 'string', 'boolean'].includes(typeof value[key])).map(key => [key, value[key]]))
}
function publicSources(records: unknown) {
  return Array.isArray(records) ? records.filter(row => object(row) && typeof row.source === 'string').map(row => ({
    assetId: row.assetId, source: row.source, ...Object.fromEntries(['firstSeen','lastSeen','updateTime']
      .filter(key => timed(row[key]) || databaseTime(row[key])).map(key => [key,row[key]])),
  })) : []
}
function savedReceipt(operation: string, raw: any, reply?: Value) {
  if (operation === 'get_soc_asset_source_records') return reply ? { code: reply.code, data: publicSources(data(reply)) } : null
  if (operation === eventRead.operation) return reply ? eventReceipt(reply) : null
  if (operation === 'get_admin_ingest_devices_plugin_configs') {
    return reply ? { code: reply.code, data: publicConfiguration(reply.data ?? reply) } : null
  }
  // 上游 MCP 的文本包装可能包含序列化密钥，先解包，再按字段脱敏。
  return redact(reply ?? raw)
}
const OFFLINE_ITEMS = Object.freeze(['soc-state', 'alerts', 'management'])
const COLLECTION_ITEMS = Object.freeze(['run-state', 'config', 'heartbeat', 'synchronization'])
const message = (error: any) => String(error?.message ?? error?.error ?? error)
const errorFields = (error: any) => ({ error: message(error), message: message(error) })
class ProgressFailure extends Error {
  constructor(cause: unknown) { super(message(cause), { cause }); this.name = 'ProgressFailure' }
}
function progress(context: Context, value: Value) {
  try { context.progress(value) } catch (error) { throw new ProgressFailure(error) }
}
function businessFailure(context: Context, error: unknown) {
  context.signal.throwIfAborted()
  if (error instanceof ProgressFailure) throw error
}
function freeze<T>(value: T): T {
  if (object(value)) { for (const item of Object.values(value)) freeze(item); Object.freeze(value) }
  return value
}
function store(context: Context, check: string, status: string, facts: Value, receipts: Value[] = []) {
  context.signal.throwIfAborted()
  const id = context.shared.diagnostic_loop?.round > 0 ? `${context.runId}:${context.nodeId}:${Object.keys(context.shared.facts).length + (context.shared.diagnostic_loop.staged?.length ?? 0) + 1}` : context.nodeId
  const times = [...(facts.source_observations ?? []).map((entry: Value) => entry?.observedAt), facts.observed_at]
    .filter(value => timed(value) || facts.time_basis === 'DATABASE_LOCAL' && databaseTime(value))
  const fact = { id, node_id: id, path: id.slice(0, id.lastIndexOf('/')), check, status, run_id: context.runId, recorded_at: new Date().toISOString(),
    ...redact(facts),
    observed_at: times.length === 1 ? times[0] : null,
    source_timezone: times.length === 1 ? times[0].match(/(?:Z|[+-]\d{2}:\d{2})$/i)?.[0] ?? 'unknown' : 'unknown',
    atoms: Array.isArray(facts.atoms) ? facts.atoms : [],
    executed: receipts.some(receipt => receipt.response_received) ? true : receipts.some(receipt => receipt.attempted) ? null : false,
    execution_status: receipts.some(receipt => receipt.error) ? 'failed' : receipts.some(receipt => receipt.response_received) ? 'completed' : 'not_executed',
    execution_point: { kind: receipts.some(receipt => receipt.attempted) ? 'SOC_READONLY' : 'PLATFORM_ANALYSIS', services: [...new Set(receipts.filter(receipt => receipt.attempted).map(receipt => receipt.serverId))] },
    request_attempts: receipts.filter(receipt => receipt.attempted).map(receipt => ({ id: receipt.id, source_id: receipt.serverId, name: receipt.operation, response_received: receipt.response_received, status: receipt.error ? 'failed' : 'completed',
      ...(receipt.error ? { error: receipt.error, error_code: receipt.error_code, http_status: receipt.http_status } : {}) })),
    raw_receipt_refs: receipts.filter(receipt => receipt.attempted && (receipt.response_received || receipt.error)).map(receipt => ({ run_id: context.runId, node_id: id, receipt_id: receipt.id })) }
  // 先调用既有Run progress；该调用失败则不返回，不释放后继。沿用平台实际持久化语义，不新增存储或flush。
  progress(context, { status: 'completed', completed: 1, total: 1, result: { kind: 'fault-check', status, item_count: 1, items: [fact], raw_receipts: receipts } })
  if (context.shared.diagnostic_loop?.defer_append) { context.shared.diagnostic_loop.staged.push({fact,receipts}); return fact }
  context.shared.facts[id] = fact
  for (const receipt of receipts) context.shared.receipts[receipt.id] = receipt
  reassess(context, fact)
  return fact
}
function reassess(context: Context, fact: Value) {
  const all = Object.values<Value>(context.shared.facts).filter(item => item.run_id === context.runId)
  const denied = Object.values<Value>(context.shared.receipts).filter(row => /^(?:HTTP\s*)?(?:401|403)\b|forbidden|unauthorized|权限拒绝|没有业务访问权限/i.test(row.error ?? ''))
  if (denied.length) context.shared.authentication_blocker = { kind: 'soc-authentication',
    services: [...new Set(denied.map(row => row.serverId))], evidence_ids: denied.map(row => row.id), retryable: false,
    reason: 'SOC 拒绝了这项查询，同一来源不再重试，其他已授权的检查继续。' }
  const objectId = context.shared.scope.asset?.assetId ? `asset:${context.shared.scope.asset.assetId}` : 'asset:unresolved'
  const causes = assessDevice(all, objectId)
  context.shared.causes = causes
  const round = { id: `round-${context.shared.rounds.length + 1}`, node_id: context.nodeId, recorded_at: new Date().toISOString(), known_facts: all.map(item => item.id), candidates: structuredClone(causes), evidence_ids: [fact.id], gaps: fact.gaps ?? [], distinguishing_next_check: null, next_check: null, reason: fact.message ?? fact.check }
  context.shared.rounds.push(round)
  if (context.shared.diagnostic_loop?.round > 0) progress(context, { status: 'completed', result: { kind: 'fault-check', status: fact.status, item_count: all.length, items: all, raw_receipts:Object.values(context.shared.receipts), causes, rounds: context.shared.rounds } })
}
function reader(soc: Soc, config: Value, context: Context, receipts: Value[]) {
  return async function call(alias: string, operation: string, args: Value, attempt = 0): Promise<any> {
    const serverId = config.connections[alias]
    if (!serverId) throw new Error(`缺少连接：${alias}`)
    const started_at = new Date().toISOString(), id = `${context.nodeId}:round:${context.shared.diagnostic_loop?.round ?? 0}:receipt:${receipts.length}`
    let raw: any, reply: any, attempted = false
    try { raw = await context.call(() => {
      if (context.shared.request_count >= 48) throw new Error('本Run只读请求预算到限')
      context.shared.request_count++; attempted = true
      return soc(serverId, operation, args, AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]), context.shared.connection_fingerprints[serverId])
    }); reply = unpack(raw) }
    catch (error: any) {
      context.signal.throwIfAborted()
      const pending = preparingAlert(operation, raw, attempt)
      if (pending && context.shared.request_count < 48) {
        receipts.push({ id, serverId, operation, attempted, response_received: true, arguments: structuredClone(args),
          started_at, received_at: new Date().toISOString(), receipt: savedReceipt(operation, raw), preparing: true, retry_after_ms: pending.delay })
        progress(context, { status: 'running', raw_receipts: receipts })
        await pending.wait(context.signal)
        return call(alias, operation, args, attempt + 1)
      }
      receipts.push({ id, serverId, operation, attempted, response_received: raw !== undefined, arguments: structuredClone(args), started_at, received_at: new Date().toISOString(), ...errorFields(error), receipt: savedReceipt(operation, error?.receipt ?? raw ?? null) })
      progress(context, { status: 'running', raw_receipts: receipts })
      throw error
    }
    receipts.push({ id, serverId, operation, attempted, response_received: raw !== undefined, arguments: structuredClone(args), started_at, received_at: new Date().toISOString(), receipt: savedReceipt(operation, raw, reply) })
    progress(context, { status: 'running', raw_receipts: receipts })
    return reply
  }
}
const data = (value: any) => value.data ?? value
async function locate(selector: Value, call: ReturnType<typeof reader>) {
  const candidates: Value[] = [], ids = new Set<number>(); let total: number | undefined
  for (let pageNum = 1; ; pageNum++) {
    const reply = await call('master', 'list_soc_asset', { ip: selector.ip, pageNum, pageSize: 100 }), page = rows(reply)
    if (!usable(reply) || !usable(data(reply))) throw new Error('SOC 返回的台账记录不完整或已过期。')
    const currentTotal = reply.total ?? data(reply).total
    if (!Number.isSafeInteger(currentTotal) || currentTotal < 0 || total !== undefined && currentTotal !== total) throw new Error('资产分页总数缺失或变化，未截断或默选')
    total = currentTotal
    for (const item of page) {
      if (!Number.isSafeInteger(item.assetId) || item.assetId <= 0 || ids.has(item.assetId)) throw new Error('资产分页身份缺失或重复')
      ids.add(item.assetId); candidates.push(item)
    }
    if (candidates.length > currentTotal || candidates.length < currentTotal && !page.length) throw new Error('资产分页无进展或不完整')
    if (candidates.length === currentTotal) break
  }
  return candidates.filter(item => item.ip === selector.ip && (selector.assetId === undefined || selector.assetId === item.assetId))
}
function report(context: Context, terminal: string) {
  const root_causes = context.shared.causes.filter((cause: Value) => cause.type === 'root_cause' && cause.status === 'confirmed')
  const confirmed = root_causes.length > 0
  const items = (Object.values(context.shared.facts) as Value[]).sort((a, b) => a.id.localeCompare(b.id))
  const result: Value = { kind: 'device-offline', status: confirmed ? 'complete' : 'incomplete', conclusion: confirmed ? 'confirmed' : 'inconclusive', terminal, run_id: context.runId, diagnostic_id: context.shared.diagnostic_id ?? context.runId, input: context.shared.input,
    scope: context.shared.scope ?? { requested: context.shared.input, frozen_at: context.shared.frozen_at }, execution_status: 'unverified',
    root_causes, message: confirmed ? root_causes.map((cause: Value) => cause.message).join(' ') : '现有记录还不能说明设备为什么离线。',
    items, item_count: items.length, causes: context.shared.causes ?? [], rounds: context.shared.rounds ?? [], raw_receipts: Object.values(context.shared.receipts), active_checks_executed: false,
    gaps: items.flatMap(item => item.gaps ?? []), next_check: '按已核对象补足真实管理或网络响应，并保留各项实际观测时间。' }
  // 当前管理无响应和地址歧义是可确认的事实，不等于已经查明根因。
  const conclusion = buildConclusion({ ...result, causes: result.causes.filter((cause: Value) => cause.type === 'root_cause') })
  const sameRun = items.filter(item => item.run_id === result.run_id && typeof item.id === 'string')
  const managementChecks = new Set(['management-observation', 'unknown-management', 'unanswered-observation'])
  const collectionChecks = new Set(['collection-capability', 'collection-binding', 'collection-run-state', 'collection-config', 'raw-heartbeat', 'state-synchronization'])
  // 通用结论负责生成建议；按本组合实际查到的来源补展示引用，不改建议或根因判据。
  const cite = (recommendation: Value | undefined) => {
    if (!recommendation || Array.isArray(recommendation.evidenceRefs)) return recommendation
    const matches = sameRun.filter(item => {
      switch (recommendation.owner) {
        case 'SOC 平台维护责任方':
          return /503|认证服务暂不可用|service unavailable/i.test(String(item.error ?? item.message ?? ''))
        case '虚拟化/宿主平台管理员（该 VM 归属团队）':
          return managementChecks.has(item.check)
        case 'SOC 采集/接入运维团队':
          return collectionChecks.has(item.check)
        case '对象归属责任团队':
          return item.execution_status !== 'completed' || item.status === 'unknown' || item.gaps?.length > 0
        default:
          return false
      }
    })
    return matches.length ? { ...recommendation, evidenceRefs: [...new Set(matches.map(item => item.id))] } : recommendation
  }
  return { ...result, unified_conclusion: { ...conclusion, primaryRecommendation: cite(conclusion.primaryRecommendation),
    followupRecommendations: conclusion.followupRecommendations.map(cite) } }
}
type BranchDefinition = { item: string; index: number; batch: string; required: [string, string][]; collection?: boolean }
const managementFacts: [string, string][] = [['management', 'management-observation']]
const bindingFacts: [string, string][] = [...managementFacts, ['collection-capability', 'collection-capability'], ['bindings', 'collection-binding']]
const branchDefinitions: Record<string, BranchDefinition> = {
  'soc-result': { item: 'soc-state', index: 0, batch: 'offline-batch', required: [['soc-status', 'soc-state']] },
  'alerts-result': { item: 'alerts', index: 1, batch: 'offline-batch', required: [['alerts', 'alerts']] },
  'unknown-result': { item: 'management', index: 2, batch: 'offline-batch', required: [...managementFacts, ['unknown-gap', 'unknown-management'], ['unknown-path', 'configuration-path']] },
  'no-reply-result': { item: 'management', index: 2, batch: 'offline-batch', required: [...managementFacts, ['no-reply-gap', 'unanswered-observation'], ['no-reply-path', 'configuration-path']] },
  'empty-binding-result': { item: 'management', index: 2, batch: 'offline-batch', required: bindingFacts },
  'bound-result': { item: 'management', index: 2, batch: 'offline-batch', required: bindingFacts, collection: true },
  'run-result': { item: 'run-state', index: 0, batch: 'collection-batch', required: [['run-state', 'collection-run-state']] },
  'config-result': { item: 'config', index: 1, batch: 'collection-batch', required: [['config-state', 'collection-config']] },
  'heartbeat-result': { item: 'heartbeat', index: 2, batch: 'collection-batch', required: [['heartbeat-gap', 'raw-heartbeat']] },
  'synchronization-result': { item: 'synchronization', index: 3, batch: 'collection-batch', required: [['sync-gap', 'state-synchronization']] },
}
function requiredFact(context: Context, id: string, check: string) {
  const fact = context.shared.facts[id]
  if (!object(fact) || fact.id !== id || fact.run_id !== context.runId || fact.check !== check) throw new Error(`分支事实身份缺失或跨Run：${id}`)
  return fact
}
function validateBranch(value: Value, path: string, item: string, index: number, context: Context): string[] {
  if (!object(value) || typeof value.terminal !== 'string') throw new Error('批次分支缺少独立终态')
  const terminal = value.terminal.slice(value.terminal.lastIndexOf('/') + 1), definition = branchDefinitions[terminal]
  if (!definition || definition.item !== item || definition.index !== index || value.kind !== 'evidence-branch' || value.completed !== true || value.run_id !== context.runId || value.path !== path || value.item !== item || value.index !== index || value.terminal !== `${path}/${terminal}` || !path.endsWith(`/${definition.batch}[${index}]`)) throw new Error('批次分支身份、顺序或路径不一致')
  const ids = definition.required.map(([node, check]) => { const id = `${path}/${node}`; requiredFact(context, id, check); return id })
  if (definition.collection) {
    if (!Array.isArray(value.children) || value.children.length !== COLLECTION_ITEMS.length) throw new Error('采集批次四项不完整')
    for (const [childIndex, childItem] of COLLECTION_ITEMS.entries()) ids.push(...validateBranch(value.children[childIndex], `${path}/collection-batch[${childIndex}]`, childItem, childIndex, context))
  } else if (value.children !== undefined) throw new Error('独立终态混入其他分支')
  if (!Array.isArray(value.fact_ids) || value.fact_ids.length !== ids.length || value.fact_ids.some((id: unknown, i: number) => id !== ids[i]) || new Set(ids).size !== ids.length) throw new Error('批次分支事实缺失、重复或顺序变化')
  const actual = Object.keys(context.shared.facts).filter(id => id.startsWith(`${path}/`))
  if (actual.length !== ids.length || actual.some(id => !ids.includes(id))) throw new Error('批次分支混入未选路径或缺少事实')
  return ids
}
function branchResult(value: Value, context: Context) {
  const terminal = context.nodeId.slice(context.nodeId.lastIndexOf('/') + 1), definition = branchDefinitions[terminal]
  if (!definition) throw new Error('未知分支终态')
  const path = context.nodeId.slice(0, context.nodeId.lastIndexOf('/'))
  const children = definition.collection ? value.items : undefined
  if (definition.collection && (!Array.isArray(children) || children.length !== COLLECTION_ITEMS.length)) throw new Error('采集批次四项不完整')
  const result = { kind: 'evidence-branch', completed: true, item: definition.item, index: definition.index, path, terminal: context.nodeId, run_id: context.runId,
    fact_ids: [...definition.required.map(([node]) => `${path}/${node}`), ...(children ?? []).flatMap((child: Value) => child.fact_ids ?? [])], ...(definition.collection ? { children } : {}) }
  validateBranch(result, path, definition.item, definition.index, context)
  progress(context, { status: 'completed', result })
  return result
}
// Verify the original per-run reply again before releasing dependent reads.
function savedRows(receipt: Value) {
  if (!object(receipt) || !usable(receipt) || !usable(data(receipt))) return []
  try { return rows(receipt) } catch { return [] }
}
function verifiedAsset(context: Context, role: 'asset' | 'observer' = 'asset') {
  const { scope, facts, receipts, read_sources } = context.shared
  const asset = scope[role], requested = scope.requested[role]
  if (!asset || !requested || requested.ip !== asset.ip || requested.assetId != null && requested.assetId !== asset.assetId) return false
  return Object.values<Value>(facts).some(fact => fact.check === 'resolve' && fact.run_id === context.runId
    && fact.ready === true && fact.exact_matches?.[role] === 1 && fact.candidates?.[role]?.[0]?.assetId === asset.assetId
    && fact.candidates[role][0].ip === asset.ip && fact.raw_receipt_refs?.some((ref: Value) => {
      const row = receipts[ref.receipt_id]
      return ref.run_id === context.runId && ref.node_id === fact.id && row?.serverId === read_sources.master
        && row.operation === 'list_soc_asset' && row.arguments?.ip === asset.ip && row.response_received && !row.error
        && savedRows(row.receipt).some(item => item?.assetId === asset.assetId && item.ip === asset.ip)
    }))
}
function verifiedBinding(value: Value, context: Context) {
  const { facts, receipts, scope, read_sources } = context.shared
  const fact = facts[value.id]
  return verifiedAsset(context) && fact?.run_id === context.runId && fact.check === 'collection-binding' && fact.status === 'observed'
    && fact.execution_status === 'completed' && fact.devices?.length === 1 && fact.devices[0].deviceId === value.deviceId
    && fact.devices[0].assetId === scope.asset.assetId && fact.raw_receipt_refs?.some((ref: Value) => {
      const row = receipts[ref.receipt_id]
      const devices = savedRows(row?.receipt)
      return ref.run_id === context.runId && ref.node_id === fact.id && row?.serverId === read_sources.ingest
        && row.operation === 'get_ingest_devices_by_asset_by_asset_id' && row.arguments?.assetId === scope.asset.assetId
        && row.response_received && !row.error && devices.length === 1
        && devices[0]?.deviceId === value.deviceId && devices[0]?.assetId === scope.asset.assetId
    })
}
function verifiedResponse(value: Value, context: Context) {
  const id = value.observation_id ?? value.id, fact = context.shared.facts[id]
  return value.response_verified === true && object(fact) && fact.run_id === context.runId && fact.check === 'management-observation' && fact.status === 'observed' && fact.response_verified === true && fact.execution_point?.kind === 'SOC_READONLY' && fact.raw_receipt_refs?.length > 0
}
function memberArray(page: Value): Value[] {
  const names = ['members', 'alerts', 'items', 'records', 'rows'].filter(name => Array.isArray(page[name]))
  if (names.length !== 1) throw new Error(names.length ? '组内成员多个数组字段歧义，未默选' : '组内成员数组结构未知')
  return page[names[0]]
}
function stableTotal(page: Value, previous: number | undefined) {
  const names = ['total', 'totalAlerts', 'totalMembers'].filter(name => Object.hasOwn(page, name))
  const totals = names.map(name => page[name])
  if (totals.some(total => !Number.isSafeInteger(total) || total < 0)) throw new Error('组内成员总数不是非负安全整数')
  if (new Set(totals).size > 1) throw new Error('组内成员同时返回的总数字段冲突')
  const total = totals[0]
  if (total !== undefined && previous !== undefined && total !== previous) throw new Error('组内成员总数在分页中变化')
  return total ?? previous
}
type Paging = { cursor?: string; seen: Set<string>; cursorMode: boolean }
function continuePage(page: Value, count: number, length: number, total: number | undefined, state: Paging, allowEmptySnapshot = false) {
  if (total !== undefined && count > total) throw new Error('告警分页数量超过固定总数')
  if (!length && !(allowEmptySnapshot && total === 0 && count === 0)) throw new Error('告警分页零页或无进展，未按空结果完成')
  if (Object.hasOwn(page, 'nextCursor')) {
    const next = page.nextCursor
    if (next === null || next === '') {
      if (total !== undefined && count !== total) throw new Error('告警数量与显式游标终点矛盾')
      return false
    }
    if (typeof next !== 'string' || !next.trim()) throw new Error('告警续页游标必须为非空字符串或显式终点')
    if (!length || next === state.cursor || state.seen.has(next)) throw new Error('告警游标重复或无进展')
    if (total !== undefined && count >= total) throw new Error('告警总数终点与续页游标矛盾')
    state.seen.add(next); state.cursor = next; state.cursorMode = true
    return true
  }
  if (state.cursorMode) throw new Error('告警游标续页缺少显式终点')
  if (total === undefined) throw new Error('组内成员缺少稳定总数或显式续页合同，未声称完整')
  return count < total
}
function recordMemberIds(items: Value[], seen: Set<string>) {
  for (const item of items) {
    if (!object(item)) throw new Error('告警成员不是对象，无法核实稳定身份')
    const fields = ['alertId', 'id', 'eventId', 'uuid', '_id'].filter(name => Object.hasOwn(item, name))
    if (!fields.length || fields.some(name => !(typeof item[name] === 'string' && item[name].trim() || Number.isSafeInteger(item[name]) && item[name] >= 0))) throw new Error('告警成员缺少可核实稳定ID')
    const ids = [...fields.map(name => `${name}:${String(item[name])}`), `stable:${String(item[fields[0]])}`]
    if (ids.some(id => seen.has(id))) throw new Error('告警成员alertId/稳定ID跨页或跨组重复，未去重后声称完整')
    for (const id of ids) seen.add(id)
  }
}
export function create(soc: Soc) {
  const gap = (check: string, message: string) => (_value: Value, _config: Value, context: Context) => store(context, check, 'unavailable', { executed: false, gaps: [message] })
  const queryCollection = (operation: string, check: string) => async (value: Value, config: Value, context: Context) => {
    const receipts: Value[] = [], call = reader(soc, config, context, receipts)
    try {
      if (!verifiedBinding(value, context)) throw new Error('没有本次已核真实响应，无法确定这台设备对应的采集任务。')
      const response = await call('ingest', operation, { deviceId: value.deviceId }), reply = data(response)
      if (response !== reply && !usable(response)) throw new Error('SOC 返回的采集任务记录不完整或已过期。')
      const scope = context.shared.scope
      if (reply?.assetId != null && reply.assetId !== scope.asset.assetId || reply?.deviceId != null && reply.deviceId !== value.deviceId) {
        throw new Error('采集任务返回的设备与本次排查不一致。')
      }
      const paused = !scope.time.query_window && bindingCondition(context.shared.facts[value.id].devices[0])
      const identified = object(reply) && reply.deviceId === value.deviceId
      const atoms = check === 'collection-run-state' && identified && !paused ? deviceAtoms(reply, 'task', scope, receipts.at(-1)!) : []
      const message = check === 'collection-config' ? '已核对这台设备的采集配置。'
        : paused ? paused + '运行记录仅用于核对过去的情况。'
        : !identified ? 'SOC 返回的运行记录没有标明这台设备的采集任务。'
        : atoms.length ? '查到这台设备的采集任务记录。' : '采集任务没有提供所查时段的运行结果。'
      return store(context, check, atoms.length ? 'observed' : 'unknown', { deviceId: value.deviceId, evidence: check === 'collection-config' ? publicConfiguration(reply) : redact(reply), atoms, message }, receipts)
    } catch (error: any) { businessFailure(context, error); return store(context, check, 'failed', { ...errorFields(error), gaps: ['本项未完成，其余独立检查保留'] }, receipts) }
  }
  const events = (logs: boolean) => async (_value: Value, config: Value, context: Context) => {
    const receipts: Value[] = [], scope = context.shared.scope, check = logs ? 'device-logs' : 'device-traffic'
    const addressOnly = unregisteredEventIp(context)
    const basis = addressOnly ? { analysis_scope: 'IP_ONLY', ip: addressOnly } : {}
    try {
      if ((!verifiedAsset(context) && !addressOnly) || config.connections.event !== eventRead.serverId) throw new Error('无法核实设备或查询来源。')
      const response = await reader(soc, config, context, receipts)('event', eventRead.operation, eventQuery(scope, logs, addressOnly))
      const result = deviceEvents(response, scope, logs, addressOnly)
      return store(context, check, result.matched || result.complete ? 'observed' : 'unknown', { ...basis, ...result }, receipts)
    } catch (error) {
      businessFailure(context, error)
      return store(context, check, 'failed', { ...basis, ...scope.history_window, ...errorFields(error) }, receipts)
    }
  }
  const extract = (heartbeat: boolean) => (_value: Value, _config: Value, context: Context) => {
    const check = heartbeat ? 'raw-heartbeat' : 'state-synchronization'
    const facts = Object.values<Value>(context.shared.facts)
      .filter(fact => fact.run_id === context.runId && ['soc-state', 'collection-run-state'].includes(fact.check))
    const state = facts.find(fact => fact.check === 'soc-state')
    const signal = heartbeat && state?.heartbeat_observation
    const atoms = facts.flatMap(fact => fact.atoms ?? []).filter(atom => heartbeat
      ? atom.predicate === 'soc-online' && signal?.source === atom.source_id && signal?.observedAt === atom.observed_at
      : atom.predicate === 'synchronization-state')
    const ids = new Set(heartbeat ? state?.raw_receipt_refs?.map((ref: Value) => ref.receipt_id) : atoms.map(atom => atom.receipt_id))
    const receipts = Object.values<Value>(context.shared.receipts).filter(row => ids.has(row.id) && row.response_received && !row.error)
    if ((!signal && !atoms.length) || !receipts.length) return store(context, check, 'unavailable', { gaps: ['所查时段没有对应的原始记录。'] })
    const latest = atoms.sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at))[0]
    const message = heartbeat ? signal.validity === 'EXPIRED' ? '最后一条心跳记录已过期，不能据此判断设备现在是否在线。'
      : signal.supportsOnline ? 'SOC 最近一次心跳记录显示在线。' : 'SOC 最近一次心跳记录没有显示在线。'
      : latest.value === 'stale' ? 'SOC 记录显示设备状态没有及时更新。' : '已核对设备状态的同步记录。'
    const details = heartbeat ? { observed_at: signal.observedAt, time_basis: state?.stateEvidence?.timeBasis, signal }
      : { observed_at: latest.observed_at }
    return store(context, check, 'observed', { ...details, atoms, message }, receipts)
  }
  // Polling starts at the collector, heartbeat delivery at the device. Root the lookup in
  // this run's unique binding, then independently verify its inventory record.
  function collector(context: Context) {
    const { scope, facts } = context.shared
    if (scope.requested.observer || scope.time.query_window || context.shared.authentication_blocker?.services?.includes(context.shared.read_sources.master)) return
    const bindings = Object.values<Value>(facts).filter(f => f.check === 'collection-binding')
    const binding = bindings[0], device = binding?.devices?.[0]
    if (bindings.length !== 1 || !device || !verifiedBinding({ id: binding.id, deviceId: device.deviceId }, context)
      || !['pull', 'push'].includes(device.collectionDirection) || !isIP(device.collectorIp ?? '') || !Number.isSafeInteger(device.collectorAssetId)
      || device.collectorAssetId <= 0 || device.collectorAssetId === scope.asset.assetId || device.collectorIp === scope.asset.ip) return
    return { ip: device.collectorIp, assetId: device.collectorAssetId, direction: device.collectionDirection }
  }
  const path = async (_value: Value, config: Value, context: Context) => {
    const receipts: Value[] = [], call = reader(soc, config, context, receipts), scope = context.shared.scope
    let observer = verifiedAsset(context, 'observer') ? scope.observer : undefined
    const origin = !observer && collector(context)
    if (origin) {
      try {
        const matches = await locate({ ip: origin.ip }, call)
        if (matches.length === 1 && matches[0].assetId === origin.assetId) observer = { ip: origin.ip, assetId: origin.assetId, ...comparisonNetwork(matches[0]) }
      } catch (error) {
        businessFailure(context, error)
        return store(context, 'configuration-path', 'failed', { message: '核对采集设备身份失败。' + message(error) }, receipts)
      }
    }
    if (!verifiedAsset(context) || !observer || observer.ip === scope.asset.ip || observer.assetId === scope.asset.assetId)
      return store(context, 'configuration-path', 'unavailable', { executed: false, gaps: ['没有核实与目标不同的观察点，未查询路径。'] }, receipts)
    const direction = origin?.direction ?? 'explicit'
    const [source, target] = direction === 'push' ? [scope.asset, observer] : [observer, scope.asset]
    const endpoints = { source, target, collection_direction: direction, observer, analysis_scope: 'IP_PAIR_ONLY' }
    try {
      const response = await call('graph', 'get_graph_path_query', { srcIp: source.ip, dstIp: target.ip,
        includeNetworkPath: true, includeTrafficEvidence: false })
      if (!usable(response)) throw new Error('SOC 路径查询结果不完整或已过期。')
      const reply = data(response)
      const candidate_path = observerPath(reply, { observer: source, asset: target })
      const ordered = collectionRoute(reply, source, target, scope, receipts.at(-1))
      const path_scope = { source, target, receipt_ids: [receipts.at(-1)!.id] }
      const message = ordered ? '已查到' + (direction === 'push' ? '心跳上报' : '采集查询') + '方向的配置路径。实际通信情况需要结合接口和收发记录判断。'
        : candidate_path ? 'SOC 查到 ' + candidate_path.candidates.length + ' 条可能经过的路径，尚不能确定请求在哪一段中断。'
        : 'SOC 没有返回能与这两台设备对应的路径记录。'
      return store(context, 'configuration-path', 'unknown', { ...endpoints, path_scope, ...ordered,
        evidence: reply, ...(candidate_path && { candidate_path }), message, gaps: [message] }, receipts)
    } catch (error: any) { businessFailure(context, error); return store(context, 'configuration-path', 'failed', { ...endpoints, ...errorFields(error), gaps: ['路径查询失败不等于无路径'] }, receipts) }
  }
  const workflow = {
     inputSchema,
    connections: (config: Value) => [...new Set<string>(Object.values(config.connections))],
    prepare(input: Value, config: Value) {
      input = structuredClone(input)
      if (!object(input) || Object.keys(input).some(key => !['asset', 'observer', 'from', 'to', 'faultStartedAt', 'resume_run_id'].includes(key))) throw new Error('输入含未声明字段；不接受模型自填响应事实')
      for (const selector of [input.asset, ...(input.observer === undefined ? [] : [input.observer])]) {
        if (!object(selector) || Object.keys(selector).some(key => !['ip', 'assetId', 'assetType', 'physicalVirtual', 'managementObject'].includes(key)) || typeof selector.ip !== 'string' || !isIP(selector.ip) || selector.assetId !== undefined && (!Number.isSafeInteger(selector.assetId) || selector.assetId <= 0)) throw new Error('仅接受明确合法IP及可选正整数assetId，不猜域名或观察源')
      }
      const requested = diagnosticTime(input)
      const time = requested.query_window ? requested : { ...requested, initial_log_window: {
        from: new Date(Date.parse(requested.observation_requested_at) - 10 * 60_000).toISOString(), to: requested.observation_requested_at,
      } }
      const history_window = requested.query_window ?? ('initial_log_window' in time ? time.initial_log_window : null)
      const frozen_at = new Date().toISOString()
      return { input: freeze(input), frozen_at, scope: { time, history_window, requested: freeze(structuredClone(input)), frozen_at, playbook: 'soc-existing-device-availability', candidate_states: candidateStates }, facts: {}, receipts: {}, request_count: 0, rounds: [], causes: candidateRules.map(rule => ({ id: rule.id, title: rule.title, status: 'unknown', support: { evidence_ids: [] }, refutation: { evidence_ids: [] } })),
        read_sources: freeze(structuredClone(config.connections)), diagnostic_loop: {round:0,round_limit:24,attempts:{},staged:[],pending:null},
         connection_fingerprints: Object.fromEntries(Object.values<string>(config.connections).map(id => [id, soc.fingerprint?.(id)])) }
    },
    components: {
      loopFinalReport: (value: Value, _config: Value, context: Context) => report(context,value.terminal),
      controlledProposal: (value: Value, config: Value, context: Context) => controlledDiagnosticProposal(soc, {
        status:['master','get_soc_asset_by_asset_id',{assetId:context.shared.scope.asset?.assetId}],
        path:['graph','get_graph_path_query',{srcIp:context.shared.scope.observer?.ip,dstIp:context.shared.scope.asset?.ip}],
      },value,config,context),
      async resolve(_value: Value, config: Value, context: Context) {
        const receipts: Value[] = [], call = reader(soc, config, context, receipts), input = context.shared.input
        try {
          const asset = await locate(input.asset, call), ready = asset.length === 1
          const atoms = identityAtom(asset.length, ready ? asset[0].assetId : undefined, receipts.at(-1)!)
          let observer: Value[] = []
          const gaps: string[] = []
          if (!ready) gaps.push(asset.length ? '同一地址匹配到多台设备，需先选定设备。' : 'SOC 台账没有找到这台设备。')
          if (ready && input.observer) {
            try {
              observer = input.observer.ip === asset[0].ip ? [] : await locate(input.observer, call)
              if (observer.length === 1 && observer[0].assetId === asset[0].assetId) observer = []
              if (observer.length !== 1) gaps.push('没有找到与目标不同的唯一观察点，未查询这条路径。')
            } catch (error) {
              businessFailure(context, error)
              gaps.push('查询观察点失败。' + message(error))
            }
          }
          if (ready) Object.assign(context.shared.scope, {
            asset: { ...comparisonNetwork(asset[0]), assetId: asset[0].assetId, ip: asset[0].ip, assetType: asset[0].assetType ?? input.asset.assetType ?? null, physicalVirtual: asset[0].physicalVirtual ?? input.asset.physicalVirtual ?? 'unknown', managementObject: input.asset.managementObject ?? null, hostAssetId: asset[0].hostAssetId ?? null },
            observer: observer.length === 1 ? { ...comparisonNetwork(observer[0]), assetId: observer[0].assetId, ip: observer[0].ip } : null })
          const result = store(context, 'resolve', ready ? 'observed' : 'unknown', { ready, exact_matches: { asset: asset.length, observer: observer.length }, candidates: redact({ asset, observer }), atoms, gaps }, receipts)
          return { ...result, branch: ready ? 'ready' : 'blocked', ...(ready ? { items: [...OFFLINE_ITEMS] } : {}) }
        } catch (error: any) { businessFailure(context, error); return { ...store(context, 'resolve', 'failed', { ready: false, ...errorFields(error), gaps: ['对象解析失败，未执行依赖检查'] }, receipts), branch: 'blocked' } }
      },
      async status(_value: Value, config: Value, context: Context) {
        const receipts: Value[] = [], call = reader(soc, config, context, receipts), asset = context.shared.scope.asset
        try {
          const response = await call('master', 'get_soc_asset_by_asset_id', { assetId: asset.assetId }), reply = data(response)
          if (response !== reply && !usable(response)) throw new Error('SOC 返回的设备状态记录不完整或已过期。')
          if (reply.assetId !== asset.assetId || reply.ip !== asset.ip) throw new Error('状态响应与冻结身份不一致')
          const signals = Array.isArray(reply.stateEvidence?.signals) ? reply.stateEvidence.signals : []
          const receipt = receipts.at(-1)!, scope = context.shared.scope
          const observations = deviceAtoms(reply, 'status', scope, receipt)
          const managementAtoms = observations.filter(atom => atom.predicate === 'management-state' && ['reachable', 'unreachable'].includes(String(atom.value)))
          const { atoms: signalAtoms, ...observed } = statusSignals(reply, scope, receipt)
          const atoms = [...signalAtoms, ...observations]
          const pluginNote = !scope.time.query_window && disabledPlugins(reply)
          return store(context, 'soc-state', 'unknown', { assetId: asset.assetId, ip: asset.ip, reported_state: reply.online, onlineBasis: reply.onlineBasis,
            ...observed, ...(pluginNote && { message: pluginNote }), time_basis: reply.stateEvidence?.timeBasis,
            stateEvidence: reply.stateEvidence, source_observations: signals, source_time_evidence: signals, atoms, management_atoms: managementAtoms,
            gaps: atoms.length ? [] : ['SOC 没有提供所查时段有效的设备状态记录。'] }, receipts)
        } catch (error: any) { businessFailure(context, error); return store(context, 'soc-state', 'failed', { ...errorFields(error) }, receipts) }
      },
      async alerts(_value: Value, config: Value, context: Context) {
        const window = context.shared.scope.history_window
        const receipts: Value[] = [], call = reader(soc, config, context, receipts), assetId = String(context.shared.scope.asset.assetId)
        const groups: Value[] = [], members: Value[] = [], keys = new Set<string>(), memberIds = new Set<string>()
        const raw_pages: Value = { groups: [], members: [] }
        let snapshotId: string | undefined, totalGroups: number | undefined, totalAlerts: number | undefined
        const base = { assetId, from: window.from, to: window.to, pageSize: 100 }
        try {
          const groupPaging: Paging = { seen: new Set(), cursorMode: false }
          for (let pageNum = 1; ; pageNum++) {
            const req = { ...base, pageNum, ...(snapshotId ? { snapshotId } : {}), ...(groupPaging.cursor ? { cursor: groupPaging.cursor } : {}) }
            const page = data(await call('detect', 'list_detect_alert', { req }))
            raw_pages.groups.push({ request: req, response: redact(page) })
            if (!object(page) || !Array.isArray(page.groups) || !Number.isSafeInteger(page.totalGroups) || page.totalGroups < 0 || !Number.isSafeInteger(page.totalAlerts) || page.totalAlerts < 0 || page.truncated !== false || typeof page.snapshotId !== 'string' || !page.snapshotId.trim()) throw new Error('告警快照结构未知或截断')
            stableTotal(page, totalAlerts)
            groups.push(...page.groups)
            if (snapshotId !== undefined && snapshotId !== page.snapshotId || totalGroups !== undefined && totalGroups !== page.totalGroups || totalAlerts !== undefined && totalAlerts !== page.totalAlerts) throw new Error('告警快照或总数在分页中变化')
            snapshotId = page.snapshotId; totalGroups = page.totalGroups; totalAlerts = page.totalAlerts
            for (const group of page.groups) {
              if (!object(group) || typeof group.groupKey !== 'string' || !group.groupKey.trim() || keys.has(group.groupKey)) throw new Error('告警分组groupKey缺失或重复，未去重后声称完整')
              keys.add(group.groupKey)
            }
            if (!continuePage(page, groups.length, page.groups.length, totalGroups, groupPaging, true)) break
          }
          for (const group of groups) {
            let total: number | undefined, count = 0
            const paging: Paging = { seen: new Set(), cursorMode: false }
            for (let pageNum = 1; ; pageNum++) {
              const req = { ...base, pageNum, snapshotId, groupKey: group.groupKey, ...(paging.cursor ? { cursor: paging.cursor } : {}) }
              const page = data(await call('detect', 'get_detect_alert_group_members', { req }))
              raw_pages.members.push({ request: req, response: redact(page) })
              if (!object(page)) throw new Error('组内成员响应不是对象')
              if (Object.hasOwn(page, 'groupKey') && page.groupKey !== group.groupKey) throw new Error('组内成员响应groupKey与请求不一致')
              if (Object.hasOwn(page, 'snapshotId') && page.snapshotId !== snapshotId) throw new Error('组内成员响应snapshotId与请求不一致')
              if (page.truncated === true) throw new Error('组内成员响应已截断')
              const items = memberArray(page)
              members.push(...items); count += items.length
              if (totalAlerts !== undefined && members.length > totalAlerts) throw new Error('告警成员累计超过固定快照总数，未继续续页')
              recordMemberIds(items, memberIds)
              total = stableTotal(page, total)
              if (!continuePage(page, count, items.length, total, paging)) break
            }
          }
          if (members.length !== totalAlerts) throw new Error('告警成员数与固定快照总数不一致')
          return store(context, 'alerts', 'observed', { assetId, from: base.from, to: base.to, snapshotId, totalGroups, totalAlerts, groups, members, raw_pages, complete: true,
            gaps: ['告警未命中只描述固定窗口，不能排除故障'] }, receipts)
        } catch (error: any) { businessFailure(context, error); return store(context, 'alerts', 'unknown', { assetId, from: base.from, to: base.to, snapshotId, totalGroups, totalAlerts, groups, members, raw_pages, complete: false, ...errorFields(error), gaps: ['告警只取得部分或未知结构；原错误和原始页已保留，未猜空、截断或去重后声称读全'] }, receipts) }
      },
      management(_value: Value, _config: Value, context: Context) {
        const time = context.shared.scope.time
        const asset = context.shared.scope.asset
        const state = Object.values<Value>(context.shared.facts).findLast(fact => fact.check === 'soc-state'
          && fact.run_id === context.runId && fact.assetId === asset?.assetId && fact.execution_status === 'completed')
        const receipts = (state?.raw_receipt_refs ?? []).map((ref: Value) => context.shared.receipts[ref.receipt_id])
          .filter((receipt: Value) => receipt?.operation === 'get_soc_asset_by_asset_id' && receipt.arguments?.assetId === asset?.assetId
            && receipt.response_received && !receipt.error)
        const currentFrom = Date.parse(time.observation_requested_at) - 10 * 60_000
        const atoms = (state?.management_atoms ?? []).filter((atom: Value) => {
          const receipt = receipts.find((row: Value) => row.id === atom.receipt_id)
          const observed = Date.parse(atom.observed_at)
          return !time.query_window && receipt && observed >= currentFrom && observed <= Date.parse(receipt.received_at)
        })
        const states = new Set(atoms.map((atom: Value) => atom.value))
        if (states.size !== 1) {
          const gap = states.size ? 'SOC 的当前管理观测存在冲突，未释放依赖真实响应的检查'
            : '未核得当前管理侧电源/系统/网卡观察原子；SOC标签和历史探测不能替代本次真实响应'
          return { ...store(context, 'management-observation', 'unavailable', { executed: false, response_verified: false, gaps: [gap] }),
            branch: 'unknown', response_verified: false }
        }
        const response_verified = states.has('reachable')
        const usedReceipts = receipts.filter((row: Value) => atoms.some((atom: Value) => atom.receipt_id === row.id))
        const fact = store(context, 'management-observation', 'observed', { assetId: asset.assetId, response_verified, atoms,
          observation_source: 'SOC 原资产状态回执中的管理观测', message: response_verified ? 'SOC 记录该设备管理侧有响应。' : 'SOC 记录该设备管理侧不可达。' }, usedReceipts)
        return { ...fact, observation_id: fact.id, branch: response_verified ? 'reply' : 'no-reply', response_verified }
      },
      async capability(value: Value, config: Value, context: Context) {
        const receipts: Value[] = [], call = reader(soc, config, context, receipts), asset = context.shared.scope.asset
        const verified = verifiedResponse(value, context), observation_id = value.observation_id ?? value.id
        try {
          if (!verifiedAsset(context)) throw new Error('设备身份还没有核实，无法查询采集能力。')
          const capability = data(await call('master', 'get_soc_asset_collection_capability', { assetId: asset.assetId }))
          if (!object(capability) || capability.assetId !== asset.assetId || !Array.isArray(capability.groups)) throw new Error('采集适用性响应身份或目录结构不一致')
          let sources: Value[] | undefined, sourceError: string | undefined
          if (!capability.groups.length && config.connections.master === 'ai-soc-master') {
            try {
              const rows = data(await call('master', 'get_soc_asset_source_records', { assetId: asset.assetId }))
              if (!Array.isArray(rows)) throw new Error('SOC 未返回设备来源列表')
              sources = publicSources(rows).filter(row => row.assetId === asset.assetId)
            } catch (error) { businessFailure(context, error); sourceError = message(error) }
          }
          return { ...store(context, 'collection-capability', capability.groups.length ? 'observed' : 'unknown', {
            assetId: asset.assetId, collection_capability: redact(capability), response_verified: verified,
            ...(sources && { asset_sources: sources, message: sources.length
              ? 'SOC 保存了这台设备的来源记录，仍需核对采集任务最近是否成功。' : 'SOC 未查到这台设备的来源记录。' }),
            ...(sourceError && { message: '查询设备来源失败。' + sourceError }),
            gaps: capability.groups.length ? ['仅核实来源声明的采集能力，不能据此判断采集运行正常'] : ['来源没有声明采集能力；不能据型号缺失或空目录判断硬件不适用，绑定查询仍保留独立价值'],
          }, receipts), response_verified: verified, observation_id }
        } catch (error: any) {
          businessFailure(context, error)
          return { ...store(context, 'collection-capability', 'unknown', { assetId: asset.assetId, ...errorFields(error), gaps: ['查询采集能力失败，继续核对设备关联的采集任务。'] }, receipts), response_verified: verified, observation_id }
        }
      },
      async bindings(value: Value, config: Value, context: Context) {
        const receipts: Value[] = [], call = reader(soc, config, context, receipts), asset = context.shared.scope.asset
        try {
          if (!verifiedAsset(context)) throw new Error('设备身份还没有核实，无法查询采集任务。')
          const verified = verifiedResponse(value, context)
          const reply = await call('ingest', 'get_ingest_devices_by_asset_by_asset_id', { assetId: asset.assetId }), devices = rows(reply)
          const total = reply.total ?? data(reply).total
          if (!usable(reply) || !usable(data(reply)) || total != null && total !== devices.length)
            throw new Error('SOC 返回的采集绑定列表不完整或已过期。')
          if (devices.some(device => device.assetId !== asset.assetId)) throw new Error('采集任务关联的设备与本次排查的设备不一致。')
          const bound = devices.length === 1 && typeof devices[0].deviceId === 'string' && !!devices[0].deviceId.trim()
          const message = bound ? bindingCondition(devices[0]) ?? '查到这台设备关联的采集任务。'
            : !devices.length ? 'SOC 没有查到这台设备关联的采集任务。'
            : '无法确定这台设备使用的是哪一项采集任务。'
          return { ...store(context, 'collection-binding', bound ? 'observed' : 'unknown', { devices: redact(devices), response_verified: verified,
            message, gaps: bound ? [] : [message] }, receipts), branch: bound ? 'bound' : 'none', response_verified: verified, observation_id: value.observation_id ?? value.id, ...(bound ? { deviceId: devices[0].deviceId, items: [...COLLECTION_ITEMS] } : {}) }
        } catch (error: any) { businessFailure(context, error); return { ...store(context, 'collection-binding', 'failed', { ...errorFields(error) }, receipts), branch: 'none', response_verified: false } }
      },
      runState: queryCollection('get_admin_ingest_devices_run_state', 'collection-run-state'),
      configState: queryCollection('get_admin_ingest_devices_plugin_configs', 'collection-config'),
      heartbeat: extract(true), synchronization: extract(false),
      deviceTraffic: events(false), deviceLogs: events(true),
      unknownPath: path, noReplyPath: path,
      unknownGap: gap('unknown-management', '没有本次管理/网络响应，不能判断电、物理离线或设备正常；未释放响应后的采集检查'),
      noReplyGap: gap('unanswered-observation', '无响应不直接判断电；只保留实际观察和已关联路径证据，采集后继未执行'),
      branchResult: (value: Value, _config: Value, context: Context) => branchResult(value, context),
      summary(value: Value, _config: Value, context: Context) {
        const root = context.nodeId.slice(0, context.nodeId.lastIndexOf('/'))
        const resolved = requiredFact(context, `${root}/resolve`, 'resolve')
        if (resolved.ready !== true || !Array.isArray(value.items) || value.items.length !== OFFLINE_ITEMS.length) throw new Error('根汇总要求唯一对象和三项完整批次结果')
        const ids = [`${root}/resolve`]
        for (const [index, item] of OFFLINE_ITEMS.entries()) ids.push(...validateBranch(value.items[index], `${root}/offline-batch[${index}]`, item, index, context))
        const actual = Object.keys(context.shared.facts)
        if (new Set(ids).size !== ids.length || actual.length !== ids.length || actual.some(id => !ids.includes(id))) throw new Error('根汇总事实缺失、重复、跨Run或混入未选分支')
        const result = { ...report(context, context.nodeId), branch_results: value.items }
        progress(context, { status: 'completed', result })
        return result
      },
      blocked(_value: Value, _config: Value, context: Context) {
        const root = context.nodeId.slice(0, context.nodeId.lastIndexOf('/'))
        const resolved = requiredFact(context, `${root}/resolve`, 'resolve')
        if (resolved.ready !== false || Object.keys(context.shared.facts).length !== 1) throw new Error('解析阻塞终态混入依赖检查')
        const result = report(context, context.nodeId)
        progress(context, { status: 'completed', result })
        return result
      },
    },
    artifacts: faultReportArtifacts,
  }
  Object.assign(workflow.components, offlineEvidenceLoop(workflow.components,reassess))
  return workflow
}
