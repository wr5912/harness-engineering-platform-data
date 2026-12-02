import { createHash } from 'node:crypto'

const CONNECTION = 'ai-soc-correlate'
const LIST = 'get_correlate_incident_judgements'
const REPORT = 'get_correlate_incident_judgement_report'
const ARTIFACT = 'report'
const FILENAME = 'threat-judgement-report.html'
const CONTENT_TYPE = 'text/html; charset=utf-8'
const MAX_HTML_BYTES = 1024 * 1024 // 与 SOC 正式回写的 UTF-8 报告上限一致。
const INCIDENT = /^INC-[0-9]{8}-[0-9]{6}$/u
// 上游路径契约只确认字符串；这里只限定安全的单路径段，不假定 UUID、数字或业务前缀。
const ID_PATTERN = String.raw`^(?!\.{1,2}$)[^\s\x00-\x1f\x7f/\\?#%]+$`
const JUDGEMENT = new RegExp(ID_PATTERN, 'u')
const INCIDENT_SCHEMA = { type: 'string', minLength: 19, maxLength: 19, pattern: INCIDENT.source }
const JUDGEMENT_SCHEMA = { type: 'string', minLength: 1, maxLength: 256, pattern: ID_PATTERN }
const ARTIFACT_FIELDS = ['artifact_id', 'filename', 'content_type', 'bytes', 'sha256'] as const
const REPORT_FIELDS = [...ARTIFACT_FIELDS, 'soc_report_bytes'] as const
const LIST_FIELDS = ['records', 'rows', 'list'] as const

export const inputSchema = { type: 'object', additionalProperties: false, required: ['incident_id', 'judgement_id'], properties: {
  incident_id: INCIDENT_SCHEMA,
  judgement_id: { ...JUDGEMENT_SCHEMA, description: '从该事件的可见研判记录取得的原始字符串 ID，不自行生成。' },
} }
const outputSchema = { type: 'object', additionalProperties: false, required: ['run_id', 'incident_id', 'judgement_id', 'status', 'complete', 'summary'], properties: {
  run_id: { type: 'string' }, incident_id: INCIDENT_SCHEMA, judgement_id: JUDGEMENT_SCHEMA,
  status: { enum: ['completed', 'not_found', 'blocked', 'failed'] }, complete: { type: 'boolean' },
  summary: { type: 'object', additionalProperties: false, properties: {
    artifact_id: { const: ARTIFACT }, filename: { const: FILENAME }, content_type: { const: CONTENT_TYPE },
    bytes: { type: 'integer', minimum: 1, maximum: MAX_HTML_BYTES }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    soc_report_bytes: { type: 'integer', minimum: 1, maximum: MAX_HTML_BYTES },
    connection: { const: CONNECTION }, stage: { enum: ['configuration', 'discovery', 'invocation', 'decode', 'verification'] },
    operation: { enum: [LIST, REPORT] }, code: { type: 'string' }, reason: { type: 'string' },
    dispatch_status: { type: 'integer', minimum: 100, maximum: 599 }, business_code: { type: 'string' },
  } },
}, if: { properties: { status: { const: 'completed' } } },
then: { properties: { complete: { const: true }, summary: { required: ARTIFACT_FIELDS } } },
else: { properties: { complete: { const: false }, summary: { required: ['connection', 'stage', 'operation', 'code', 'reason'], not: { anyOf: REPORT_FIELDS.map(key => ({ required: [key] })) } } } } }

