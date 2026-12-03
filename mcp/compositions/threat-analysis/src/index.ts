import { createHash, randomUUID } from 'node:crypto'
import { openWorkspace, startWorker, algorithmSource } from './worker.ts'
import { aliases, claimOperation, envelope, fixedOperation, operations, verifyOperation } from './soc.ts'

type Value = Record<string, any>
type Route = { provider: string; model: string; reasoningEffort?: string }
type Artifact = { id: string; filename: string; contentType: string; body: string }
export type Soc = ((connection: string, name: string, args: Value, signal: AbortSignal, fingerprint: string) => Promise<unknown>) & {
  requireThreatReasoner?: () => unknown
  askThreatReasoner?: (entry: any, incident: Incident, phase: 'infer' | 'rules', request: Value, signal: AbortSignal) => Promise<Value>
  fingerprint?: (id: string) => string
  threatCatalog?: (id: string, signal: AbortSignal, fingerprint: string) => Promise<Value[]>
  threatModelRoute?: (options: Value | undefined, signal: AbortSignal) => Promise<Route>
  inferThreatFrozen?: (route: Route, request: Value, signal: AbortSignal) => Promise<Value>
}
export type Incident = {
  incident_id: string; run_id: string; judgement_id?: string; phase: string; claim_status?: string;
  worker?: ReturnType<typeof startWorker>; busy?: boolean; result?: Value; writes: Set<string>
}
type Shared = { scope: { incident_ids: string[] }; route: Route; reasoner?: unknown; fingerprints: Record<string, string>;
  threat_artifacts: Map<string, Artifact>; cases: Map<string, Incident>; admissions: Set<string>;
  workspace?: Awaited<ReturnType<typeof openWorkspace>>; allow: Set<string> }
export type Context = { runId: string; nodeId: string; signal: AbortSignal; shared: Shared;
  call<T>(fn: () => Promise<T>): Promise<T>; progress(value: Value): void }
type Preparation = Pick<Context, 'call'> & Partial<Pick<Context, 'shared'>>
const maxBatch = 10
export const incidentId = { type: 'string', pattern: '^INC-[0-9]{8}-[0-9]{6}$' }
export const runId = { type: 'string', pattern: '^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' }
const contentType = 'text/html; charset=utf-8'
export const inputSchema = { type: 'object', additionalProperties: false,
  properties: { incident_id: incidentId, incident_ids: { type: 'array', minItems: 1, maxItems: maxBatch, items: incidentId } },
  oneOf: [{ required: ['incident_id'] }, { required: ['incident_ids'] }] }
export const outputSchema = { type: 'object', additionalProperties: false,
  required: ['run_id', 'status', 'complete', 'counts', 'summary', 'results', 'source'], properties: {
    run_id: runId, status: { enum: ['completed', 'partial', 'failed', 'unknown'] }, complete: { type: 'boolean' },
    counts: { type: 'object' }, summary: { type: 'object' }, source: { type: 'object' },
    results: { type: 'array', minItems: 1, maxItems: maxBatch, items: { type: 'object', additionalProperties: true,
      required: ['incident_id', 'status', 'claim_status'], properties: {
        incident_id: incidentId, run_id: runId, status: { type: 'string' }, claim_status: { enum: ['claimed', 'rejected', 'unknown', 'not_attempted'] },
      } } },
  } }
const object = (value: unknown): value is Value => !!value && typeof value === 'object' && !Array.isArray(value)
const matches = (pattern: string, value: unknown): value is string => typeof value === 'string' && new RegExp(pattern).test(value)
const describe = (artifact: Artifact) => ({ id: artifact.id, filename: artifact.filename, contentType: artifact.contentType,
  bytes: Buffer.byteLength(artifact.body, 'utf8'), sha256: createHash('sha256').update(artifact.body, 'utf8').digest('hex') })

