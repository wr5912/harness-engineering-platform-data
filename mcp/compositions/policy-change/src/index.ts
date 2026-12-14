import { createHash } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { api, prepare, type Soc } from '@harness-platform/mcp/action-api'
import { data, rows, unpack } from '@hep-extension/soc-receipt'
import { opnsenseAclReadback } from './approval-evidence.ts'
import { confirmPolicyApproval, policyApprovalReceipt } from './confirmed-approval.ts'

const approvalRecovery = '保留原 SOC 任务及 Run，只查原状态，不重放审批或下发'
// 旧的未发布候选选项也必须保持写入前检查，不能因配置过时而降级走旧送审路径。
const autoDispatch = (config: any) => config.options?.autoApproveAndDispatch === true || config.options?.confirmedDispatch === true
const workflowAccount = (config: any) => typeof config.options?.workflowServiceAccount === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(config.options.workflowServiceAccount) ? config.options.workflowServiceAccount as string : undefined
const previewChanged = (value: any, message: string) => ({ ...value, proceed: false, stage: 'preview-confirmation-required', message })
const approvalUnavailable = (value: any) => ({ ...value, proceed: false, stage: 'approval-connection-unavailable', message: '未配置本编排的 SOC 审批连接或服务身份，未建单或送审' })

const text = (value: any): string => typeof value === 'string' ? value.trim() : ''
function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
const digest = (value: any) => createHash('sha256').update(canonical(value)).digest('hex')
const hard = (report: any) => report?.blocked === true || report?.success === false || report?.analysisComplete === false || ['CONFLICT', 'INCOMPLETE'].includes(report?.status) || report?.changeIntroducesHard === true || report?.conflicts?.some((row: any) => row.blocksSubmission === true) === true
const needsReview = (report: any) => report?.reviewRequired === true || report?.riskAcceptanceRequired === true || report?.overallHasConflict === true || report?.status === 'REVIEW_REQUIRED'
function riskFacts(report: any) {
  const facts = (name: string) => Array.isArray(report?.[name]) ? [...new Set(report[name].map(canonical))].sort() : null
  return canonical({ deviceId: report?.deviceId, status: report?.status, baseline: report?.baseline, conflicts: facts('conflicts'), optimizations: facts('optimizations'), positionHints: facts('positionHints'), mergeSuggestions: facts('mergeSuggestions'), unanalyzed: facts('unanalyzed'), policyBehaviors: facts('policyBehaviors') })
}
const accepts = (ack: any, fingerprint: string | null) => Boolean(fingerprint && ack?.fingerprint === fingerprint && text(ack?.reason))
const waiting = (value: any, fingerprint: string | null, reason: string) => ({ ...value, proceed: false, stage: 'risk-confirmation-required', riskReview: { required: true, acknowledged: false, fingerprint, reason } })
const draftFingerprint = (taskId: string, report: any, changes: any) => text(report.reviewFingerprint) ? `draft:${digest([taskId, report.reviewFingerprint, changes, (report.perDevice ?? []).map(riskFacts).sort()])}` : null
const precheckHard = (report: any) => hard(report) || report?.perDevice?.some(hard) === true
const precheckReview = (report: any) => needsReview(report) || report?.perDevice?.some(needsReview) === true

