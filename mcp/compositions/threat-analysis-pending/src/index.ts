import { createHash } from 'node:crypto'

const OPERATION = 'get_correlate_incident_judge_pending'
const CHILD = 'threat-analysis'
const PAGE_SIZES = [10, 5, 2, 1]
const CANDIDATE_LIMIT = 100
const INCIDENT_ID = /^INC-\d{8}-\d{6}$/
const RUN_ID = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const DIGEST = /^[a-f0-9]{64}$/
const ARTIFACT_ID = /^[A-Za-z0-9._-]{1,120}$/
const HTML_TYPES = ['text/html', 'text/html; charset=utf-8']
const OPENAPI_META = 'io.deepseek.dsh/openapi-response'

type Obj = Record<string, any>
type Soc = ((connection: string, operation: string, args: Obj, signal: AbortSignal, fingerprint: string) => Promise<unknown>) & {
  requireThreatReasoner?: () => unknown
  fingerprint?: (connection: string) => string
  describe?: (connection: string, operation: string, signal: AbortSignal) => Promise<{ readonly?: boolean; fingerprint?: string }>
}
type Fixed = { compositionId: string; versionId: string }
type Artifact = { id: string; filename: string; contentType: string; body: string }
type Report = Omit<Artifact, 'body'> & { bytes: number; sha256: string }
type Finding = { incident_id: string; status: string; run_id?: string; report?: Report; report_status?: 'not_saved'; [key: string]: unknown }
type Pagination = { number: number; sizeIndex: number; more: boolean; deadline: AbortSignal }
type Progress = {
  ids: string[]
  results: Finding[]
  selected?: string
  dispatching: boolean
  attempted: 0 | 1
  pagination?: Pagination
  error?: Obj
}
type Shared = { pending: Progress; connection_fingerprints: Record<string, string>; threat_artifacts: Map<string, Artifact> }
type Context = {
  runId: string
  signal: AbortSignal
  shared: Shared
  call<T>(work: () => Promise<T>): Promise<T>
  composition?: (selection: Fixed, input: { incident_id: string }) => Promise<unknown>
}

const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value)
const code = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) ? value
  : typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined
const label = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
const runId = (value: unknown): value is string => typeof value === 'string' && RUN_ID.test(value)
const http = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
const fields = ['rows', 'records', 'items', 'list']

class PendingError extends Error {
  readonly failureCode: string
  readonly stage: string
  readonly details: Obj
  constructor(failureCode: string, stage: string, reason: string, details: Obj = {}) {
    super(reason)
    this.failureCode = failureCode
    this.stage = stage
    this.details = details
  }
}
const formatFailure = (message: string) => new PendingError('PENDING_RESPONSE_INVALID', 'parse', message)
const oversized = () => new PendingError('PENDING_RESPONSE_TOO_LARGE', 'invocation', '待研判列表响应超过传输上限。')
const truncated = () => new PendingError('PENDING_RESPONSE_INVALID', 'parse', '待研判列表回执被截断。', { truncated: true })
const mcpBody = (reply: Obj) => {
  if (reply.structuredContent !== undefined) return reply.structuredContent
  if (Array.isArray(reply.content)) {
    if (reply.content.length !== 1 || reply.content[0]?.type !== 'text' || typeof reply.content[0].text !== 'string') {
      throw formatFailure('MCP 回执缺少唯一 JSON 正文。')
    }
    try { return JSON.parse(reply.content[0].text) }
    catch { throw formatFailure('MCP 回执正文不是 JSON。') }
  }
  return typeof reply.ok === 'boolean' && Object.hasOwn(reply, 'json') ? reply.json : reply
}