type Dict = Record<string, unknown>
type Input = { incident_id: string; judgement_id: string }
type Stage = 'configuration' | 'discovery' | 'invocation' | 'decode' | 'verification'
type Failure = 'not_found' | 'blocked' | 'failed'
type Result = Input & { run_id: string; status: 'completed' | Failure; complete: boolean; summary: Dict }
type Shared = { scope: { requested: Input }; connection_fingerprints: Record<string, string> }
type Context = { runId: string; nodeId: string; shared: Shared; signal: AbortSignal; call<T>(fn: () => Promise<T>): Promise<T> }
type Operation = typeof LIST | typeof REPORT
type Soc = ((connection: string, operation: Operation, args: Dict, signal: AbortSignal, expected: string) => Promise<unknown>) & {
  fingerprint?: (connection: string) => string
  describe?: (connection: string, operation: Operation, signal: AbortSignal) => Promise<unknown>
}
type Evidence = { runId: string; input: Input; phase: 'verifying' | 'matched' | 'reading' | 'done'; terminal?: 'blocked' | 'read'; result?: Result; html?: string; recordedBytes?: number }
// 各原生回调与制品钩子共享 Runtime 对象；正文不进入 LFX 端口、Run 快照或进度。
const evidence = new WeakMap<Shared, Evidence>()
const object = (value: unknown): value is Dict => value !== null && typeof value === 'object' && !Array.isArray(value)
const same = (a: Input, b: Input) => a.incident_id === b.incident_id && a.judgement_id === b.judgement_id
const validId = (value: unknown): value is string => typeof value === 'string' && value.length <= 2 * JUDGEMENT_SCHEMA.maxLength
  && [...value].length <= JUDGEMENT_SCHEMA.maxLength && value.isWellFormed() && JUDGEMENT.test(value)
const boundedStatus = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599

function inputOf(value: unknown): Input {
  if (!object(value) || Object.keys(value).length !== 2 || typeof value.incident_id !== 'string'
    || value.incident_id.length !== 19 || !INCIDENT.test(value.incident_id) || !validId(value.judgement_id)) {
    throw new Error('需要 INC-YYYYMMDD-NNNNNN 事件号及该事件记录中的原始字符串研判号')
  }
  return { incident_id: value.incident_id, judgement_id: value.judgement_id }
}

function connection(config: Dict): string {
  if (config.readonly !== true || !object(config.connections) || Object.keys(config.connections).length !== 1
    || config.connections.correlate !== CONNECTION) throw new Error('仅支持已登记的 ai-soc-correlate 只读连接')
  return CONNECTION
}

class Refusal extends Error {
  readonly stage: Stage
  readonly code: string
  readonly outcome: Failure
  readonly dispatchStatus?: number
  readonly businessCode?: string
  constructor(stage: Stage, code: string, reason: string, outcome: Failure = 'failed', dispatchStatus?: number, businessCode?: string) {
    super(reason)
    this.stage = stage
    this.code = code
    this.outcome = outcome
    this.dispatchStatus = dispatchStatus
    this.businessCode = businessCode
  }
}

function dependencyFailure(error: unknown, stage: Stage, signal: AbortSignal): Refusal {
  if (signal.aborted || object(error) && error.name === 'TimeoutError') return new Refusal(stage, 'timeout', '请求超时；未重试')
  if (error instanceof Refusal) return error
  const upstream = object(error) ? error : {}
  const actual = upstream.stage === 'discovery' || upstream.stage === 'configuration' || upstream.stage === 'decode' ? upstream.stage : stage
  const status = boundedStatus(upstream.status) ? upstream.status : undefined
  // 不转录未经白名单投影的错误消息或回执（可能含正文、其他对象和连接信息）。
  const reason = actual === 'discovery' ? '未能发现可用的只读接口'
    : status === 401 || status === 403 ? '接口调度拒绝访问'
    : actual === 'decode' ? '接口响应未通过解析' : '已登记连接未返回可用回执'
  return new Refusal(actual, 'dependency_failure', reason, 'failed', status)
}

function receiptText(reply: unknown, type: string, allowToolText = false): string {
  if (!object(reply)) throw new Refusal('decode', 'unexpected_receipt', '未取得可核对的文本资源回执')
  if (reply.isError === true || reply.ok === false) throw new Refusal('invocation', 'upstream_error', '上游调度返回错误回执')
  if (reply._truncated === true) throw new Refusal('decode', 'receipt_truncated', '上游回执被截断，不能核对原件')
  const resource = Object.hasOwn(reply, 'contents')
  const items = resource ? reply.contents : allowToolText ? reply.content : undefined
  if (!Array.isArray(items) || items.length !== 1 || !object(items[0]) || typeof items[0].text !== 'string'
    || (resource ? typeof items[0].uri !== 'string' || !items[0].uri || typeof items[0].mimeType !== 'string'
      || items[0].mimeType.trim().toLowerCase() !== type : items[0].type !== 'text')) {
    throw new Refusal('decode', 'unexpected_receipt', `回执没有唯一的 ${type} 文本内容`)
  }
  return items[0].text
}