const aclValues = {
  deviceId: { type: 'string', minLength: 1 },
  sourceIp: { type: 'string', description: '单个 IPv4 地址，不含 CIDR' },
  destinationIp: { type: 'string', description: '单个 IPv4 地址，不含 CIDR' },
  protocol: { type: 'string', enum: ['tcp', 'udp'] },
  destinationPort: { type: 'integer', minimum: 1, maximum: 65535 },
  enabled: { type: 'string', enum: ['1', '0'] },
  action: { type: 'string', enum: ['permit', 'deny', 'reject'] },
  bindingScope: { type: 'string', enum: ['global'] },
} as const
const { sourceIp, destinationIp, ...aclCommonValues } = aclValues
const aclIpValues = { sourceIp, destinationIp }
const aclIpKeys = Object.keys(aclIpValues)
const ipv4Octet = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]?|0)'
const cidrPrefix = '(?:[0-9]|[12][0-9]|3[0-2])'
const cidrPrefixPattern = new RegExp(`^${cidrPrefix}$`)
const aclAddressListSchema = {
  type: 'array', minItems: 1,
  items: { type: 'string', pattern: `^(?:${ipv4Octet}\\.){3}${ipv4Octet}(?:/${cidrPrefix})?$`, description: 'IPv4 地址或 IPv4 CIDR（前缀 /0–32），原样保留地址和掩码' },
} as const
const aclAddressListValues = { sourceAddresses: aclAddressListSchema, destinationAddresses: aclAddressListSchema } as const
const aclAddressListKeys = Object.keys(aclAddressListValues)
const requiredAclCommonValues = Object.keys(aclCommonValues)
const aclAddSchema = {
  type: 'object', additionalProperties: false,
  description: '单条 IPv4 ACL 新增：单源、单目的、TCP/UDP 单目的端口、任意源端口、全局、FIRST；仅在这些条件都符合本次意图时使用。',
  required: [...Object.keys(aclValues), 'direction', 'positionMode'],
  properties: {
    ...aclValues,
    direction: { type: 'string', enum: ['inbound', 'outbound'] },
    positionMode: { type: 'string', enum: ['FIRST'] },
  },
} as const
const aclChangesCommonProperties = {
  ...aclCommonValues,
  ruleName: { type: 'string', minLength: 1, description: 'ACL 规则名，不是外层任务标题 name；按实时合同提供' },
  direction: { type: 'string', minLength: 1, description: '仅传业务已明确且实时合同支持的方向，不猜默认值' },
  positionMode: { type: 'string', enum: ['FIRST', 'LAST'], description: '按业务意图与设备合同提供，不猜默认值' },
  policyConfigKey: { type: 'string', minLength: 1, description: '配置不唯一时，明确传所选参数化配置的键' },
} as const
const aclChangesSchema = {
  type: 'object', additionalProperties: false,
  description: '在单台已核实设备新增一条全局 IPv4 ACL；源和目的各用非空地址数组，支持 IPv4 和 IPv4 CIDR。兼容旧单地址字段，必须完整配对且不混传。TCP/UDP 单目的端口、任意源端口、不取反；不传 payload 或 match。',
  required: requiredAclCommonValues,
  properties: { ...aclChangesCommonProperties, ...aclAddressListValues, ...aclIpValues },
  oneOf: [
    { type: 'object', additionalProperties: false, required: aclAddressListKeys, properties: { ...aclChangesCommonProperties, ...aclAddressListValues } },
    { type: 'object', additionalProperties: false, required: aclIpKeys, properties: { ...aclChangesCommonProperties, ...aclIpValues } },
  ],
} as const
const changesArraySchema = {
  type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', required: ['deviceId', 'configKind', 'operation', 'payload'], properties: {
    deviceId: { type: 'string' }, configKind: { type: 'string', enum: ['ACL', 'ROUTE'] }, operation: { type: 'string', enum: ['ADD', 'MODIFY', 'DELETE'] },
    policyConfigKey: { type: 'string' }, targetExternalId: { type: 'string' }, payload: { type: 'object' },
  }, additionalProperties: false },
} as const
const object = (value: any) => value !== null && typeof value === 'object' && !Array.isArray(value)

function validateChangesArray(changes: any[]) {
  const { minItems, maxItems, items } = changesArraySchema
  if (changes.length < minItems || changes.length > maxItems) throw new Error('changes 数组须包含 1 到 50 条完整变更')
  for (const change of changes) {
    if (!object(change) || items.required.some(key => !Object.hasOwn(change, key) || change[key] === undefined)
        || Object.keys(change).some(key => !Object.hasOwn(items.properties, key))) {
      throw new Error('changes 数组须使用完整变更，不能混入 ACL 业务对象')
    }
    for (const [key, rule] of Object.entries(items.properties)) {
      const value = change[key]
      if (value === undefined) continue
      if ((rule.type === 'object' ? !object(value) : typeof value !== rule.type)
          || ('enum' in rule && !(rule.enum as readonly string[]).includes(value))) throw new Error(`changes 数组字段不符合合同：${key}`)
    }
  }
}

type AclAddress = { kind: 'ip' | 'cidr'; value: string }
type AclAddresses = { source_addresses: AclAddress[]; destination_addresses: AclAddress[] }

function addressListMatch(values: unknown, field: string): AclAddress[] {
  if (!Array.isArray(values) || !values.length) throw new Error(`${field} 必须是非空地址数组`)
  const matches: AclAddress[] = []
  for (const [index, value] of values.entries()) {
    const slash = typeof value === 'string' ? value.indexOf('/') : -1
    if (typeof value !== 'string' || !isIPv4(slash < 0 ? value : value.slice(0, slash))
        || slash >= 0 && !cidrPrefixPattern.test(value.slice(slash + 1))) {
      throw new Error(`${field}[${index}] 须为 IPv4 地址或 IPv4 CIDR（前缀 /0–32）`)
    }
    // 保留原始地址、掩码和顺序；设备对该地址项的约束由实时合同和原 SOC 预检确认。
    matches.push({ kind: slash < 0 ? 'ip' : 'cidr', value })
  }
  return matches
}

function aclAddresses(acl: any, name: 'aclAdd' | 'changes'): AclAddresses {
  if (name === 'changes' && aclAddressListKeys.some(key => Object.hasOwn(acl, key))) {
    if (!aclAddressListKeys.every(key => Object.hasOwn(acl, key)) || aclIpKeys.some(key => Object.hasOwn(acl, key))) {
      throw new Error('changes 必须完整配对 sourceAddresses 和 destinationAddresses，不能混传旧地址字段')
    }
    if (!text(acl.deviceId)) throw new Error('changes.deviceId 必须是非空字符串')
    return {
      source_addresses: addressListMatch(acl.sourceAddresses, 'changes.sourceAddresses'),
      destination_addresses: addressListMatch(acl.destinationAddresses, 'changes.destinationAddresses'),
    }
  }
  if (!text(acl.deviceId) || !aclIpKeys.every(key => Object.hasOwn(acl, key)) || !isIPv4(acl.sourceIp) || !isIPv4(acl.destinationIp)) {
    throw new Error(`${name} 需要已选设备及两个有效的单个 IPv4 地址`)
  }
  return { source_addresses: [{ kind: 'ip', value: acl.sourceIp }], destination_addresses: [{ kind: 'ip', value: acl.destinationIp }] }
}

