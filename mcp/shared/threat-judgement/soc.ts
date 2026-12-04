type ObjectValue = Record<string, any>
type WireFields = Readonly<Record<string, 'string' | 'object'>>
export type Operation = { alias: string; name: string; method: string; path?: string; fields?: WireFields }
type Binding = [alias: string, method: string, name: string, path?: string, fields?: WireFields]
const terminalFields = { judgementId: 'string', body: 'object' } as const

const bindings: Binding[] = [
  ['correlate', 'POST', 'create_incident_judgement_claim', '/correlate/incident/{incidentId}/judgement/claim', { incidentId: 'string' }],
  ['correlate', 'PUT', 'update_incident_judgement_result', '/correlate/incident/judgement/{judgementId}/result', terminalFields],
  ['correlate', 'POST', 'create_correlate_incident_judgement_fail', '/correlate/incident/judgement/{judgementId}/fail', terminalFields],
  ['correlate', 'GET', 'get_correlate_incident', '/correlate/incident'],
  ['correlate', 'GET', 'get_correlate_incident_by_incident_id', '/correlate/incident/{incidentId}'],
  ['correlate', 'GET', 'get_correlate_reasoning_rules_by_rule_id', '/correlate/reasoning/rules/{ruleId}'],
  ['correlate', 'GET', 'get_correlate_threat_intel'],
  ['correlate', 'GET', 'get_correlate_intel_check'],
  ['detect', 'GET', 'get_detect_alert_by_alert_id', '/detect/alert/{alertId}'],
  ['detect', 'GET', 'list_detect_whitelist', '/detect/whitelist/list'],
  ['event', 'POST', 'search_event', '/event/search', { body: 'object' }], // 只查已存行为记录。
  ['master', 'GET', 'get_soc_asset_by_asset_id', '/soc/asset/{assetId}'],
  ['master', 'GET', 'get_soc_asset_importance', '/soc/asset/{assetId}/importance'],
  ['master', 'GET', 'get_soc_asset_biz_systems', '/soc/asset/{assetId}/biz-systems'],
  ['ingest', 'GET', 'get_ingest_devices_by_asset_by_asset_id', '/admin/ingest/devices/by-asset/{assetId}'],
  ['graph', 'GET', 'get_graph_enrich_topology_by_asset_id', '/graph/enrich/topology/{assetId}'],
  ['graph', 'GET', 'get_graph_identity_asset_accounts', '/graph/identity/asset/{assetId}/accounts'],
  ['graph', 'GET', 'get_graph_lm_login_sequence'],
  ['graph', 'GET', 'get_graph_flow_host_pair_ports'],
]
export const operations: Operation[] = bindings.map(([alias, method, name, path, fields]) => ({ alias, method, name, path, fields }))
export const claimOperation = bindings[0][2]
export const pendingOperation = 'get_correlate_incident'
export const pendingPage = { judgeStatus: 'NONE', pageNum: 1, pageSize: 10 } as const
export const aliases = [...new Set(operations.map(item => item.alias))]
export function verifyOperation(entry: ObjectValue, operation: Operation) {
  if (entry?.name !== operation.name || entry.httpOperation?.method !== operation.method
    || (operation.path !== undefined && entry.httpOperation.path !== operation.path)) return false
  const schema = entry.inputSchema
  if (schema?.type !== 'object') return false
  if (!operation.fields) return true
  const fields = Object.entries(operation.fields)
  return !entry.uri && !entry.uriTemplate && object(schema.properties) && Object.keys(schema.properties).length === fields.length
    && Array.isArray(schema.required) && schema.required.length === fields.length
    && fields.every(([key, type]) => schema.properties[key]?.type === type && schema.required.includes(key))
}
const table = new Map(operations.map(item => [`ai_soc_${item.alias}__${item.name}`, item]))
const meta = 'io.deepseek.dsh/openapi-response'
const refusal = [400, 401, 403, 404, 409, 422]
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value)