function businessData(body: unknown): unknown {
  if (!object(body)) return body
  if (!Object.hasOwn(body, 'code')) {
    if (Object.hasOwn(body, 'data')) throw new Refusal('decode', 'unexpected_list', '业务数据包装没有明确的成功码')
    return body
  }
  if ([0, 200, '0', '200'].some(code => code === body.code)) {
    if (Object.hasOwn(body, 'data') && LIST_FIELDS.some(key => Object.hasOwn(body, key))) {
      throw new Refusal('decode', 'unexpected_list', '业务包装同时包含两个列表位置，无法唯一核对')
    }
    return Object.hasOwn(body, 'data') ? body.data : body
  }
  const code = typeof body.code === 'string' || typeof body.code === 'number' ? String(body.code) : ''
  throw new Refusal('decode', 'soc_rejected', 'SOC 业务回执未成功', 'failed', undefined, /^-?[0-9]{1,6}$/u.test(code) ? code : undefined)
}

function recordRows(data: unknown): unknown[] {
  if (Array.isArray(data)) return data
  // 仅兼容既有 SOC 列表投影中的明示字段；新形状不猜，尤其不把未知结构当空列表。
  if (object(data)) {
    const names = LIST_FIELDS.filter(key => Object.hasOwn(data, key))
    const found = names.length === 1 ? data[names[0]] : undefined
    if (Array.isArray(found)) return found
  }
  throw new Refusal('decode', 'unexpected_list', '事件研判列表缺少唯一可核对的数组')
}

function assertIncident(row: Dict, incident: string) {
  if (Object.hasOwn(row, 'incidentId') && row.incidentId !== incident) {
    throw new Refusal('verification', 'incident_mismatch', '记录回执事件号与请求不一致', 'blocked')
  }
}

function verifyListScope(scope: unknown, incident: string, size: number) {
  if (!object(scope)) return
  if (scope.ok === false || scope.success === false || scope.isError === true) throw new Refusal('decode', 'soc_rejected', 'SOC 业务回执未成功')
  assertIncident(scope, incident)
  const hasMore = ['_truncated', 'truncated', 'hasNext', 'hasMore'].some(key => Object.hasOwn(scope, key) && scope[key] !== false)
  const nextCursor = Object.hasOwn(scope, 'nextCursor') && scope.nextCursor !== null && scope.nextCursor !== ''
  const totalMismatch = Object.hasOwn(scope, 'total') && scope.total !== size
  if (hasMore || nextCursor || totalMismatch) {
    throw new Refusal('verification', 'list_incomplete', '列表有续页、截断或数量矛盾；当前接口未声明分页参数', 'blocked')
  }
}

function verifyRecords(reply: unknown, input: Input) {
  const text = receiptText(reply, 'application/json', true)
  let body: unknown
  try { body = JSON.parse(text) } catch { throw new Refusal('decode', 'invalid_json', '事件研判列表不是有效 JSON') }
  const data = businessData(body)
  const rows = recordRows(data)
  for (const scope of new Set([body, data])) verifyListScope(scope, input.incident_id, rows.length)
  const ids = new Set<string>()
  let matched: Dict | undefined
  for (const row of rows) {
    if (!object(row) || !validId(row.judgementId)) throw new Refusal('decode', 'invalid_record_id', '列表记录缺少原始字符串研判号')
    assertIncident(row, input.incident_id)
    if (ids.has(row.judgementId)) throw new Refusal('verification', 'ambiguous_record', '列表中研判号重复，不能唯一核对', 'blocked')
    ids.add(row.judgementId)
    if (row.judgementId === input.judgement_id) matched = row
  }
  if (!matched) throw new Refusal('verification', 'not_visible_in_list', '该事件本次返回的可见列表未匹配此研判号', 'not_found')
  const size = matched.reportBytes
  // 早期记录可不带长度；不据此猜报告是否存在。明确给出长度时只认安全整数，不从其他记录补值。
  if (size === undefined || size === null) return undefined
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new Refusal('verification', 'invalid_report_size', '同一研判记录的报告字节数无效', 'blocked')
  }
  if (size === 0) throw new Refusal('verification', 'no_saved_report', '该研判记录的报告字节数为零；未读取正文', 'not_found')
  if (size > MAX_HTML_BYTES) throw new Refusal('verification', 'report_too_large', '记录中的报告超过允许的字节上限；未读取正文', 'blocked')
  return size
}