function validateAclInput(acl: any, legacy: boolean): AclAddresses {
  const name = legacy ? 'aclAdd' : 'changes'
  const schema = legacy ? aclAddSchema : aclChangesSchema
  if (!object(acl)) throw new Error(`${name} 必须是单条 ACL 业务对象`)
  for (const key of schema.required) if (!Object.hasOwn(acl, key)) throw new Error(`缺少业务参数：${name}.${key}`)
  for (const key of Object.keys(acl)) if (!Object.hasOwn(schema.properties, key)) throw new Error(`${name} 不支持字段：${key}`)
  const addresses = aclAddresses(acl, name)
  if (!Number.isInteger(acl.destinationPort) || acl.destinationPort < 1 || acl.destinationPort > 65535) throw new Error(`${name}.destinationPort 必须是 1 到 65535 的整数`)
  for (const [key, rule] of Object.entries(schema.properties)) {
    if (acl[key] === undefined && !schema.required.includes(key)) continue
    if (rule.type === 'string' && !text(acl[key])) throw new Error(`${name}.${key} 必须是非空字符串`)
    if ('enum' in rule && !(rule.enum as readonly string[]).includes(acl[key])) throw new Error(`${name}.${key} 不在支持范围`)
  }
  return addresses
}

function aclPayload(acl: any, addresses: AclAddresses) {
  return {
    enabled: acl.enabled, action: acl.action, binding_scope: acl.bindingScope,
    ...(acl.direction !== undefined ? { direction: acl.direction } : {}),
    address_family: 'ipv4',
    ...(acl.positionMode !== undefined ? { position_mode: acl.positionMode } : {}),
    ...(acl.ruleName !== undefined ? { rule_name: acl.ruleName } : {}),
    match: {
      ...addresses,
      source_negated: false, destination_negated: false,
      services: [{ kind: 'inline', protocol: acl.protocol, source_ports: [{ kind: 'any' }], destination_ports: [{ kind: 'port', value: acl.destinationPort }] }],
    },
  }
}

function aclContractRows(response: any, label: string) {
  const list = rows(response)
  const body = data(response)
  if (response.success === false || body?.success === false
      || [response.total, body?.total].some(total => total != null && total !== list.length)) {
    throw new Error(`无法核实完整的${label}`)
  }
  return list
}

const aclFieldInputs: Record<string, string> = {
  enabled: 'enabled', action: 'action', binding_scope: 'bindingScope', direction: 'direction',
  position_mode: 'positionMode', rule_name: 'ruleName',
}

type FieldIssue = { kind: 'required' | 'enum' | 'format'; field: string }
type FieldScope = { deviceId: string; configKind: string; operation: string; policyConfigKey: string; itemIndex: number }
type FieldEvidence = FieldScope & { inputPath?: (string | number)[]; allowedValues?: unknown[]; pattern?: string }
class PolicyFieldError extends Error {
  constructor(message: string, readonly issue: FieldIssue, public evidence?: FieldEvidence) { super(message) }
}

const safeIssueText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
const safeIssueValue = (value: unknown) => safeIssueText(value, 128) || typeof value === 'boolean' || Number.isSafeInteger(value)

function parameterIssue(error: PolicyFieldError) {
  if (!error.evidence || !safeIssueText(error.issue.field, 128)) return undefined
  const { allowedValues, pattern, ...scope } = error.evidence
  const issue = { schemaVersion: 1, ...scope, ...error.issue }
  // 不发布被截断的枚举、自由文本说明、原载荷或默认值。
  if (pattern !== undefined && !safeIssueText(pattern, 256)) return undefined
  const feedback = { ...issue, ...(pattern ? { pattern } : {}) }
  if (!allowedValues) return feedback
  if (!allowedValues.length || allowedValues.length > 32 || !allowedValues.every(safeIssueValue)) return undefined
  const format = pattern ? new RegExp(pattern) : undefined
  const values = [...new Set(allowedValues)].filter(value => !format || typeof value === 'string' && format.exec(value)?.[0] === value)
  if (!values.length) return undefined
  return { ...feedback, allowedValues: values }
}

function recordParameterIssue(context: any, error: unknown) {
  if (!(error instanceof PolicyFieldError)) return
  const issue = parameterIssue(error)
  if (issue) context.progress({ status: 'running', parameterIssue: issue })
}

function matchedFieldEvidence(error: PolicyFieldError, scope: FieldScope, evidence: {
  simple: boolean; legacy: boolean; requestedKey?: string; inputMode?: string; configs: any; fieldResponse: any
}): FieldEvidence | undefined {
  const { simple, legacy, requestedKey, inputMode, configs, fieldResponse } = evidence
  // 未按确定的配置键读取字段时，不能把通用约束当成具体配置的证据。
  if (!simple && requestedKey !== scope.policyConfigKey) return undefined
  if (inputMode !== 'PARAMETERS' || !safeIssueText(scope.policyConfigKey, 128) || !Number.isInteger(scope.itemIndex)) return undefined
  const field = error.issue.field
  let constraints: Pick<FieldEvidence, 'allowedValues' | 'pattern'>
  try {
    aclContractRows(configs, '策略配置目录')
    const matched = aclContractRows(fieldResponse, '实时策略字段合同').filter(row => row?.fieldName === field)
    if (matched.length !== 1 || typeof matched[0].required !== 'boolean') return undefined
    constraints = { allowedValues: liveEnum(matched[0]), pattern: livePattern(matched[0])?.source }
  } catch { return undefined }
  const base = { ...scope, ...constraints }
  if (!simple) return { ...base, inputPath: ['changes', scope.itemIndex, 'payload', field] }
  const key = Object.hasOwn(aclFieldInputs, field) ? aclFieldInputs[field] : undefined
  if (!key || !Object.hasOwn((legacy ? aclAddSchema : aclChangesSchema).properties, key)) return base
  return { ...base, inputPath: [legacy ? 'aclAdd' : 'changes', key] }
}