export function incidentIds(input: Value): string[] {
  const hasSingle = Object.hasOwn(input, 'incident_id')
  const ids = hasSingle ? [input.incident_id] : input.incident_ids
  if (Object.keys(input).length !== 1 || !Array.isArray(ids) || ids.length < 1 || ids.length > maxBatch || !ids.every(id => matches(incidentId.pattern, id))) {
    throw new Error('请提供一个事件 ID，或按原顺序提供 1–10 个事件 ID；二者不能同时填写')
  }
  return [...new Set<string>(ids)]
}
export function connection(config: Value, alias: string) {
  const bound = config.connections?.[alias]
  if (bound !== `ai-soc-${alias}`) throw new Error(`未绑定已登记的研判来源：${alias}`)
  return bound as string
}
function snapshotIdentity(incident: Incident) {
  const { run_id, incident_id, judgement_id, claim_status } = incident
  return { run_id, incident_id, ...(judgement_id ? { judgement_id } : {}), ...(claim_status ? { claim_status } : {}) }
}
function routeStage(incident: Incident) { return { ...snapshotIdentity(incident), phase: incident.phase } }
function unknown(incident: Incident, phase: string) {
  incident.phase = 'finish'
  const message = phase === 'claim' ? '认领状态未知；未继续取证或写入，请核对原运行。'
    : '研判阶段未返回可确认回执；请核对原运行和已知的研判记录，不重跑或补发。'
  incident.result = { ...snapshotIdentity(incident), status: 'unknown', claim_status: incident.claim_status ?? 'unknown',
    error_code: `THREAT_${phase.toUpperCase()}_UNKNOWN`, delivery: { status: 'unknown', markdown: message } }
  return routeStage(incident)
}
function assertStage(input: Value, context: Context, phase: string) {
  const state = context.shared.cases.get(input.incident_id)
  if (!state || state.run_id !== input.run_id || state.phase !== phase || input.phase !== phase || state.busy) throw new Error('研判节点与本次案内状态不一致')
  return state
}
function progress(context: Context, incident: Incident, stage: string, extra: Value = {}) {
  context.progress({ status: 'running', incident_id: incident.incident_id, result: { ...snapshotIdentity(incident), stage, ...extra } })
}
export function admitReport(state: Incident, result: Value, html: unknown, shared: Pick<Shared, 'threat_artifacts'>) {
  const meta = result.delivery?.storage?.report
  if (meta?.status !== 'saved') return
  if (typeof html !== 'string') { result.report_status = 'not_saved'; return }
  const artifact = { id: `report-${state.run_id}`, filename: `${state.incident_id}-${state.run_id}.html`, contentType, body: html }
  const report = describe(artifact)
  if (meta.file_name !== report.filename || meta.sha256 !== report.sha256 || report.bytes !== meta.size_bytes || report.bytes < 1 || report.bytes > 1024 * 1024) {
    result.report_status = 'not_saved'
    return
  }
  shared.threat_artifacts.set(artifact.id, artifact)
  result.report = report
}
export function projectResult(value: Value) {
  const { result: _evidence, ...delivery } = value
  return delivery // 用户交付使用固定摘要；证据正文保留在同次 SOC resultJson 与报告中。
}
function gather(input: Value, context: Context) {
  if (!Array.isArray(input.items) || input.items.length !== context.shared.scope.incident_ids.length) throw new Error('研判结果列表与冻结范围不一致')
  const results = context.shared.scope.incident_ids.map((id, i) => {
    const state = context.shared.cases.get(id), item = input.items[i]
    if (state?.result && state.run_id === item?.run_id && item.incident_id === id) return state.result
    return { incident_id: id, ...(state ? { run_id: state.run_id } : {}), status: state ? 'unknown' : 'failed',
      claim_status: state?.claim_status ?? (state ? 'unknown' : 'not_attempted'), error_code: 'THREAT_STAGE_NO_RESULT' }
  })
  const completed = results.filter(x => x.status === 'completed').length
  const unsure = results.filter(x => x.status === 'unknown' || x.claim_status === 'unknown' || x.delivery?.storage?.summary?.status === 'unknown').length
  const complete = completed === results.length && unsure === 0
  const status = complete ? 'completed' : completed ? 'partial' : unsure ? 'unknown' : 'failed'
  return { run_id: context.runId, status, complete, counts: { total: results.length, completed, unknown: unsure },
    summary: { text: `本次共 ${results.length} 件，形成结论 ${completed} 件；以逐件校验、回写和报告状态为准。` },
    source: algorithmSource, results }
}

