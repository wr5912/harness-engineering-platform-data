import { createHash } from 'node:crypto'
import { api, data, rows, prepare, validateParameters, type Soc } from '@harness-platform/security-operations/action-api.ts'

function identity(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value
  return Number.isSafeInteger(value) ? String(value) : undefined
}

function candidateId(item: any): string | undefined {
  return identity(item?.deviceId ?? item?.value ?? item?.id)
}

function blocked(item: any) {
  return item?.enabled === false || item?.executable === false || item?.executable === 'BLOCKED' || item?.blocked === true || item?.status === 'BLOCKED'
}

function uniqueIds(items: any[], key: (item: any) => string | undefined) {
  const seen = new Set<string>(), duplicates = new Set<string>()
  for (const item of items) {
    const id = key(item)
    if (!id) continue
    if (seen.has(id)) duplicates.add(id)
    seen.add(id)
  }
  return (item: any) => {
    const id = key(item)
    return !!id && !duplicates.has(id)
  }
}

// 校验和预览需要完整的目标参数；SOC 执行合同则将已核实的 agentId 独立放在请求顶层。
function actionParameters(value: any) {
  return value.agentId ? { ...value.params, agentId: value.agentId } : value.params
}

// 仅已核实的主机 OS 映射允许 agentOs 作为预览上下文，不将任意额外参数裁剪后提交。
function executionBody(value: any) {
  const { actionKey, action, deviceId, agentId, agent, params } = value
  const target = { mode: 'device', value: deviceId }
  if (!actionKey.startsWith('host-')) return { actionKey, params, target }
  const fields = action.inputSchema?.properties, projected = { ...params }
  if (!agentId || !fields || !Object.hasOwn(fields, 'agentId')) throw new Error('主机动作缺少明确的 agentId 定义，未下发')
  const map = action.execConfig?.osCommandMap, os = params.agentOs
  if (os !== undefined || map != null) {
    const reported = [agent.os, agent.agentOs].filter(s => s != null && s !== '')
    const matches = (s: string) => typeof s === 'string' && /\bwindows\b/i.test(s) === (os === 'windows') &&
      /\b(linux|ubuntu|debian|centos|rhel)\b/i.test(s) === (os === 'linux')
    if (!['windows', 'linux'].includes(os) || !reported.length || !reported.every(matches)) {
      throw new Error('agentOs 与受管终端操作系统不匹配或无法核实，未下发')
    }
    if (map != null && (typeof map[os] !== 'string' || !map[os].trim())) throw new Error('当前动作缺少匹配的操作系统映射，未下发')
    if (map != null && !Object.hasOwn(fields, 'agentOs')) {
      if (action.inputSchema.required?.includes('agentOs')) throw new Error('agentOs 必填但未声明，未下发')
      delete projected.agentOs
    }
  }
  if (fields.agentId?.pattern === '^[0-9]{3,8}$' && !/^[0-9]{3,8}$/.test(agentId)) throw new Error('终端标识不符合动作定义，未下发')
  const keys = Object.keys(projected), unknown = keys.find(key => !Object.hasOwn(fields, key))
  if (unknown !== undefined) throw new Error(`动作未声明的参数: ${unknown}，未下发`)
  // EDR 身份只传顶层；没有业务字段时省略可选的 params。
  return { actionKey, target, agentId, ...(keys.length ? { params: projected } : {}) }
}