function jsonText(text: unknown) {
  if (typeof text !== 'string') throw new Error('未取得清晰上游回执')
  return JSON.parse(text)
}
function payload(reply: ObjectValue) {
  if (reply.structuredContent !== undefined) return reply.structuredContent
  if (Array.isArray(reply.contents)) return jsonText(reply.contents.length === 1 ? reply.contents[0]?.text : undefined)
  if (Array.isArray(reply.content)) return jsonText(reply.content.find((x: any) => x.type === 'text')?.text)
  return reply
}
function code(value: unknown) {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^[1-5]\d\d$/.test(String(value))) return undefined
  return Number(value)
}
const unknown = { status: 'error', status_code: null, error_type: 'SocReceiptUnknown' }
const truncated = (write: boolean) => write ? unknown : { ...unknown, error_type: 'SocReadTruncated' }
export function socErrorType(status: number, write: boolean) {
  if (refusal.includes(status)) return 'SocRejected'
  if (status === 408 || status === 504) return write ? 'SocWriteTimeout' : 'SocReadTimeout'
  if ([429, 500, 502, 503].includes(status)) return write ? 'SocWriteUnavailable' : 'SocReadUnavailable'
}
function failure(status: number, body: any, write: boolean) {
  const msg = body?.msg ?? body?.message
  if (status === 503 && msg === 'API Key 认证服务暂不可用') {
    return { status: 'error', status_code: status, error_type: 'SocAuthServiceUnavailable' }
  }
  const error_type = socErrorType(status, write)
  if (error_type === undefined) return unknown
  if (error_type !== 'SocRejected') return { status: 'error', status_code: status, error_type }
  // 只允许原锁定提示所需的业务信息跨出适配器，不透传异常、配置或凭据。
  const time = typeof msg === 'string' ? /最早可领取时间\s*[=:：]\s*([0-9-]{10}T[0-9:]{5})/.exec(msg)?.[1] : undefined
  const locked = typeof msg === 'string' && /COVERED|不可领取/i.test(msg)
  return { status: 'error', status_code: status, result: { code: status, ...(locked ? { msg: `不可领取${time ? `；最早可领取时间：${time}` : ''}` } : {}) } }
}
function businessReceipt(body: any, transport: number | undefined, isError: boolean, write: boolean) {
  if (body?._truncated === true || body?.data?._truncated === true) return truncated(write)
  const business = code(body?.code)
  if (transport !== undefined && (transport < 200 || transport >= 300)) {
    // 只在原生上游返回明确的业务 409 时允许改领，HTTP 409 或自相矛盾的成功不算。
    if ((transport === 409 && business !== 409) || business === 200) return unknown
    return failure(transport, body, write)
  }
  if (isError) return unknown
  if (business !== undefined && business !== 200) return failure(business, body, write)
  const success = { status: 'success', status_code: 200, result: body }
  if (!write) return business === 200 || !object(body) || !('code' in body) ? success : unknown
  const confirmed = business === 200 && body.ok !== false && body.success !== false && !body.error
  return confirmed ? success : unknown
}
export function envelope(reply: unknown, write: boolean) {
  if (!object(reply)) return unknown
  if (reply._truncated === true) return truncated(write)
  try {
    const rawStatus = reply._meta?.[meta]?.status
    const transport = code(rawStatus)
    if ((reply.isError || rawStatus !== undefined) && transport === undefined) return unknown
    return businessReceipt(payload(reply), transport, Boolean(reply.isError), write)
  } catch { return unknown }
}

export function fixedOperation(value: ObjectValue, incident: string, judgement?: string) {
  const selected = table.get(value.tool)
  if (!selected || value.resource !== `ai_soc_${selected.alias}` || !object(value.args)) throw new Error('操作不属于本研判流程')
  const args = value.args
  if (selected.name === pendingOperation && (Object.keys(args).length !== Object.keys(pendingPage).length
    || !Object.entries(pendingPage).every(([key, expected]) => args[key] === expected))) throw new Error('待研判列表参数与固定合同不一致')
  if (selected.fields && (Object.keys(args).length !== Object.keys(selected.fields).length
    || !Object.entries(selected.fields).every(([key, type]) => Object.hasOwn(args, key)
      && (type === 'object' ? object(args[key]) : typeof args[key] === type)))) throw new Error('研判请求的路径参数或正文与固定合同不一致')
  if (Object.hasOwn(args, 'incidentId') && args.incidentId !== incident) throw new Error('事件身份与本次运行不一致')
  if (Object.hasOwn(args, 'judgementId') && (!judgement || args.judgementId !== judgement)) throw new Error('研判身份与本次运行不一致')
  if (selected.method !== 'GET' && selected.alias !== 'event') {
    if (selected.name === 'create_incident_judgement_claim' ? args.incidentId !== incident : !judgement || args.judgementId !== judgement) {
      throw new Error('缺少固定写入身份')
    }
  }
  return { ...selected, args, write: selected.method !== 'GET' && selected.alias !== 'event' }
}