function publicReason(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  return value.slice(0, 1000)
    .replace(/\b(?:https?|file):\/\/[^\s，；]+/gi, '[地址省略]')
    .replace(/\b(?:authorization|token|password|passwd|api[_-]?key|secret|credential)\b\s*[:=]\s*(?:Bearer\s+)?[^\s，；]+/gi, '[凭据省略]')
    .replace(/\bBearer\s+[^\s，；]+/gi, '[凭据省略]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 300)
}
function upstreamDetails(value: unknown) {
  if (!object(value)) return {}
  const upstreamCode = code(value.error?.code ?? value.code)
  const reason = publicReason(value.error?.message ?? value.msg ?? value.message)
  return {
    ...(upstreamCode === undefined ? {} : { upstream_code: upstreamCode }),
    ...(reason ? { upstream_reason: reason } : {}),
  }
}
function unwrapPending(reply: unknown): unknown {
  if (!object(reply)) return reply
  if (reply._truncated === true) throw truncated()
  const status = http(reply._meta?.[OPENAPI_META]?.status) ?? http(reply.status)
  if (reply.isError !== true && reply.ok !== false && (status === undefined || status === 200)) return mcpBody(reply)
  let rejected
  try { rejected = mcpBody(reply) } catch { /* 仍保留错误响应的 HTTP 结果 */ }
  throw new PendingError('PENDING_REQUEST_FAILED', 'invocation', '待研判列表读取返回错误。', {
    ...(status === undefined ? {} : { http_status: status }), ...upstreamDetails(rejected),
  })
}
function assertBusinessSuccess(value: unknown) {
  if (!object(value)) return
  if (value.error || Object.hasOwn(value, 'code') && ![200, '200'].includes(value.code)) {
    throw new PendingError('PENDING_BUSINESS_FAILED', 'upstream', '待研判列表业务回执未成功。', upstreamDetails(value))
  }
  if (value._truncated === true || value.data?._truncated === true) throw truncated()
}
function incidentIdsFromRow(row: unknown): string[] {
  if (!object(row)) return []
  const id = row.incidentId ?? row.incident_id ?? row.id
  if (typeof id !== 'string' || !INCIDENT_ID.test(id)) return []
  const ambiguous = [row.incidentId, row.incident_id, row.id].some(other =>
    typeof other === 'string' && INCIDENT_ID.test(other) && other !== id)
  return ambiguous ? [] : [id]
}
function pendingPage(reply: unknown, pageSize: number, firstPage: boolean) {
  const value = unwrapPending(reply)
  assertBusinessSuccess(value)
  // 不把缺失列表或全坏行当成空表。
  const variants = (entry: unknown) => object(entry) ? fields.map(key => entry[key]) : []
  const data = object(value) ? value.data : undefined
  const lists = [...variants(data), data, ...variants(value), value].filter(Array.isArray)
  const rows = lists[0]
  if (!rows || rows.length > pageSize) throw formatFailure('待研判回执缺少有效的分页列表。')
  const inconsistentTotal = [data, value].some(item => object(item) && Object.hasOwn(item, 'total') && ![0, '0'].includes(item.total))
  if (!rows.length && (firstPage && inconsistentTotal || lists.some(list => list.length))) {
    throw formatFailure('待研判首页为空，但同一回执的其他列表或总数与空表矛盾。')
  }
  const ids = [...new Set(rows.flatMap(incidentIdsFromRow))]
  if (rows.length && !ids.length) throw formatFailure('待研判列表非空，但没有合法、无歧义的事件 ID。')
  return { ids, count: rows.length }
}

export function pendingIncidentIds(reply: unknown): string[] {
  return pendingPage(reply, CANDIDATE_LIMIT, true).ids
}

const inputSchema = { type: 'object', required: ['batch_size'], additionalProperties: false,
  properties: { batch_size: { type: 'integer', const: 1 } } }
const text = { type: 'string' }
const integer = { type: 'integer', minimum: 0 }
const errorCodeSchema = { type: ['integer', 'string'] }
const reportSchema = {
  type: 'object', additionalProperties: false, required: ['id', 'filename', 'contentType', 'bytes', 'sha256'],
  properties: {
    id: { ...text, pattern: ARTIFACT_ID.source }, filename: { ...text, pattern: '\\.html$', maxLength: 200 },
    contentType: { enum: HTML_TYPES }, bytes: { ...integer, minimum: 1 }, sha256: { ...text, pattern: DIGEST.source },
  },
}
const storageStatuses = ['saved', 'failed', 'unknown', 'not_configured']
const storageState = { type: 'object', additionalProperties: false, required: ['status'],
  properties: { status: { enum: storageStatuses } } }
const validationState = { type: 'object', additionalProperties: false, required: ['status'],
  properties: { status: { enum: ['passed', 'passed_with_warnings', 'failed', 'not_applicable_fast_classification'] } } }
const deliverySchema = { type: 'object', additionalProperties: false, properties: {
  status: text, markdown: text,
  storage: { type: 'object', additionalProperties: false, properties: { summary: storageState, report: storageState } },
} }
const pendingErrorSchema = {
  type: 'object', additionalProperties: false, required: ['code', 'stage', 'connection_id', 'operation_id', 'reason'],
  properties: {
    code: text, stage: { enum: ['discovery', 'invocation', 'upstream', 'parse'] }, connection_id: text,
    operation_id: { const: OPERATION }, reason: text, http_status: integer, mcp_status: integer,
    upstream_code: errorCodeSchema, upstream_reason: text,
  },
}
const outputSchema = {
  type: 'object', additionalProperties: false,
  required: ['schema_version', 'run_id', 'status', 'requested', 'found', 'attempted', 'completed', 'skipped_claim_rejected', 'failed', 'stopped_reason', 'results'],
  properties: {
    schema_version: { const: '1.1' }, run_id: { type: 'string', pattern: RUN_ID.source }, status: { enum: ['completed', 'failed'] },
    requested: { const: 1 }, found: integer, attempted: { enum: [0, 1] }, completed: { enum: [0, 1] },
    skipped_claim_rejected: integer, failed: { enum: [0, 1] },
    stopped_reason: { enum: ['empty', 'drained', 'max_events', 'pending_fetch_failed', 'pending_response_invalid'] },
    error_type: text, pending_error: pendingErrorSchema,
    results: { type: 'array', maxItems: CANDIDATE_LIMIT, items: { type: 'object', additionalProperties: false,
      required: ['incident_id', 'status'], properties: {
        incident_id: { type: 'string', pattern: INCIDENT_ID.source }, run_id: { type: 'string', pattern: RUN_ID.source }, status: text,
        reason: text, claim_status: text, error_code: errorCodeSchema, error_type: text,
        model_provider: { ...text, maxLength: 128 }, model: { ...text, maxLength: 200 },
        prompt_sha256: { ...text, pattern: DIGEST.source },
        validation: validationState, delivery: deliverySchema, report: reportSchema, report_status: { const: 'not_saved' },
      } } },
  },
}

function fixedDependency(config: Obj): Fixed {
  const entries = config.options?.fixedDependencies
  const choice = Array.isArray(entries) && entries.length === 1 ? entries[0] : undefined
  if (choice?.compositionId !== CHILD || typeof choice.versionId !== 'string' || !DIGEST.test(choice.versionId)) {
    throw new Error('须声明主研判编排的唯一真实固定版本。')
  }
  return { compositionId: CHILD, versionId: choice.versionId }
}
function connection(config: Obj) {
  const id = config.connections?.correlate
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id)) throw new Error('未绑定待研判关联事件来源。')
  return id
}
function validation(input: Obj) {
  if (!object(input) || Object.keys(input).length !== 1 || input.batch_size !== 1) throw new Error('仅接受 {batch_size: 1}。')
}