function liveEnum(field: any): unknown[] | undefined {
  if (field.enumValuesJson == null || field.enumValuesJson === '') return undefined
  let allowed: unknown
  if (typeof field.enumValuesJson === 'string') {
    try { allowed = JSON.parse(field.enumValuesJson) } catch { /* 按未知合同处理。 */ }
  }
  if (!Array.isArray(allowed)) throw new Error(`无法核实实时 ACL 字段枚举：${field.fieldName}`)
  return allowed
}

function livePattern(field: any): RegExp | undefined {
  if (field.validationPattern == null || field.validationPattern === '') return undefined
  try {
    if (typeof field.validationPattern === 'string') return new RegExp(field.validationPattern)
  } catch { /* 按未知合同处理。 */ }
  throw new Error(`无法核实实时 ACL 字段格式：${field.fieldName}`)
}

function validateLegacyFields(fields: any[], payload: Record<string, unknown>) {
  for (const field of fields) {
    const key = field.fieldName
    const value = Object.hasOwn(payload, key) ? payload[key] : undefined
    if (field.required && (value === undefined || value === null || value === '')) {
      throw new PolicyFieldError(`缺少策略参数：${key}`, { kind: 'required', field: key })
    }
    if (value === undefined || value === null || !field.enumValuesJson) continue
    const allowedValues = JSON.parse(field.enumValuesJson)
    if (!allowedValues.includes(value)) {
      throw new PolicyFieldError(`策略参数不在当前枚举中：${key}`, { kind: 'enum', field: key })
    }
  }
}

function validateAclField(field: any, key: string, value: unknown) {
  if (field.required && value === undefined) {
    const businessKey = Object.hasOwn(aclFieldInputs, key) && aclFieldInputs[key]
    throw new PolicyFieldError(businessKey ? `缺少策略参数：${key}（changes.${businessKey}）` : `缺少策略参数：${key}（当前业务对象不能提供）`, { field: key, kind: 'required' })
  }
  if ((key === 'direction' || key === 'position_mode') && value !== undefined
      && (field.enumValuesJson == null || field.enumValuesJson === '') && (field.validationPattern == null || field.validationPattern === '')) {
    throw new Error(`无法核实实时 ACL 字段允许值：${key}`)
  }
  const allowed = liveEnum(field)
  if (value !== undefined && allowed && !allowed.includes(value)) {
    throw new PolicyFieldError(`策略参数不在当前枚举中：${key}`, { field: key, kind: 'enum' })
  }
  const pattern = livePattern(field)
  if (value !== undefined && pattern && (typeof value !== 'string' || pattern.exec(value)?.[0] !== value)) {
    throw new PolicyFieldError(`策略参数不符合当前格式：${key}`, { field: key, kind: 'format' })
  }
}

function validateAclFields(fields: any[], payload: Record<string, unknown>) {
  const names = new Set<string>()
  for (const field of fields) {
    const key = field?.fieldName
    if (!text(key) || names.has(key) || typeof field.required !== 'boolean') throw new Error('无法核实实时 ACL 字段合同')
    names.add(key)
    validateAclField(field, key, Object.hasOwn(payload, key) ? payload[key] : undefined)
  }
  for (const key of Object.keys(payload)) if (!names.has(key)) throw new Error(`实时 ACL 字段合同不支持策略参数：${key}`)
}

function validatePolicyPayload(payload: Record<string, unknown>, liveFields: any[], scope: FieldScope, options: {
  business: boolean; legacy: boolean; simple: boolean; feedback: boolean; requestedKey?: string; inputMode?: string;
  configs: any; fieldResponse: any
}) {
  if (options.legacy && Object.keys(payload).some(key => liveFields.filter(field => field.fieldName === key).length !== 1)) {
    throw new Error('所选设备的实时 ACL 字段合同与 aclAdd 不匹配，不进行预览')
  }
  try {
    if (options.business) validateAclFields(liveFields, payload)
    else validateLegacyFields(liveFields, payload)
  } catch (error) {
    if (options.feedback && error instanceof PolicyFieldError) error.evidence = matchedFieldEvidence(error, scope, options)
    throw error
  }
}