async function step(phase: string, input: Value, _config: Value, context: Context) {
  const state = assertStage(input, context, phase)
  state.busy = true
  try {
    context.signal.throwIfAborted()
    progress(context, state, phase)
    const response = await state.worker!.step(phase)
    if (response.identity?.run_id !== state.run_id || response.identity?.incident_id !== state.incident_id) throw new Error('案内阶段回执身份不符')
    state.phase = response.phase
    state.claim_status = response.claim_status
    if (response.identity.judgement_id) state.judgement_id = response.identity.judgement_id
    progress(context, state, phase, { next_phase: state.phase })
    return routeStage(state)
  } catch {
    context.signal.throwIfAborted()
    return unknown(state, phase)
  } finally { state.busy = false }
}

function boundWrite(incident: Incident, operation: ReturnType<typeof fixedOperation>) {
  if (operation.name === claimOperation) {
    if (incident.phase !== 'claim' || incident.judgement_id) throw new Error('仅可认领一次')
  } else if (incident.phase !== 'write' || operation.args.body?.runId !== incident.run_id) {
    throw new Error('终态请求不属于本次研判')
  }
  if (incident.writes.has(incident.phase)) throw new Error('本阶段已调度写入；仅允许回查')
  incident.writes.add(incident.phase)
}

export async function dependency(soc: Required<Soc>, kind: 'soc' | 'model', payload: Value, timeout: number,
  incident: Incident, config: Value, context: Context, workerSignal = context.signal) {
  const signal = AbortSignal.any([context.signal, workerSignal, AbortSignal.timeout(timeout * 1000)])
  if (kind === 'model') {
    if (!['infer', 'rules'].includes(incident.phase) || payload.model !== context.shared.route.model) throw new Error('推理不属于本次冻结研判')
    if (context.shared.reasoner) {
      progress(context, incident, incident.phase, { reasoning: 'business_agent' })
      return soc.askThreatReasoner(context.shared.reasoner, incident, incident.phase as 'infer' | 'rules', payload, signal)
    }
    return context.call(() => soc.inferThreatFrozen(context.shared.route, payload, signal))
  }
  const selected = fixedOperation(payload, incident.incident_id, incident.judgement_id)
  const source = connection(config, selected.alias), expected = context.shared.fingerprints[source]
  if (!context.shared.allow.has(selected.name) || !expected || expected !== soc.fingerprint(source)) throw new Error('研判操作合同或连接发生变化')
  if (selected.write) {
    boundWrite(incident, selected)
    progress(context, incident, incident.phase, { dispatched_operation: selected.name })
  } else if (!incident.judgement_id || !['basic', 'enrich'].includes(incident.phase)) {
    throw new Error('认领未确认或不处于本案取证阶段')
  }
  const result = await context.call(() => {
    signal.throwIfAborted()
    return soc(source, selected.name, selected.args, signal, expected)
  })
  return envelope(result, selected.write)
}

export function assertAdapter(soc: Soc): asserts soc is Required<Soc> {
  if (!soc.threatCatalog || !soc.fingerprint) {
    throw new Error('当前运行环境未装载固定研判模型及操作目录；未认领事件')
  }
}

export async function freezeOperations(soc: Required<Soc>, config: Value, signal: AbortSignal, parent?: Preparation) {
  const fingerprints: Record<string, string> = {}, allow = new Set<string>()
  async function work(alias: string) {
    const source = connection(config, alias), fingerprint = soc.fingerprint(source)
    const spec = await soc.threatCatalog(source, signal, fingerprint)
    if (fingerprint !== soc.fingerprint(source)) throw new Error('研判来源在预检时变化；未认领事件')
    fingerprints[source] = fingerprint
    for (const item of operations.filter(operation => operation.alias === alias)) {
      const entries = spec.filter(entry => entry?.name === item.name)
      // GET 可同时投影为工具与资源；写入和证据检索 POST 只接受唯一、参数精确的工具定义。
      if (!entries.length || (item.fields && entries.length !== 1) || !entries.every(entry => verifyOperation(entry, item))) {
        throw new Error(`不可核实当前研判操作：${item.name}；未认领事件`)
      }
      allow.add(item.name)
    }
  }
  for (const alias of aliases) await (parent?.call ? parent.call(() => work(alias)) : work(alias))
  return { fingerprints, allow }
}