function projectReport(value: unknown): Report | undefined {
  if (!object(value) || typeof value.id !== 'string' || !ARTIFACT_ID.test(value.id)
    || typeof value.filename !== 'string' || !value.filename.endsWith('.html') || /[/\\\x00-\x1f\x7f]/.test(value.filename)
    || value.filename.length > 200 || !HTML_TYPES.includes(value.contentType)
    || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || typeof value.sha256 !== 'string' || !DIGEST.test(value.sha256)) return undefined
  const { id, filename, contentType, bytes, sha256 } = value
  return { id, filename, contentType, bytes, sha256 }
}
function childStatus(item: Obj) {
  if (item.status === 'claim_failed' && item.claim_status === 'rejected' && item.skip_pending_candidate === true) return 'skipped_claim_rejected'
  if (item.status === 'skipped_claim_rejected' || item.claim_status === 'unknown') return 'unknown'
  return item.status
}
function projectDelivery(value: unknown) {
  if (!object(value)) return undefined
  const storage = Object.fromEntries(['summary', 'report'].flatMap(key => {
    const status = value.storage?.[key]?.status
    return storageStatuses.includes(status) ? [[key, { status }]] : []
  }))
  const delivery = {
    ...(label(value.status) ? { status: value.status } : {}),
    ...(typeof value.markdown === 'string' ? { markdown: value.markdown } : {}),
    ...(Object.keys(storage).length ? { storage } : {}),
  }
  return Object.keys(delivery).length ? delivery : undefined
}
function projectChildItem(item: Obj, incident: string): Finding {
  const status = childStatus(item)
  const errorCode = code(item.error_code)
  const reason = publicReason(item.reason ?? item.business_message)
  const delivery = projectDelivery(item.delivery)
  const report = status === 'skipped_claim_rejected' ? undefined : projectReport(item.report)
  const reportStatus = status !== 'skipped_claim_rejected' && !report && (item.report !== undefined || item.report_status === 'not_saved')
    ? 'not_saved' : undefined
  return { incident_id: incident, run_id: item.run_id, status,
    ...(label(item.claim_status) ? { claim_status: item.claim_status } : {}),
    ...(typeof item.model_provider === 'string' && item.model_provider.length <= 128 &&
      typeof item.model === 'string' && item.model.length <= 200 &&
      typeof item.prompt_sha256 === 'string' && DIGEST.test(item.prompt_sha256)
      ? { model_provider: item.model_provider, model: item.model, prompt_sha256: item.prompt_sha256 } : {}),
    ...(errorCode === undefined ? {} : { error_code: errorCode }),
    ...(reason ? { reason } : {}),
    ...(validationState.properties.status.enum.includes(item.validation?.status) ? { validation: { status: item.validation.status } } : {}),
    ...(delivery ? { delivery } : {}),
    ...(report ? { report } : {}),
    ...(reportStatus ? { report_status: reportStatus } : {}),
  }
}
function childFinding(value: unknown, incident: string, root: string): Finding {
  const item = object(value) && value.run_id === root && label(value.status) && Array.isArray(value.results) && value.results.length === 1
    ? value.results[0] : undefined
  if (!object(item) || item.incident_id !== incident || !runId(item.run_id) || item.run_id === root || !label(item.status)) {
    return { incident_id: incident, status: 'unknown', error_code: 'CHILD_RESULT_INVALID', reason: '未取得可核对的同事件研判结果；不改领其他候选。' }
  }
  return projectChildItem(item, incident)
}