export function create(soc: Soc) {
  // 通用调用层返回原始回执；在本编排恢复既有业务解包与错误判断。
  const policyApi = (config: any, context: any) => api(async (...args) => unpack(await soc(...args)), config, context)
  // 预览指纹只比对变更内容，不证明点击；原生交互和调用权限由调用方及既有运行环境负责。
  const checkApply = (value: any, config: any, requested: unknown) => {
    if (!autoDispatch(config) || value.stop !== 'apply' || !value.proceed) return value
    if (!value.dispatchPreviewFingerprint || requested !== value.dispatchPreviewFingerprint) {
      return previewChanged(value, '本次预览指纹缺失或设备、规则、位置、风险已变化，未建单或送审')
    }
    if (!config.connections?.workflow || !workflowAccount(config)) return approvalUnavailable(value)
    return value
  }
  return {
    responseMode: 'complete' as const,
    inputSchema: { type: 'object', additionalProperties: false, required: ['stop'],
      oneOf: ['aclAdd', 'changes', 'taskId'].map(key => ({ type: 'object', required: [key], properties: { [key]: {} } })),
      properties: {
      stop: { type: 'string', enum: ['preview', 'draft', 'apply'] },
      name: { type: 'string', minLength: 1 }, changeReason: { type: 'string' }, taskId: { type: 'string', pattern: '^[0-9]+$' },
      riskAck: { type: 'object', additionalProperties: false, required: ['fingerprint', 'reason'], properties: { fingerprint: { type: 'string', minLength: 1, description: '本次预览或同一草稿风险回执的 riskReview.fingerprint' }, reason: { type: 'string', minLength: 1, description: '用户接受本次风险后由业务调用方传入的固定说明，原样转给 SOC；无需用户手填' } } },
      aclAdd: aclAddSchema,
      aclPreviewFingerprint: { type: 'string', description: 'aclAdd 执行时原样传同一次真实预览返回的指纹，绑定实际规则与渲染结果' },
      dispatchPreviewFingerprint: { type: 'string', description: '自动审批下发版执行时原样传本次已确认的预览指纹；仅用于内容复核，不是授权凭据' },
      changes: { description: '单条全局 IPv4 ACL 新增可用业务对象，支持 IPv4 地址和网段；复杂或批量变更用完整变更数组。不接受 JSON 字符串或混传。', oneOf: [aclChangesSchema, changesArraySchema] },
    } },
    outputSchema: { type: 'object', required: ['stop', 'stage'], properties: {
      stop: { type: 'string', enum: ['preview', 'draft', 'apply'] }, stage: { type: 'string' },
      taskId: { type: 'string' }, proceed: { type: 'boolean' }, riskReview: { type: 'object' },
      items: { type: 'array', items: { type: 'object' } }, requestedChanges: { type: 'array', items: { type: 'object' } },
    } },
    connections: (config: any) => Object.values<string>(config.connections),
    prepare: (input: any, config: any) => prepare(soc, input, config),
    components: {
      async resolve(input: any, config: any, context: any) {
        if (['aclAdd', 'changes', 'taskId'].filter(key => input[key] !== undefined).length !== 1) throw new Error('aclAdd、changes、taskId 必须且只能传一项')
        if (input.taskId) return { ...input, taskId: input.taskId }
        const legacy = input.aclAdd !== undefined
        const business = !legacy && !Array.isArray(input.changes)
        const simple = legacy || business
        const acl = legacy ? input.aclAdd : input.changes
        const aclAddresses = simple ? validateAclInput(acl, legacy) : undefined
        if (!simple) validateChangesArray(input.changes)
        const requested = simple ? [{ deviceId: acl.deviceId, configKind: 'ACL', operation: 'ADD',
          ...(acl.policyConfigKey !== undefined ? { policyConfigKey: acl.policyConfigKey } : {}) }] : input.changes
        const call = policyApi(config, context)
        const devicesByKind = Object.fromEntries(await Promise.all([...new Set<string>(requested.map((change: any) => change.configKind))].map(async configKind => [configKind, rows(await call('ingest', 'get_ingest_dispatch_dispatchable_devices', simple ? { configKind, operation: 'ADD' } : { configKind }, true))])))
        const changes = await context.map(requested, async (change: any, index: number) => {
          const matches = devicesByKind[change.configKind].filter((device: any) => device.deviceId === change.deviceId)
          if (matches.length !== 1) throw new Error(`执行设备不唯一或不支持下发：${change.deviceId}`)
          if (['MODIFY', 'DELETE'].includes(change.operation) && !change.targetExternalId) throw new Error('修改或删除必须指定原配置 targetExternalId')
          const device = matches[0]
          const lookup = { deviceId: change.deviceId, configKind: change.configKind, operation: change.operation }
          const [configs, fields] = await Promise.all([
            call('ingest', 'get_admin_dispatch_task_policy_configs', lookup, true),
            simple ? undefined : call('ingest', 'get_admin_dispatch_task_input_fields', { ...lookup, ...(change.policyConfigKey ? { policyConfigKey: change.policyConfigKey } : {}) }, true),
          ])
          const candidates = business ? aclContractRows(configs, '策略配置目录') : rows(configs)
          if (business && candidates.some(item => !text(item?.value))) throw new Error('无法核实当前策略配置键')
          const choices = candidates.filter((item: any) => !change.policyConfigKey || item.value === change.policyConfigKey)
          if (choices.length !== 1) throw new Error('策略配置不唯一或已失效，请从当前目录选择 policyConfigKey')
          const { value: policyConfigKey, inputMode } = choices[0]
          if (inputMode && inputMode !== 'PARAMETERS') throw new Error('当前配置不支持参数方式，请先核对真实配置合同')
          if (legacy && (policyConfigKey !== 'ACL' || inputMode !== 'PARAMETERS')) throw new Error('所选配置不支持 aclAdd 简化输入')
          if (business && inputMode !== 'PARAMETERS') throw new Error('无法核实当前 ACL 配置支持参数方式')
          const fieldResponse = simple ? await call('ingest', 'get_admin_dispatch_task_input_fields', { ...lookup, policyConfigKey }, true) : fields
          const liveFields = business ? aclContractRows(fieldResponse, '实时 ACL 字段合同') : rows(fieldResponse)
          const payload = aclAddresses ? aclPayload(acl, aclAddresses) : change.payload
          validatePolicyPayload(payload, liveFields, { ...lookup, policyConfigKey, itemIndex: index },
            { business, legacy, simple, feedback: input.stop === 'preview', requestedKey: change.policyConfigKey, inputMode, configs, fieldResponse })
          return { ...change, payload, policyConfigKey, vendor: device.vendor, deviceType: device.deviceType }
        }).catch((error: unknown) => {
          recordParameterIssue(context, error)
          throw error
        })
        return { ...input, changes }
      },
      async preview(value: any, config: any, context: any) {
        const call = policyApi(config, context)
        const { dispatchPreviewFingerprint: requestedDispatchPreview, ...request } = value
        value = request
        if (value.taskId) {
          const detail = data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: value.taskId }, true))
          const task = detail.task ?? detail
          if (autoDispatch(config) && String(task?.id) !== value.taskId) {
            return { ...value, stage: 'task-binding-unavailable', proceed: false, message: 'SOC 回读未能关联指定任务，不预检或提交' }
          }
          if ((value.stop === 'preview' || autoDispatch(config) && value.stop === 'apply') && task.status === 'DRAFT') {
            const precheck = data(await call('ingest', 'precheck_admin_dispatch_task', { id: value.taskId }, true))
            const fingerprint = draftFingerprint(value.taskId, precheck, detail.changes)
            const checked = { ...value, task, detail, precheck, proceed: false, stage: 'existing', ...(autoDispatch(config) && fingerprint ? { dispatchPreviewFingerprint: fingerprint } : {}) }
            if (precheckHard(precheck)) return { ...checked, stage: 'precheck-blocked' }
            if (value.stop === 'preview' || !fingerprint) {
              if (precheckReview(precheck)) return waiting(checked, fingerprint, '请核对本任务当前预检中的具体风险')
              return checked
            }
            if (precheckReview(precheck) ? !accepts(value.riskAck, fingerprint) : value.riskAck) {
              return waiting(checked, fingerprint, '原草稿的预检或风险已变化，未提交')
            }
            return checkApply({ ...checked, proceed: true }, config, requestedDispatchPreview)
          }
          if (autoDispatch(config) && value.stop === 'apply') {
            return { ...value, task, detail, stage: 'existing-task-not-draft', proceed: false,
              message: '当前链路仅续办经本次预览确认的原草稿；历史待审批或已执行任务只读核对' }
          }
          if (value.stop === 'apply' && value.riskAck && task.status !== 'DRAFT') {
            return waiting({ ...value, task, detail }, null, '原任务已不在草稿状态，不能复用风险确认；请按原任务状态核对')
          }
          return { ...value, task, detail, stage: 'existing', proceed: value.stop === 'apply' }
        }
        const items = await context.map(value.changes, async ({ contracts, ...change }: any) => {
          try {
            const preview = data(await call('ingest', 'preview_admin_dispatch_task', { body: change }, true))
            // 预览回执未返回在线探测时 online 为 null，不能按离线阻断；只有明确 online === false 才阻断。
            const blocked = preview.success !== true || preview.online === false || hard(preview) || hard(preview.submissionDecision) || hard(preview.precheck)
            return { change, preview, status: blocked ? 'blocked' : 'ready' }
          } catch (error: any) { return { change, status: 'blocked', error: error.message } }
        })
        const ready = items.every((item: any) => item.status === 'ready')
        const { aclPreviewFingerprint: priorPreview, ...resolved } = value
        const previewDigest = ready && items.every((item: any) => text(item.preview.renderedCommand))
          ? digest(items.map(({ change, preview }: any) => [change, preview.renderedCommand, preview.rollbackCommand, preview.submissionDecision, riskFacts(preview.precheck)])) : undefined
        const aclPreviewFingerprint = value.aclAdd && previewDigest ? `acl:${previewDigest}` : undefined
        const dispatchPreviewFingerprint = autoDispatch(config) && previewDigest ? `dispatch:${digest([value.name, value.changeReason, previewDigest])}` : undefined
        const checked = { ...resolved, items, stage: 'preview', proceed: value.stop !== 'preview' && ready,
          ...(aclPreviewFingerprint ? { aclPreviewFingerprint } : {}), ...(dispatchPreviewFingerprint ? { dispatchPreviewFingerprint } : {}) }
        if (!ready) return checked
        if (value.aclAdd && !aclPreviewFingerprint) return { ...checked, stage: 'preview', proceed: false, message: 'SOC 未返回可核对的 ACL 渲染结果，未创建任务或提交' }
        if (value.stop === 'draft') return checked
        if (value.aclAdd && value.stop === 'apply' && priorPreview !== aclPreviewFingerprint) {
          return { ...checked, stage: 'preview-confirmation-required', proceed: false, message: 'ACL 预览指纹缺失或规则、位置、预检已变化；请核对新的真实预览，未创建任务或提交' }
        }
        const risky = items.filter((item: any) => needsReview(item.preview.submissionDecision) || needsReview(item.preview.precheck))
        if (!risky.length) return value.stop === 'apply' && value.riskAck
          ? waiting(checked, null, '预览风险已变化，不能沿用原确认') : checkApply(checked, config, requestedDispatchPreview)
        const expected = risky.map((item: any) => riskFacts(item.preview.precheck)).sort()
        const fingerprint = `preview:${digest([items.map((item: any) => item.change), expected])}`
        if (value.stop === 'preview' || !accepts(value.riskAck, fingerprint)) {
          return waiting(checked, fingerprint, autoDispatch(config) ? '请在面板核对并选择是否接受本次风险及执行下发' : '请确认本次预览中的具体风险并填写理由')
        }
        return checkApply({ ...checked, confirmedPreviewFacts: expected }, config, requestedDispatchPreview)
      },
      async draft(value: any, config: any, context: any) {
        if (!value.proceed || value.taskId) return value
        const call = policyApi(config, context)
        let taskId: string | undefined
        try {
          const created = data(await call('ingest', 'create_admin_dispatch_task', { body: { name: value.name ?? `策略变更 ${context.runId}`, changeReason: value.changeReason ?? '用户授权的策略变更', changes: value.items.map((item: any) => item.change) } }))
          const id = created.id ?? created.taskId ?? (typeof created === 'number' || typeof created === 'string' ? created : undefined)
          if (!id) return { ...value, stage: 'create-unknown', proceed: false, message: '建任务回执缺少原 ID，停止，不重建' }
          taskId = String(id)
          context.progress({ status: 'running', result: { taskId } })
          const detail = data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: taskId }, true))
          const task = detail.task ?? detail
          if (autoDispatch(config) && String(task?.id) !== taskId) {
            return { ...value, taskId, stage: 'task-binding-unavailable', proceed: false, message: '建单后回读未能关联原任务，不送审', recovery: approvalRecovery }
          }
          return { ...value, taskId, task, detail, stage: 'draft', proceed: value.stop === 'apply' }
        } catch (error: any) { return { ...value, taskId, stage: 'create-unknown', proceed: false, message: error.message, recovery: '先查询 AISOC 原任务；无法唯一确认时不得重新创建' } }
      },
      async submit(value: any, config: any, context: any) {
        if (!value.proceed) return value
        const call = policyApi(config, context), taskId = value.taskId
        let detail = value.detail, task = value.task
        try {
          if (autoDispatch(config)) {
            const latest = data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: taskId }, true))
            task = latest?.task ?? latest
            if (String(task?.id) !== taskId) {
              return { ...value, stage: 'task-binding-unavailable', proceed: false, message: 'SOC 回读未能关联原任务，不送审', recovery: approvalRecovery }
            }
            if (task.status === 'DRAFT' && (!Array.isArray(detail?.changes) || detail.changes.length === 0
                || !Array.isArray(latest?.changes) || canonical(detail.changes) !== canonical(latest.changes))) {
              return { ...value, task, detail: latest, stage: 'preview-confirmation-required', proceed: false,
                message: '原草稿规则已变化或当前内容不可核对，未提交审批', recovery: approvalRecovery }
            }
            detail = latest
          } else {
            detail ??= data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: taskId }, true))
            task = detail.task ?? detail
          }
          if (task.status === 'DRAFT') {
            const precheck = data(await call('ingest', 'precheck_admin_dispatch_task', { id: taskId }, true))
            if (precheckHard(precheck)) return { ...value, task, precheck, proceed: false, stage: 'precheck-blocked' }
            if (autoDispatch(config) && value.dispatchPreviewFingerprint?.startsWith('draft:')) {
              const currentFingerprint = draftFingerprint(taskId, precheck, detail.changes)
              if (currentFingerprint !== value.dispatchPreviewFingerprint) {
                return { ...value, task, detail, precheck, proceed: false, stage: 'preview-confirmation-required',
                  message: '原草稿当前预检已变化，按原任务重新预览，未提交审批', recovery: approvalRecovery }
              }
            }
            const reviewFingerprint = text(precheck.reviewFingerprint)
            const body: { reviewFingerprint?: string; riskAccepted?: boolean; riskReason?: string } = reviewFingerprint ? { reviewFingerprint } : {}
            if (precheckReview(precheck)) {
              const fingerprint = draftFingerprint(taskId, precheck, detail.changes)
              const checked = { ...value, task, detail, precheck }
              if (!fingerprint) return waiting(checked, null, 'SOC 未返回最新预检指纹，不能提交')
              // 预览确认只能覆盖内容一致的实际预检。不能比较或出现新增风险时，要求确认同一草稿的真实报告。
              const reports = Array.isArray(precheck.perDevice) ? precheck.perDevice : []
              const exact = Boolean(text(value.riskAck?.reason)) && Array.isArray(value.confirmedPreviewFacts) && reports.length > 0
                && reports.every((row: any) => text(row?.deviceId))
                && canonical(reports.map(riskFacts).sort()) === canonical(value.confirmedPreviewFacts)
              if (!accepts(value.riskAck, fingerprint) && !exact) {
                return waiting(checked, fingerprint, '原草稿预检有待确认风险，或与已确认的预览不一致；未提交审批')
              }
              body.riskAccepted = true
              body.riskReason = value.riskAck.reason
            } else if (value.riskAck) {
              return waiting({ ...value, task, detail, precheck }, null, '原草稿的预检风险已变化，不能沿用原确认')
            }
            await call('ingest', 'submit_admin_dispatch_task', { id: taskId, body })
            detail = data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: taskId }, true)); task = detail.task ?? detail
            return { ...value, task, detail, stage: 'submitted', proceed: true }
          }
          if (autoDispatch(config)) return { ...value, task, detail, stage: 'existing-task-not-draft', proceed: false, recovery: approvalRecovery }
          return { ...value, task, detail, stage: 'submitted', proceed: true }
        } catch (error: any) {
          try { detail = data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: taskId }, true)); task = detail.task ?? detail } catch { /* 原 ID 与未知状态仍可恢复。 */ }
          return { ...value, task, detail, stage: 'submit-unknown', proceed: false, message: error.message, recovery: '按原 taskId 核对，禁止重放提交' }
        }
      },
      async approval(value: any, config: any, context: any) {
        if (!value.proceed) return value
        const status = value.task?.status
        if (!autoDispatch(config)) return { ...value, stage: status === 'APPROVED' ? 'approved' : 'waiting', proceed: ['APPROVED', 'READY', 'SUCCESS', 'PARTIAL_SUCCESS', 'PARTIAL', 'FAILED', 'RUNNING', 'EXECUTING'].includes(status), recovery: '按原 taskId 查询；需要审批时办理关联的真实待办' }
        const serviceAccount = workflowAccount(config)
        if (!config.connections?.workflow || !serviceAccount) return approvalUnavailable(value)
        if (value.stage !== 'submitted' || status !== 'PENDING_APPROVAL') return { ...value, stage: 'approval-not-ready', proceed: false, recovery: approvalRecovery }
        const call = policyApi(config, context)
        const verified = await confirmPolicyApproval({
          taskId: value.taskId, task: value.task, serviceAccount,
          readWorkflow: async (operation, args) => data(await call('workflow', operation, args, true)),
          readPolicy: async (operation, args) => data(await call('ingest', operation, args, true)),
          // 不走通用响应解包的重试/判定；审批仅一次，明确业务拒绝与回执未知分别处理。
          approveOnce: async (operation, args) => policyApprovalReceipt(await context.call(() =>
            soc(config.connections.workflow, operation, args, context.signal, context.shared?.connection_fingerprints?.[config.connections.workflow]))),
          progress: result => context.progress({ status: 'running', result }),
        })
        return { ...value, ...verified, recovery: approvalRecovery }
      },
      async execute(value: any, config: any, context: any) {
        const call = policyApi(config, context)
        if (!['APPROVED', 'READY'].includes(value.task?.status)) return value
        if (autoDispatch(config) && (value.stage !== 'approved' || value.approvalObserved !== true || !value.proceed
            || !value.approvalTaskId || !value.workflowInstanceId || value.task.workflowInstanceId !== value.workflowInstanceId
            || String(value.task.id) !== value.taskId)) {
          return { ...value, stage: 'approval-not-ready', proceed: false, recovery: approvalRecovery }
        }
        try { await call('ingest', 'execute_admin_dispatch_task', { id: value.taskId }); return { ...value, stage: 'accepted' } }
        catch (error: any) { return { ...value, stage: 'execute-unknown', message: error.message, recovery: '按原 taskId 查询，禁止再次 execute 或创建任务' } }
      },
      async observe(value: any, config: any, context: any) {
        const call = policyApi(config, context)
        try {
          const detail = data(await call('ingest', 'get_admin_dispatch_task_by_id', { id: value.taskId }, true)), task = detail.task ?? detail
          if (!autoDispatch(config)) return { ...value, task, detail, stage: value.stage === 'execute-unknown' ? value.stage : 'observed', message: value.message ?? '以 AISOC 原任务及设备明细为准；提交受理和预览不能证明设备已生效' }
          if (String(task.id) !== value.taskId || task.workflowInstanceId !== value.workflowInstanceId) {
            return { ...value, stage: 'observe-unknown', message: 'SOC 回读未能关联原任务', recovery: approvalRecovery }
          }
          const deviceId = value.aclAdd?.deviceId ?? (value.changes?.length === 1 ? value.changes[0].deviceId : undefined)
          const readback = deviceId ? opnsenseAclReadback(detail, value.taskId, deviceId) : undefined
          const stage = value.stage === 'execute-unknown' ? value.stage : readback ? 'device-verified' : 'observed'
          return { ...value, task, detail, stage, ...(readback ? { deviceReadback: readback } : {}),
            message: value.message ?? (readback ? '同一 SOC 原任务的设备执行及规则回读均有记录' : '未取得受支持的规则回读证据；按原任务核对设备执行和规则回读') }
        } catch (error: any) { return { ...value, stage: 'observe-unknown', message: error.message, recovery: '保留原 taskId 查询，不重放写入' } }
      },
      result(value: any) {
        const { changes, items, ...result } = value
        return { ...result, ...(items ? { items } : {}), requestedChanges: changes?.map(({ contracts, ...change }: any) => change) }
      },
    },
  }
}