async function prepare(soc: Soc, input: Value, config: Value, signal: AbortSignal, parent?: Preparation): Promise<Shared> {
  const ids = incidentIds(input)
  assertAdapter(soc)
  const migrated = config.options?.reasoning === 'business-agent'
  const reasoner = migrated ? soc.requireThreatReasoner?.() : undefined
  if (migrated && (!reasoner || !soc.askThreatReasoner)) throw new Error('业务智能体未接入；未认领事件')
  if (!migrated && (!soc.threatModelRoute || !soc.inferThreatFrozen)) throw new Error('历史研判模型未装载；未认领事件')
  const route = migrated ? { provider: 'business-agent', model: 'business-agent' } : await soc.threatModelRoute(config.options?.analysisModel, signal)
  const fixed = await freezeOperations(soc, config, signal, parent)
  return { scope: { incident_ids: ids }, route, reasoner, ...fixed, cases: new Map(), admissions: new Set(),
    threat_artifacts: parent?.shared?.threat_artifacts instanceof Map ? parent.shared.threat_artifacts : new Map() }
}

async function prepareBatch(input: Value, _config: Value, context: Context) {
  const ids = incidentIds(input)
  if (JSON.stringify(ids) !== JSON.stringify(context.shared.scope.incident_ids) || context.shared.workspace) throw new Error('研判请求范围与原生运行不符')
  const workspace = await openWorkspace()
  context.shared.workspace = workspace
  context.signal.addEventListener('abort', () => { void cleanup(context.shared).catch(() => undefined) }, { once: true })
  return { items: ids.map(id => ({ incident_id: id })) }
}

async function claim(soc: Soc, input: Value, config: Value, context: Context) {
  assertAdapter(soc)
  const id = input.item?.incident_id
  if (context.shared.scope.incident_ids[input.index] !== id || !matches(incidentId.pattern, id) || context.shared.admissions.has(id)) throw new Error('本次范围没有该候选或已办理')
  const state: Incident = { incident_id: id, run_id: `run-${randomUUID()}`, phase: 'claim', writes: new Set() }
  context.shared.admissions.add(id)
  context.shared.cases.set(id, state)
  context.signal.throwIfAborted()
  try {
    state.worker = startWorker(context.shared.workspace!.root, state, context.shared.route.model, context.signal,
      (kind, payload, timeout, signal) => dependency(soc, kind, payload, timeout, state, config, context, signal))
  } catch { return unknown(state, 'claim') }
  return step('claim', routeStage(state), config, context)
}

async function finish(input: Value, _config: Value, context: Context) {
  const state = assertStage(input, context, 'finish')
  state.busy = true
  try {
    if (!state.result) {
      const response = await state.worker!.step('finish')
      const result = response.result
      if (response.phase !== 'done' || result?.run_id !== state.run_id || result?.incident_id !== state.incident_id) throw new Error('案内终态回执不匹配')
      admitReport(state, result, response.report_html, context.shared)
      state.result = projectResult(result)
    }
  } catch {
    context.signal.throwIfAborted()
    unknown(state, 'finish')
  } finally {
    await state.worker?.close()
    state.worker = undefined
    state.phase = 'done'
  }
  context.progress({ status: 'completed', result: state.result })
  return state.result!
}

async function finishBatch(input: Value, _config: Value, context: Context) {
  try {
    const result = gather(input, context)
    context.progress({ status: 'completed', result })
    return result
  } finally { await cleanup(context.shared) }
}

function artifacts(result: Value, context?: Pick<Context, 'runId' | 'shared'>) {
  if (!context || context.runId !== result.run_id || !Array.isArray(result.results)) return []
  return result.results.flatMap(item => {
    const artifact = context.shared.threat_artifacts.get(item.report?.id)
    if (!artifact || item.incident_id !== context.shared.cases.get(item.incident_id)?.result?.incident_id) return []
    const descriptor = describe(artifact)
    return Object.entries(descriptor).every(([key, value]) => item.report[key] === value) ? [artifact] : []
  })
}

export function create(soc: Soc) {
  return {
    inputSchema, outputSchema, artifacts,
    connections: (config: Value) => aliases.map(alias => connection(config, alias)),
    prepare: prepare.bind(undefined, soc),
    components: {
      prepareBatch, claim: claim.bind(undefined, soc),
      basic: step.bind(undefined, 'basic'), enrich: step.bind(undefined, 'enrich'), infer: step.bind(undefined, 'infer'),
      rules: step.bind(undefined, 'rules'), write: step.bind(undefined, 'write'), finish, finishBatch,
    },
  }
}

async function cleanup(shared: Shared) {
  await Promise.allSettled([...shared.cases.values()].map(item => item.worker?.close()))
  await shared.workspace?.close()
  shared.workspace = undefined
}