function verifiedArtifact(item: Finding, shared: Shared): Artifact | undefined {
  const report = projectReport(item.report)
  if (!report || !runId(item.run_id) || report.id !== `report-${item.run_id}` || !(shared.threat_artifacts instanceof Map)) return undefined
  const artifact = shared.threat_artifacts.get(report.id)
  if (!artifact || artifact.id !== report.id || artifact.filename !== report.filename || artifact.contentType !== report.contentType
    || typeof artifact.body !== 'string' || Buffer.byteLength(artifact.body, 'utf8') !== report.bytes
    || createHash('sha256').update(artifact.body, 'utf8').digest('hex') !== report.sha256) return undefined
  return { id: artifact.id, filename: artifact.filename, contentType: artifact.contentType, body: artifact.body }
}
function publicResult(item: Finding, shared: Shared): Finding {
  if (!item.report || verifiedArtifact(item, shared)) return item
  const { report: _unsafeReference, ...result } = item
  return { ...result, report_status: 'not_saved' }
}
function artifacts(result: Obj, context?: Pick<Context, 'runId' | 'shared'>): Artifact[] {
  if (!context || result.run_id !== context.runId || result.attempted !== 1 || !Array.isArray(result.results)) return []
  const live = result.results.filter(item => object(item) && item.status !== 'skipped_claim_rejected')
  if (live.length !== 1) return []
  const item = live[0] as Finding
  const observed = context.shared.pending.results.at(-1)
  if (!observed || item.incident_id !== observed.incident_id || item.run_id !== observed.run_id || item.status !== observed.status) return []
  const expected = projectReport(observed.report), returned = projectReport(item.report)
  if (!expected || !returned || Object.entries(expected).some(([key, value]) => returned[key as keyof Report] !== value)) return []
  const artifact = verifiedArtifact(observed, context.shared)
  return artifact ? [artifact] : []
}

