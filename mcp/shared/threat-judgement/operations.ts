import { createHash } from 'node:crypto'
import { aliases, claimOperation, envelope, fixedOperation, operations, pendingOperation, socErrorType, verifyOperation } from './soc.ts'

type Value = Record<string, any>
type Artifact = { id: string; filename: string; contentType: string; body: string }
export type Soc = ((connection: string, name: string, args: Value, signal: AbortSignal, fingerprint: string, timeoutMs?: number) => Promise<unknown>) & {
  fingerprint?: (id: string) => string
  threatCatalog?: (id: string, signal: AbortSignal, fingerprint: string) => Promise<Value[]>
}
export type Incident = {
  incident_id: string; run_id: string; judgement_id?: string; phase: string; claim_status?: string; writes: Set<string>
  readFailures?: Map<string, SocFailure>
}
type SocFailure = { operation: string; source: string; error_type: string; status_code: number | null }
export const socTimeoutSeconds = 120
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
  const selected = fixedOperation(payload, incident.incident_id, incident.judgement_id)
  const source = connection(config, selected.alias), expected = context.shared.fingerprints[source]
  if (!context.shared.allow.has(selected.name) || !expected || expected !== soc.fingerprint(source)) throw new Error('研判操作合同或连接发生变化')
  if (selected.write) {
    boundWrite(incident, selected)
    progress(context, incident, incident.phase, { dispatched_operation: selected.name })
  } else if (selected.name === pendingOperation
    ? incident.phase !== 'select' || !!incident.judgement_id
    : !incident.judgement_id || !['basic', 'enrich'].includes(incident.phase)) {
    throw new Error('认领未确认或不处于本案取证阶段')
  }
  return context.call(async () => {
    const timeoutMs = timeout * 1000
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([context.signal, workerSignal, deadline])
    signal.throwIfAborted()
    const failed = (type: string, status: number | null, definitive = false) => {
      const failure = { operation: selected.name, source, error_type: type, status_code: status }
      if (!selected.write) (incident.readFailures ??= new Map()).set(selected.name, failure)
      return { status: 'error', ...failure, ...(definitive ? { result: { code: status } } : {}) }
    }
    try {
      const result = await soc(source, selected.name, selected.args, signal, expected, timeoutMs + 5000)
      signal.throwIfAborted()
      const reply = envelope(result, selected.write)
      if (!selected.write && reply.status === 'error') {
        failed('error_type' in reply ? String(reply.error_type) : 'SocRejected', reply.status_code ?? null)
      }
      return reply
    } catch (error) {
      context.signal.throwIfAborted()
      workerSignal.throwIfAborted()
      if (deadline.aborted) return failed(selected.write ? 'SocWriteTimeout' : 'SocReadTimeout', null)
      const fault = error as { stage?: string; serverId?: string; operationId?: string; status?: number;
        receipt?: { details?: { stage?: string; httpStatus?: number; code?: string } } } | undefined
      if (fault?.stage !== 'invocation' || fault.serverId !== source || fault.operationId !== selected.name) throw error
      const upstream = fault.receipt?.details
      if (upstream?.stage === 'operation') {
        if (['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(upstream.code ?? '')) {
          return failed('SocTransportTimeout', null)
        }
        if (['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(upstream.code ?? '')) return failed('SocUnreachable', null)
        if (['ECONNRESET', 'UND_ERR_SOCKET'].includes(upstream.code ?? '')) return failed('SocConnectionInterrupted', null)
      }
      const status = upstream?.httpStatus ?? fault.status
      const type = status === undefined ? undefined : socErrorType(status, selected.write)
      if (!type || type === 'SocRejected' && ![401, 403, 404].includes(status!)) throw error
      return failed(type, status!, type === 'SocRejected')
    }
  })
}

export function socFailureReason(type?: string, code?: number | null) {
  const reasons: Record<number, string> = {
    400: 'SOC 拒绝了请求参数', 401: 'SOC 身份认证未通过', 403: 'SOC 调用账号缺少权限',
    404: 'SOC 未找到请求的事件或记录', 408: 'SOC 处理请求超时', 409: 'SOC 当前记录状态冲突',
    422: 'SOC 业务参数校验未通过', 429: 'SOC 限制了请求频率', 500: 'SOC 服务内部错误',
    502: 'SOC 网关未收到有效上游响应', 503: 'SOC 上游服务暂不可用', 504: 'SOC 网关等待上游响应超时',
  }
  const transport: Record<string, string> = {
    SocTransportTimeout: '连接 SOC 或读取响应时，传输层超时',
    SocUnreachable: '无法建立到 SOC 的连接',
    SocConnectionInterrupted: '与 SOC 的连接在收到完整回执前中断',
    SocReadTimeout: `等待 SOC 应答超过单次 ${socTimeoutSeconds} 秒`,
    SocReadTruncated: 'SOC 返回的数据超过响应上限，未能核实完整结果',
    SocWriteTimeout: `等待 SOC 应答超过单次 ${socTimeoutSeconds} 秒`,
    RuntimeError: '研判编排未能取得可核实的写入回执',
  }
  const reason = type === 'SocAuthServiceUnavailable' && code === 503 ? 'SOC API Key 认证服务暂不可用'
    : (code && reasons[code]) || transport[type ?? ''] || '未收到可核实的 SOC 应答'
  return code ? `${reason}（错误码 ${code}）` : reason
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