function previewDigest(value: any, preview: any) {
  // 不绑定单次预览的追踪号、计时或下发幂等号。保留渲染结果、预检、风险及其他业务字段。
  const { traceId, requestId, timestamp, elapsedMs, durationMs, previewTime, ...outcome } = preview
  // 在线探测每次都有独立时刻和耗时。仅忽略该路径的两个计时字段，原始预览仍完整返回。
  if (outcome.onlineEvidence && typeof outcome.onlineEvidence === 'object' && !Array.isArray(outcome.onlineEvidence)) {
    const { checkedAt, durationMs, ...evidence } = outcome.onlineEvidence
    outcome.onlineEvidence = evidence
  }
  const { actionKey, deviceId, agentId, target, agent, params, action, execution } = value
  const binding = {
    actionKey, deviceId, agentId, params, execution, target: targetSelection(target),
    agent: agent && { hostname: agent.hostname ?? agent.hostName ?? agent.name, ip: agent.ip ?? agent.address,
      assetId: agent.managedAssetId ?? agent.assetId, os: agent.os ?? agent.agentOs },
    action: { name: action.name, description: action.description, risk: action.risk, reversible: action.reversible, rollbackAction: action.rollbackAction,
      execConfig: action.execConfig, inputSchema: action.inputSchema },
    outcome,
  }
  const canonical = JSON.stringify(binding, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(canonical).digest('hex')
}

function matchesTarget(item: any, requested: string): boolean {
  return [item?.deviceId, item?.value, item?.id, item?.ip, item?.hostname, item?.assetId]
    .filter((value) => value !== undefined && value !== null && value !== '')
    .some((value) => String(value) === requested)
}

function targetSelection(item: any) {
  return {
    deviceId: candidateId(item),
    hostname: item?.hostname ?? item?.hostName ?? item?.name ?? item?.deviceName ?? null,
    ip: item?.ip ?? item?.address ?? null,
    assetId: item?.assetId ?? null,
    modelId: item?.modelId ?? null,
  }
}

function generatedRuleName(srcIp: string): string {
  const suffix = String(srcIp).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return `AUTO-BLOCK-${suffix || 'SOURCE'}`
}

// 不回显异常对象、请求、响应头或堆栈；保留错误码、参数名等排查线索。
function diagnostic(error: any): string {
  const text = typeof error === 'string' ? error : error?.message
  if (typeof text !== 'string' || !text.trim()) return '未取得有效回执'
  return text.trim().replace(/(?:[\r\n]|https?:\/\/|\b(?:Bearer|Basic)\s|authorization|cookie|password|passwd|\bpwd\b|token|secret|(?:api|private|access)[ _-]?key|credential|凭据|密钥|密码|令牌|口令|-----BEGIN|\beyJ[A-Za-z0-9_-]+\.)[\s\S]*/iu, '[已隐藏]').slice(0, 512)
}

// 上游可能在业务回执里嵌入诊断信息；仅返回脱敏后的业务回执，不回传连接细节。
function cleanReceipt(value: any): any {
  if (Array.isArray(value)) return value.map(cleanReceipt)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, field]) => {
    if (/authorization|headers|cookie|password|passwd|pwd|token|secret|(?:api|private|access)[ _-]?key|credential/i.test(key)) return [key, '[已隐藏]']
    if (typeof field === 'string' && /^(?:msg|message|error|errorMessage|reason|detail)$/i.test(key)) return [key, diagnostic(field)]
    return [key, cleanReceipt(field)]
  }))
}

// 公共 api 的 read=true 会额外尝试两次；这里关闭它，只重试一次失败的只读请求。
function readApi(call: ReturnType<typeof api>, signal: AbortSignal) {
  return async (alias: string, operation: string, args: Record<string, any>) => {
    signal.throwIfAborted()
    try { return await call(alias, operation, args, false) } catch (error: any) {
      signal.throwIfAborted()
      const detail = [error?.name, error?.code, error?.cause?.code, error?.status, error?.message].join(' ')
      if (/abort|cancel|取消|SyntaxError|schema|鉴权|权限|\b4(?!08|29)\d\d\b/i.test(detail) ||
          !/socket hang up|ECONNRESET|ETIMEDOUT|timed?\s*out|fetch failed|\b(?:408|429|50[234])\b/i.test(detail)) throw error
      return call(alias, operation, args, false)
    }
  }
}

// 公共 api 会把业务失败解包成 Error(code + msg)，不再携带独立的 errorCode。
// 只在当前调用内提取业务标识；不保存外层 MCP 原文，不改变公共请求、重试和连接校验。
function businessError(raw: any, requestId: string) {
  const blocks = raw?.contents ?? raw?.content
  let value = raw?.structuredContent ?? raw
  if (value === raw && Array.isArray(blocks) && blocks.length === 1 && typeof blocks[0]?.text === 'string') {
    try { value = JSON.parse(blocks[0].text) } catch { return }
  }
  const code = value?.errorCode ?? value?.data?.errorCode ?? value?.code
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return
  const parts = [value, value?.data], notFound = `未受理过该请求: ${requestId}`
  const matched = code !== 'REQUEST_NOT_FOUND' || parts.some(v => v?.requestId === requestId || v?.msg === notFound || v?.message === notFound)
  const consistent = matched && parts.every(v => (v?.requestId == null || v.requestId === requestId) &&
    [v?.msg, v?.message].every(msg => !/未受理过该请求[:：]/u.test(msg) || msg === notFound) &&
    v?.accepted !== true && v?.executeAccepted !== true && v?.dispatched !== true && v?.executionId == null &&
    v?.receipt == null && v?.executions == null && !Array.isArray(v) && !v?.rows?.length &&
    !/^(ACCEPTED|QUEUED|PENDING|AWAITING_APPROVAL|EXECUTING|RUNNING|SUCCESS)$/i.test(v?.status))
  return { code, status: consistent ? String(value?.code) : undefined }
}