function summary(context: Context) {
  const state = context.shared.pending
  const completed = state.results.filter(item => item.status === 'completed').length
  return {
    schema_version: '1.1', run_id: context.runId, requested: 1, found: state.ids.length, attempted: state.attempted,
    completed, skipped_claim_rejected: state.results.length - state.attempted,
    failed: state.error ? 1 : state.attempted - completed, status: state.error ? 'failed' : 'completed',
    stopped_reason: state.error ? state.error.code === 'PENDING_RESPONSE_INVALID' ? 'pending_response_invalid' : 'pending_fetch_failed'
      : !state.ids.length ? 'empty' : state.results.length === state.ids.length ? 'drained' : 'max_events',
    results: state.results.map(item => publicResult(item, context.shared)),
    ...(state.error ? { pending_error: state.error, error_type: state.error.code } : {}),
  }
}

async function assertListOperation(soc: Soc, id: string, fingerprint: string, signal: AbortSignal, context: Context) {
  if (!fingerprint || !soc.describe) throw new PendingError('PENDING_DISCOVERY_FAILED', 'discovery', '只读操作目录未装载。')
  const found = await context.call(() => soc.describe!(id, OPERATION, signal))
  if (found?.readonly !== true || found.fingerprint !== fingerprint) {
    throw new PendingError('PENDING_DISCOVERY_FAILED', 'discovery', '未核实列表操作为本次冻结连接的 GET。')
  }
}
function requestFailure(error: any, stage: string, connection_id: string, timedOut: boolean) {
  const failure = error instanceof PendingError ? error : undefined
  const status = http(error?.status)
  const reason = failure?.message ?? (timedOut ? '待研判列表读取超时。'
    : stage === 'discovery' ? '未取得列表操作目录。' : '未取得列表调用回执。')
  return {
    code: failure?.failureCode ?? (stage === 'discovery' ? 'PENDING_DISCOVERY_FAILED' : 'PENDING_REQUEST_FAILED'),
    stage: failure?.stage ?? (['discovery', 'invocation'].includes(error?.stage) ? error.stage : stage),
    connection_id, operation_id: OPERATION, reason,
    ...(status === undefined ? {} : { mcp_status: status }),
    ...upstreamDetails({ code: error?.code, ...error?.receipt, message: error?.receipt?.message ?? error?.message }),
    ...failure?.details,
  }
}

function prepare(soc: Soc, input: Obj, config: Obj, signal: AbortSignal): Shared {
  signal.throwIfAborted()
  validation(input)
  if (config.options?.reasoning === 'business-agent' && !soc.requireThreatReasoner?.()) throw new Error('业务智能体未接入；未读取待研判事件')
  fixedDependency(config)
  const id = connection(config), fingerprint = soc.fingerprint?.(id)
  if (!fingerprint) throw new Error('待研判关联事件来源指纹未装载。')
  return {
    pending: { ids: [], results: [], dispatching: false, attempted: 0 }, connection_fingerprints: { [id]: fingerprint },
    // 固定子准备阶段可复用此运行内 Map，快照和图回调的 JSON 不包含其条目。
    threat_artifacts: new Map<string, Artifact>(),
  }
}

async function listPending(soc: Soc, input: Obj, config: Obj, context: Context) {
  validation(input)
  context.signal.throwIfAborted()
  const id = connection(config), fingerprint = context.shared.connection_fingerprints[id]
  const state = context.shared.pending
  const deadline = AbortSignal.any([context.signal, AbortSignal.timeout(120_000)])
  try {
    await assertListOperation(soc, id, fingerprint, deadline, context)
  } catch (error: any) {
    context.signal.throwIfAborted()
    if (error?.persistenceFailure) throw error
    state.error = requestFailure(error, 'discovery', id, deadline.aborted || error?.name === 'TimeoutError')
    return { route: 'failed' }
  }
  state.pagination = { number: 1, sizeIndex: 0, more: true, deadline }
  await readCandidates(soc, config, context)
  return { route: state.error ? 'failed' : state.ids.length ? 'ready' : 'empty' }
}

