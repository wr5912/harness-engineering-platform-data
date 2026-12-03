import { createHash } from 'node:crypto'
import { aliases, claimOperation, envelope, fixedOperation, operations, verifyOperation } from './soc.ts'

type Value = Record<string, any>
type Artifact = { id: string; filename: string; contentType: string; body: string }
export type Soc = ((connection: string, name: string, args: Value, signal: AbortSignal, fingerprint: string) => Promise<unknown>) & {
  fingerprint?: (id: string) => string
  threatCatalog?: (id: string, signal: AbortSignal, fingerprint: string) => Promise<Value[]>
}
export type Incident = {
  incident_id: string; run_id: string; judgement_id?: string; phase: string; claim_status?: string; writes: Set<string>
}
type Shared = { fingerprints: Record<string, string>; allow: Set<string>; threat_artifacts: Map<string, Artifact> }
export type Context = { runId: string; nodeId: string; signal: AbortSignal; shared: Shared;
  call<T>(fn: () => Promise<T>): Promise<T>; progress(value: Value): void }
type Preparation = Pick<Context, 'call'>
export const incidentId = { type: 'string', pattern: '^INC-[0-9]{8}-[0-9]{6}$' }
export const runId = { type: 'string', pattern: '^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' }
const contentType = 'text/html; charset=utf-8'
const describe = (artifact: Artifact) => ({ id: artifact.id, filename: artifact.filename, contentType: artifact.contentType,
  bytes: Buffer.byteLength(artifact.body, 'utf8'), sha256: createHash('sha256').update(artifact.body, 'utf8').digest('hex') })

export function connection(config: Value, alias: string) {
  const bound = config.connections?.[alias]
  if (bound !== `ai-soc-${alias}`) throw new Error(`未绑定已登记的研判来源：${alias}`)
  return bound as string
}
function snapshotIdentity(incident: Incident) {
  const { run_id, incident_id, judgement_id, claim_status } = incident
  return { run_id, incident_id, ...(judgement_id ? { judgement_id } : {}), ...(claim_status ? { claim_status } : {}) }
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
function boundWrite(incident: Incident, operation: ReturnType<typeof fixedOperation>) {
  if (operation.name === claimOperation) {
    if (incident.phase !== 'claim' || incident.judgement_id) throw new Error('仅可认领一次')
  } else if (incident.phase !== 'write' || operation.args.body?.runId !== incident.run_id) {
    throw new Error('终态请求不属于本次研判')
  }
  if (incident.writes.has(incident.phase)) throw new Error('本阶段已调度写入；仅允许回查')
  incident.writes.add(incident.phase)
}

export async function dependency(soc: Required<Soc>, payload: Value, timeout: number,
  incident: Incident, config: Value, context: Context, workerSignal = context.signal) {
  const signal = AbortSignal.any([context.signal, workerSignal, AbortSignal.timeout(timeout * 1000)])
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
    throw new Error('当前运行环境未装载研判操作目录；未认领事件')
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