function htmlBody(reply: unknown): string {
  const text = receiptText(reply, 'text/html')
  if (Buffer.byteLength(text, 'utf8') > MAX_HTML_BYTES) throw new Refusal('decode', 'report_too_large', `报告超过 ${MAX_HTML_BYTES} 个 UTF-8 字节；不截断保存`)
  // 只核对常见 HTML 文档起始标记；不解析、渲染或重写正文。
  if (!text.isWellFormed() || !/^\s*(?:<!doctype\s+html|<html)(?=[\s>])/iu.test(text)) {
    throw new Refusal('decode', 'unexpected_html', '回执正文不是可归档的 HTML 文档')
  }
  return text
}

function artifactMetadata(html: string, recordedBytes: number | undefined) {
  const bytes = Buffer.byteLength(html, 'utf8')
  if (recordedBytes !== undefined && recordedBytes !== bytes) {
    throw new Refusal('verification', 'report_size_mismatch', '取回的 HTML 字节数与同一研判记录不一致；未归档', 'blocked')
  }
  return { artifact_id: ARTIFACT, filename: FILENAME, content_type: CONTENT_TYPE,
    bytes, sha256: createHash('sha256').update(html, 'utf8').digest('hex'),
    ...(recordedBytes === undefined ? {} : { soc_report_bytes: recordedBytes }) }
}