async function readCandidates(soc: Soc, config: Obj, context: Context) {
  const state = context.shared.pending, paging = state.pagination!
  const id = connection(config), fingerprint = context.shared.connection_fingerprints[id]
  while (paging.more && state.results.length === state.ids.length && state.ids.length < CANDIDATE_LIMIT) {
    const pageSize = PAGE_SIZES[paging.sizeIndex], pageNum = paging.number
    try {
      paging.deadline.throwIfAborted()
      const reply = await context.call(() => soc(id, OPERATION, { pageNum, pageSize, previewPriority: false }, paging.deadline, fingerprint))
      context.signal.throwIfAborted()
      const { ids, count } = pendingPage(reply, pageSize, pageNum === 1)
      for (const next of ids) {
        if (state.ids.length === CANDIDATE_LIMIT) break
        if (!state.ids.includes(next)) state.ids.push(next)
      }
      paging.more = count === pageSize && pageNum * pageSize < CANDIDATE_LIMIT
      paging.number++
    } catch (error: any) {
      context.signal.throwIfAborted()
      if (error?.persistenceFailure) throw error
      const detail = error?.details?.upstream_reason ?? error?.receipt?.error?.message ?? error?.receipt?.error ?? error?.message
      const tooLarge = typeof detail === 'string' && /上游响应过大|response (?:body |message )?too large|message length.*exceeds/i.test(detail)
      if ((tooLarge || error?.details?.truncated) && paging.sizeIndex + 1 < PAGE_SIZES.length) {
        paging.sizeIndex++
        paging.number = 1
        continue
      }
      state.error = requestFailure(tooLarge ? oversized() : error, 'invocation', id, paging.deadline.aborted || error?.name === 'TimeoutError')
      paging.more = false
    }
  }
}

function selectCandidate(_input: Obj, _config: Obj, context: Context) {
  context.signal.throwIfAborted()
  const state = context.shared.pending
  const next = state.ids[state.results.length]
  if (state.error || state.attempted || state.selected || state.dispatching || !next) throw new Error('没有可进入的待研判候选。')
  state.selected = next
  return { incident_id: next }
}

async function runCandidate(soc: Soc, input: Obj, config: Obj, context: Context) {
  context.signal.throwIfAborted()
  const state = context.shared.pending
  const incident = state.selected
  if (state.dispatching || !incident || input.incident_id !== incident) throw new Error('候选与原生 Run 选择不符，不能派发。')
  state.dispatching = true
  const fixed = fixedDependency(config)
  let item: Finding
  if (!context.composition) {
    item = { incident_id: incident, status: 'execution_failed', error_code: 'FIXED_CHILD_UNAVAILABLE', reason: '固定主研判入口未装载。' }
  } else {
    try {
      const reply = await context.composition(fixed, { incident_id: incident })
      context.signal.throwIfAborted()
      item = childFinding(reply, incident, context.runId)
      if (item.run_id && state.results.some(previous => previous.run_id === item.run_id)) {
        item = { incident_id: incident, status: 'unknown', error_code: 'CHILD_RUN_ID_REUSED', reason: '不同候选返回相同案内研判标识，状态未确认。' }
      }
    } catch (error: any) {
      context.signal.throwIfAborted()
      if (error?.persistenceFailure) throw error
      item = { incident_id: incident, status: 'unknown', error_code: 'CHILD_EXECUTION_UNKNOWN', reason: '未取得固定主研判回执；不重试，不改领。' }
    }
  }
  state.results.push(item)
  if (item.status !== 'skipped_claim_rejected') state.attempted = 1
  state.selected = undefined
  state.dispatching = false
  if (state.attempted === 0) await readCandidates(soc, config, context)
  return { route: !state.error && state.attempted === 0 && state.results.length < state.ids.length ? 'next' : 'done' }
}

export function create(soc: Soc) {
  return {
    inputSchema, outputSchema, artifacts,
    connections(config: Obj) {
      fixedDependency(config)
      return [connection(config)]
    },
    prepare: prepare.bind(undefined, soc),
    components: { listPending: listPending.bind(undefined, soc), selectCandidate, runCandidate: runCandidate.bind(undefined, soc),
      finish(_input: Obj, _config: Obj, context: Context) { return summary(context) } },
  }
}