function responseApi(soc: Soc, config: any, context: any) {
  let failure: ReturnType<typeof businessError>
  const call = api(async (...args) => {
    failure = undefined
    const response = await soc(...args)
    failure = businessError(response, args[2].requestId ?? args[2].body?.requestId)
    return response
  }, config, context)
  return { call, failure: () => failure }
}

function matchesRequest(record: any, value: any) {
  return record?.requestId === value.requestId && (record.actionKey == null || record.actionKey === value.actionKey)
}

export function create(soc: Soc) {
  return {
    responseMode: 'complete' as const,
    inputSchema: { type: 'object', additionalProperties: false, required: ['actionKey', 'deviceId', 'params', 'stop'], properties: {
      actionKey: { type: 'string', minLength: 1 }, deviceId: { type: 'string', minLength: 1 }, agentId: { type: 'string' },
      params: { type: 'object' }, stop: { type: 'string', enum: ['prepare', 'preview', 'create-task', 'execute'] },
      requestId: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,64}$' },
      expectedPreviewDigest: { type: 'string', pattern: '^[0-9a-f]{64}$', description: '可选：执行时复核此前同一动作的 result.previewDigest，变更即停止。' },
    } },
    connections: (config: any) => Object.values<string>(config.connections),
    prepare: (input: any, config: any) => prepare(soc, input, config),
    components: {
      async discover(input: any, config: any, context: any) {
        const call = readApi(api(soc, config, context), context.signal)
        const [definitions, candidates] = await Promise.all([
          call('response', 'get_resp_action_defs', {}),
          call('response', 'get_resp_actions_target_candidates', { actionKey: input.actionKey }),
        ])
        const matches = rows(definitions).filter((item: any) => item.actionKey === input.actionKey)
        if (matches.length !== 1 || blocked(matches[0])) throw new Error('当前动作目录无唯一可用动作')
        const action = matches[0]
        const requestedTarget = identity(input.deviceId)
        if (!requestedTarget) throw new Error('缺少执行设备标识')
        const devices = rows(candidates)
        const targets = devices.filter((item: any) => matchesTarget(item, requestedTarget) && !blocked(item))
        if (targets.length === 0) throw new Error('目标不属于此动作的合格执行点')
        if (!targets.every(uniqueIds(devices, candidateId))) throw new Error('候选执行点缺少唯一 deviceId')
        if (targets.length > 1) {
          return {
            ...input,
            status: 'NEEDS_SELECTION',
            stage: 'awaiting-device-selection',
            proceed: false,
            selection: {
              kind: 'device',
              requested: requestedTarget,
              candidates: targets.map(targetSelection),
            },
            message: '该输入对应多个合格执行设备，请用户选择后重新提交相同动作。',
          }
        }
        const resolvedDeviceId = candidateId(targets[0])
        if (!resolvedDeviceId) throw new Error('候选执行点缺少可用 deviceId')
        return { ...input, deviceId: resolvedDeviceId, action, target: targets[0], params: { ...input.params } }
      },
      async parameters(value: any, config: any, context: any) {
        if (value.status === 'NEEDS_SELECTION') return value
        const call = readApi(api(soc, config, context), context.signal), params = { ...value.params }
        if (value.actionKey === 'block-ip' || value.actionKey === 'unblock-ip') {
          if (params.src_ip === undefined && params.ip !== undefined) params.src_ip = params.ip
          if (params.rule_name === undefined && params.ruleName !== undefined) params.rule_name = params.ruleName
          delete params.ip
          delete params.ruleName
          if (value.actionKey === 'block-ip' && !params.rule_name && params.src_ip) params.rule_name = generatedRuleName(params.src_ip)
          if (value.actionKey === 'unblock-ip' && !params.rule_name) throw new Error('解封必须关联原封禁回执中的规则标识；当前动作合同不支持仅按源IP安全定位规则')
        }
        if (value.stop === 'create-task' && value.actionKey !== 'trigger-scan') throw new Error('仅扫描动作支持仅创建任务的请求')
        let agent: any, template: any
        if (value.actionKey.startsWith('host-')) {
          const agents = rows(await call('response', 'get_resp_actions_device_agents', { deviceId: value.deviceId }))
          const requestedAgentId = identity(value.agentId)
          if (value.agentId !== undefined && !requestedAgentId) throw new Error('指定的 agentId 无效')
          const matches = agents.filter((item: any) => requestedAgentId ? identity(item?.agentId) === requestedAgentId : !blocked(item))
          if (matches.length === 0) throw new Error(requestedAgentId === undefined ? '该 EDR 设备没有可用的 agentId' : '指定的 agentId 不属于该 EDR 设备')
          if (!matches.every(uniqueIds(agents, item => identity(item?.agentId)))) throw new Error('受管终端缺少唯一 agentId')
          if (matches.some((item: any) => item.deviceId != null && identity(item.deviceId) !== value.deviceId)) {
            throw new Error('受管终端与所选 EDR 设备不匹配')
          }
          if (matches.some(blocked)) throw new Error('受管终端已被阻断，不能办理')
          if (requestedAgentId === undefined && matches.length > 1) {
            return {
              ...value,
              status: 'NEEDS_SELECTION',
              stage: 'awaiting-agent-selection',
              proceed: false,
              selection: {
                kind: 'agent',
                deviceId: value.deviceId,
                candidates: matches.map((item: any) => ({
                  agentId: String(item.agentId),
                  hostname: item.hostname ?? item.hostName ?? item.name ?? null,
                  ip: item.ip ?? item.address ?? null,
                  os: item.os ?? null,
                })),
              },
              message: '该 EDR 执行设备存在多个可用 Agent，请用户选择后重新提交相同动作。',
            }
          }
          agent = matches[0]
          value = { ...value, agentId: String(agent.agentId) }
        } else if (value.agentId) throw new Error('此动作不能携带 agentId')
        if (value.actionKey === 'trigger-scan') {
          const templates = rows(await call('ingest', 'get_admin_ingest_devices_scan_templates', { deviceId: value.deviceId }))
          const matches = templates.filter((item: any) => params.profileId ? (item.value ?? item.id ?? item.uuid ?? item.profileId) === params.profileId : (item.label ?? item.name ?? item.title) === 'Basic Network Scan')
          if (matches.length !== 1) throw new Error('当前扫描模板不能唯一匹配，请指定当前模板 ID')
          template = matches[0]; params.profileId = template.value ?? template.id ?? template.uuid ?? template.profileId
        }
        if (params.agentId !== undefined || params.dispatchId !== undefined || params.deviceId !== undefined) throw new Error('params 不能包含路由字段')
        const prepared = { ...value, params, agent, template, stage: 'prepared', proceed: value.stop !== 'prepare' }
        try {
          validateParameters(value.action.inputSchema, actionParameters(prepared))
          return { ...prepared, execution: executionBody(prepared) }
        } catch (error) {
          if (!agent) throw error
          return { ...prepared, stage: 'preview-blocked', code: 'ACTION_PARAMETER_MISMATCH',
            previewReady: false, proceed: false, message: diagnostic(error) }
        }
      },
      async preview(value: any, config: any, context: any) {
        if (value.stage === 'preview-blocked') return value
        const call = readApi(api(soc, config, context), context.signal), exec = value.action.execConfig ?? {}
        try {
          const payload = { ...exec.extraPayload, ...actionParameters(value) }
          const preview = data(await call('ingest', 'preview_internal_ingest_dispatch', { body: {
            deviceId: value.deviceId, axis: 'action', actionKey: value.actionKey,
            configKind: exec.configKind, capability: exec.capability, operation: exec.operation, payload,
          } }))
          const digest = previewDigest(value, preview)
          const result = { ...value, preview, previewDigest: digest }
          if (value.expectedPreviewDigest !== undefined && digest !== value.expectedPreviewDigest) {
            return { ...result, stage: 'preview-blocked', code: 'PREVIEW_DIGEST_MISMATCH', previewReady: false,
              proceed: false, message: '本次预览与已确认的预览不一致，未下发，请重新核对并确认。' }
          }
          const previewReady = preview.success === true && preview.online === true && !blocked(preview)
            && !preview.precheck?.blocked && preview.precheck?.status !== 'CONFLICT' && !preview.precheck?.changeIntroducesHard
            && !preview.precheck?.overallHasConflict && preview.precheck?.success !== false
            && (preview.deviceId == null || identity(preview.deviceId) === value.deviceId)
            && (preview.agentId == null || identity(preview.agentId) === value.agentId)
            && (preview.actionKey == null || preview.actionKey === value.actionKey)
          return { ...result, stage: 'previewed', previewReady, proceed: value.stop === 'execute' && previewReady }
        } catch (error) { return { ...value, stage: 'preview-blocked', previewReady: false, proceed: false, message: diagnostic(error) } }
      },
      createTask(value: any) {
        return { ...value, stage: 'blocked', proceed: false, message: '当前 AISOC 动作合同未提供扫描任务仅创建、不启动的独立入口；未调用执行接口，未创建任务', capabilityGap: 'scan-create-without-start' }
      },
      async execute(value: any, config: any, context: any) {
        if (value.stop !== 'execute' || value.stage !== 'previewed' || !value.proceed || !value.previewReady
          || !value.execution || value.previewDigest !== previewDigest(value, value.preview)
          || (value.expectedPreviewDigest !== undefined && value.previewDigest !== value.expectedPreviewDigest)) {
          throw new Error('执行输入与已核实的预览不一致，未下发')
        }
        const { call, failure } = responseApi(soc, config, context)
        // 显式幂等键原样保留；缺省键与平台运行号分离，同一运行恢复不换号。
        const requestId = value.requestId ?? 'emergency:' + createHash('sha256').update(context.runId).digest('hex').slice(0, 48)
        context.progress({ status: 'running', result: { requestId } })
        const body = { ...value.execution, requestId }
        try {
          const receipt = data(await call('response', 'execute_resp_agent_actions', { body }))
          if ((receipt?.requestId != null && receipt.requestId !== requestId) || (receipt?.actionKey != null && receipt.actionKey !== value.actionKey)) {
            throw new Error('执行回执与原请求号或动作不一致')
          }
          if (receipt?.accepted === false || receipt?.success === false || receipt?.errorCode || /^(REJECTED|BLOCKED|DENIED)$/i.test(receipt?.status)) {
            throw new Error(receipt.msg || receipt.message || receipt.errorMessage || '执行接口明确拒绝')
          }
          if (receipt?.accepted !== true && !identity(receipt?.executionId) &&
            !/^(ACCEPTED|AWAITING_APPROVAL|QUEUED|PENDING|EXECUTING|RUNNING|SUCCESS)$/i.test(receipt?.status)) {
            throw new Error('执行接口未返回明确受理凭据')
          }
          return { ...value, requestId, receipt: cleanReceipt(receipt), executeAccepted: true, stage: 'accepted' }
        } catch (error) {
          const executeError = diagnostic(error), cause = failure()
          return { ...value, requestId, stage: 'execute-unknown', executeAccepted: null, executeError, executeErrorCode: cause?.code,
            // 只记录交给 MCP 的顶层字段名，不能视为 SOC 收包证明。
            ...(body.agentId && cause?.code === 'PARAM_MISSING' && { requestFields: Object.keys(body).sort() }),
            parameterRejected: cause?.status === '400' && ['PARAM_UNKNOWN', 'PARAM_MISSING'].includes(cause.code),
            message: executeError, recovery: '只按原 requestId 查询，不换号或重放执行' }
        }
      },
      async observe(value: any, config: any, context: any) {
        const { call, failure } = responseApi(soc, config, context)
        try {
          const read = readApi(call, context.signal)
          const executions = data(await read('response', 'get_resp_agent_actions_executions', { requestId: value.requestId }))
          const records = Array.isArray(executions) ? executions : executions?.rows ?? [executions]
          if (!Array.isArray(records) || records.length !== 1 || !matchesRequest(records[0], value)) {
            throw new Error('未查到唯一匹配原请求号和动作的执行记录')
          }
          return { ...value, executions: cleanReceipt(executions), stage: value.stage === 'execute-unknown' ? value.stage : 'observed', message: value.message ?? '以原请求执行记录为准；受理不等于设备生效' }
        } catch (error) {
          const observeError = diagnostic(error), observeErrorCode = failure()?.code
          if (value.parameterRejected && failure()?.status === '404' && observeErrorCode === 'REQUEST_NOT_FOUND') {
            return { ...value, stage: 'execute-rejected', proceed: false, observeError, observeErrorCode,
              executeAccepted: false, dispatched: false, message: `执行参数被拒，原请求未受理、未下发：${value.executeError}`,
              recovery: '先核对执行接口和动作参数，不自动重发；新请求须重新预览并确认' }
          }
          return { ...value, stage: value.stage === 'execute-unknown' ? value.stage : 'observe-unknown', observeError, observeErrorCode,
            ...(value.executeErrorCode === 'PARAM_MISSING' && { rejectionVerified: false }),
            message: value.executeError ?? observeError, recovery: '保留原 requestId 查询，不重放执行' }
        }
      },
      result(value: any) {
        const { action, execution, parameterRejected, ...result } = value
        if (!action) return result
        return { ...result, action: { actionKey: action.actionKey, name: action.name, description: action.description, risk: action.risk, reversible: action.reversible, rollbackAction: action.rollbackAction } }
      },
    },
  }
}