export function create(soc: Soc) {
  function fingerprint(): string {
    const value = soc.fingerprint?.(CONNECTION)
    if (typeof value !== 'string' || !value) throw new Error('没有可核对的已登记连接指纹')
    return value
  }

  async function read(config: Dict, context: Context, operation: Operation, key: 'incidentId' | 'judgementId', value: string) {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(30_000)])
    let stage: Stage = 'configuration'
    try {
      connection(config)
      const expected = context.shared.connection_fingerprints[CONNECTION]
      const assertSource = () => {
        if (!expected || fingerprint() !== expected) throw new Refusal('configuration', 'connection_changed', '已登记连接目标变化；未切换', 'blocked')
      }
      assertSource()
      stage = 'discovery'
      if (!soc.describe) throw new Refusal(stage, 'readonly_unverified', '适配器不能核对操作的当前 GET 合同', 'blocked')
      const description = await context.call(() => { signal.throwIfAborted(); return soc.describe!(CONNECTION, operation, signal) })
      const schema = object(description) ? description.inputSchema : undefined
      if (!object(description) || description.readonly !== true || description.connection !== CONNECTION || description.operation !== operation
        || description.fingerprint !== expected || !object(schema) || schema.type !== 'object' || schema.additionalProperties !== false
        || !object(schema.properties) || Object.keys(schema.properties).length !== 1 || !object(schema.properties[key]) || schema.properties[key].type !== 'string'
        || !Array.isArray(schema.required) || schema.required.length !== 1 || schema.required[0] !== key) {
        throw new Refusal(stage, 'readonly_unverified', '当前目录的 GET、字符串参数或连接指纹与合同不一致', 'blocked')
      }
      stage = 'invocation'
      const reply = await context.call(() => {
        signal.throwIfAborted()
        assertSource()
        return soc(CONNECTION, operation, { [key]: value }, signal, expected)
      })
      signal.throwIfAborted()
      assertSource()
      return reply
    } catch (error) {
      if (context.signal.aborted) throw new Error('报告读取运行已取消')
      throw dependencyFailure(error, stage, signal)
    }
  }

  function fail(state: Evidence, context: Context, operation: Operation, error: unknown) {
    if (context.signal.aborted) throw new Error('报告读取运行已取消')
    if (!(error instanceof Refusal)) throw new Error('报告编排内部状态异常')
    state.result = { ...state.input, run_id: context.runId, status: error.outcome, complete: false,
      summary: { connection: CONNECTION, stage: error.stage, operation, code: error.code, reason: error.message,
        ...(error.dispatchStatus === undefined ? {} : { dispatch_status: error.dispatchStatus }),
        ...(error.businessCode === undefined ? {} : { business_code: error.businessCode }) } }
    state.phase = 'done'
  }

  return {
    responseMode: 'complete' as const, inputSchema, outputSchema,
    connections: (config: Dict) => [connection(config)],
    prepare(value: unknown, config: Dict, signal: AbortSignal): Shared {
      signal.throwIfAborted()
      const requested = inputOf(value)
      return { scope: { requested }, connection_fingerprints: { [connection(config)]: fingerprint() } }
    },
    components: {
      async verify(value: unknown, config: Dict, context: Context) {
        const input = inputOf(value)
        if (!same(input, context.shared.scope.requested) || evidence.has(context.shared)) throw new Error('流程输入与本次冻结范围不一致或已核对过')
        const state: Evidence = { runId: context.runId, input, phase: 'verifying' }
        evidence.set(context.shared, state)
        try {
          state.recordedBytes = verifyRecords(await read(config, context, LIST, 'incidentId', input.incident_id), input)
          state.phase = 'matched'
          return { branch: 'matched' }
        } catch (error) {
          fail(state, context, LIST, error)
          state.terminal = 'blocked'
          return { branch: 'blocked' }
        }
      },
      async readReport(value: Dict, config: Dict, context: Context) {
        const state = evidence.get(context.shared)
        if (value.branch !== 'matched' || !state || state.runId !== context.runId || state.phase !== 'matched'
          || !same(state.input, context.shared.scope.requested)) throw new Error('同次运行没有已核对的事件研判记录；未读报告')
        const input = state.input
        state.phase = 'reading'
        try {
          const html = htmlBody(await read(config, context, REPORT, 'judgementId', input.judgement_id))
          state.result = { ...input, run_id: context.runId, status: 'completed', complete: true,
            summary: artifactMetadata(html, state.recordedBytes) }
          state.html = html
          state.phase = 'done'
        } catch (error) { fail(state, context, REPORT, error) }
        state.terminal = 'read'
        return { terminal: 'read' }
      },
      result(value: Dict, _config: Dict, context: Context) {
        const state = evidence.get(context.shared)
        const terminal = context.nodeId.endsWith('/report-result') && value.terminal === 'read' ? 'read'
          : context.nodeId.endsWith('/blocked-result') && value.branch === 'blocked' ? 'blocked' : undefined
        if (!state?.result || state.runId !== context.runId || state.phase !== 'done' || !terminal || state.terminal !== terminal) throw new Error('缺少同次报告查询终态')
        return state.result
      },
    },
    artifacts(result: Result, context?: Pick<Context, 'runId' | 'shared'>) {
      if (result.status !== 'completed') return []
      const state = context && evidence.get(context.shared), html = state?.html
      if (!context || result.run_id !== context.runId || state?.runId !== context.runId || state.phase !== 'done' || !html
        || result.complete !== true || !same(result, context.shared.scope.requested)) throw new Error('产物缺少同次运行的已核对报告正文')
      const meta = artifactMetadata(html, state.recordedBytes)
      if (!REPORT_FIELDS.every(key => result.summary[key] === meta[key])) throw new Error('报告产物的身份、长度或摘要不一致')
      evidence.delete(context.shared)
      return [{ id: ARTIFACT, filename: FILENAME, contentType: CONTENT_TYPE, body: html }]
    },
  }
}
