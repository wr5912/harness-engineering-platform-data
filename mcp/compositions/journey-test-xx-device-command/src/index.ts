import { api, prepare as prepareSoc, type Soc } from '@harness-platform/mcp/action-api'
import { unpack } from '@hep-extension/soc-receipt'
import commandMap from '../assets/command-map.json' with { type: 'json' }

type Stop = 'preview' | 'apply'
type Input = { hostIp: string; commandid: string; stop: Stop }
type Host = { hostid: string; hostip: string }
type CommandRequest = Host & { commandid: string }
type UpstreamCall = { operationKey: string; operation: string; parameters: Record<string, unknown> }
type RunState = { upstreamCalls: UpstreamCall[]; submissionAttempted: boolean; connection_fingerprints?: Record<string, string> }
type Context = { shared: RunState; signal: AbortSignal; call: (fn: () => Promise<unknown>) => Promise<unknown> }
type Located = Input & { host: Host }
type Prepared = { stop: Stop; commandName: string; request: CommandRequest }
type Submitted = Prepared & { receipt: unknown }
type Config = { connections?: Record<string, string> }


const commands: Readonly<Record<string, string>> = Object.freeze({ ...commandMap })
const inputSchema = {
  type: 'object', additionalProperties: false, required: ['hostIp', 'commandid', 'stop'],
  properties: {
    hostIp: { type: 'string', minLength: 1, description: '目标主机IP；由模拟查主机工具核对身份。' },
    commandid: { type: 'string', enum: Object.keys(commands), description: '模拟指令ID原样使用字符串，不使用actionKey。当前ID→中文名称目录：' + Object.entries(commands).map(([id, name]) => `${id}：${name}`).join('；') },
    stop: { type: 'string', enum: ['preview', 'apply'], description: 'preview只生成读取后的本地请求草案；apply仅在原生确认后调用模拟写工具一次。' },
  },
}

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function stringFields(value: unknown, fields: string[]): value is Record<string, string> {
  return record(value) && Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field) && typeof value[field] === 'string' && value[field].trim().length > 0)
}
function requiredStringFields(value: unknown, fields: string[], description: string): Record<string, string> {
  if (!record(value)) throw new Error(`${description}必须是对象`)
  const result: Record<string, string> = {}
  for (const field of fields) {
    const item = value[field]
    if (typeof item !== 'string' || !item.trim()) throw new Error(`${description}.${field}必须是非空string`)
    result[field] = item
  }
  return result
}
function inputOf(value: unknown): Input {
  if (!stringFields(value, ['hostIp', 'commandid', 'stop']) || !['preview', 'apply'].includes(value.stop)) {
    throw new Error('仅接受hostIp、commandid、stop三个非空string字段；stop仅preview/apply')
  }
  return { hostIp: value.hostIp, commandid: value.commandid, stop: value.stop as Stop }
}
function commandName(commandid: string): string {
  if (!Object.hasOwn(commands, commandid)) throw new Error('commandid不属于测试指令表')
  return commands[commandid]
}
function requestOf(value: unknown): CommandRequest {
  if (!stringFields(value, ['hostid', 'hostip', 'commandid'])) throw new Error('指令请求仅接受hostid、hostip、commandid三个非空string字段')
  commandName(value.commandid)
  return { hostid: value.hostid, hostip: value.hostip, commandid: value.commandid }
}
function stateOf(context: Context): RunState {
  context.signal.throwIfAborted()
  const state = context.shared
  if (!state || !Array.isArray(state.upstreamCalls) || typeof state.submissionAttempted !== 'boolean') {
    throw new Error('缺少本次运行的模拟上游状态')
  }
  return state
}
const assetId = 9106
const hostIp = '192.0.2.10'

function fixedHost(payload: unknown, requestedIp: unknown): Host {
  const reply = unpack(payload)
  const asset = reply.data
  if (reply.simulated !== true || reply.sideEffect !== false || asset?.assetId !== assetId
    || asset.ip !== hostIp || requestedIp !== hostIp) {
    throw new Error('未取得匹配的本机测试主机资产')
  }
  return { hostid: String(assetId), hostip: hostIp }
}

function mockReceipt(payload: unknown) {
  const reply = unpack(payload)
  if (reply.simulated !== true || reply.sideEffect !== false || reply.accepted !== true) {
    throw new Error('主机 Mock 未返回有效的模拟受理回执')
  }
  return reply
}

function sourceConfig(config: Config): Config {
  return { ...config, connections: config?.connections ?? {} }
}
function unwrapData(value: unknown): unknown {
  return record(value) && record(value.data) ? value.data : value
}
function hostOf(value: unknown): Host {
  const candidate = unwrapData(value)
  const fields = requiredStringFields(candidate, ['hostid', 'hostip'], '模拟查主机返回')
  return { hostid: fields.hostid, hostip: fields.hostip }
}
function callsOf(context: Context): UpstreamCall[] {
  return stateOf(context).upstreamCalls.map(call => ({ ...call, parameters: { ...call.parameters } }))
}
function recordCall(context: Context, operationKey: string, operationName: string, parameters: Record<string, unknown>) {
  stateOf(context).upstreamCalls.push({ operationKey, operation: operationName, parameters: { ...parameters } })
}
async function sourceCall(soc: Soc, config: Config, context: Context, key: 'lookupHost' | 'sendCommand', parameters: Record<string, unknown>) {
  const call = api(soc, sourceConfig(config), context)
  if (key === 'lookupHost') {
    const args = { assetId }
    recordCall(context, key, 'get_soc_asset_by_asset_id', args)
    return fixedHost(await call('master', 'get_soc_asset_by_asset_id', args, true), parameters.hostIp)
  }
  const request = requestOf(parameters)
  const body = { hostIp: request.hostip, commandId: request.commandid, hostIds: [request.hostid], params: {} }
  recordCall(context, key, 'sendHmCmdUsingPOST', { body })
  return mockReceipt(await call('host', 'sendHmCmdUsingPOST', { body }))
}

export function create(soc: Soc) {
  if (typeof soc !== 'function') throw new Error('模拟XX组合需要平台提供soc连接')
  return {
    responseMode: 'complete' as const,
    inputSchema,
    outputSchema: { type: 'object', required: ['source', 'stop', 'stage', 'submitted', 'request'], properties: {
      source: { type: 'string' }, stop: { type: 'string' }, stage: { type: 'string' }, submitted: { type: 'boolean' },
      request: { type: 'object' }, deviceEffectVerified: { type: 'boolean' }, upstreamCalls: { type: 'array' },
    } },
    connections: (config: Config = {}) => Object.values(config.connections ?? {}),
    prepare(input: unknown, config: Config = {}): RunState {
      inputOf(input)
      return Object.keys(config.connections ?? {}).length
        ? { ...prepareSoc(soc, input, sourceConfig(config)), upstreamCalls: [], submissionAttempted: false }
        : { connection_fingerprints: {}, upstreamCalls: [], submissionAttempted: false }
    },
    components: {
      async lookupHost(input: unknown, config: Config, context: Context): Promise<Located> {
        const value = inputOf(input), state = stateOf(context)
        if (state.upstreamCalls.length !== 0) throw new Error('本次运行已执行模拟上游接口，不重复查主机')
        const host = hostOf(await sourceCall(soc, config, context, 'lookupHost', { hostIp: value.hostIp }))
        if (host.hostip !== value.hostIp) throw new Error('模拟查主机返回的hostip与请求不一致')
        return { ...value, host }
      },
      assembleCommand(value: Located, _config: Config, context: Context): Prepared {
        const state = stateOf(context)
        if (state.upstreamCalls.length !== 1 || state.upstreamCalls[0].operationKey !== 'lookupHost') throw new Error('缺少本次运行唯一的模拟查主机记录')
        const name = commandName(value.commandid)
        return { stop: value.stop, commandName: name, request: requestOf({ ...value.host, commandid: value.commandid }) }
      },
      previewResult(value: Prepared, _config: Config, context: Context) {
        const state = stateOf(context)
        if (value.stop !== 'preview' || state.submissionAttempted || state.upstreamCalls.some(call => call.operationKey === 'sendCommand')) {
          throw new Error('preview分支不得调用模拟写入工具')
        }
        return {
          source: 'mock-service', simulated: true, sideEffect: false, stop: 'preview', stage: 'preview', submitted: false,
          previewKind: 'local-request-draft', request: requestOf(value.request), commandName: value.commandName,
          message: '已读取模拟主机并生成本地请求草案；未调用模拟指令写入工具。',
          deviceEffectVerified: false, upstreamCalls: callsOf(context),
        }
      },
      async submitCommand(value: Prepared, config: Config, context: Context): Promise<Submitted> {
        const state = stateOf(context)
        if (value.stop !== 'apply') throw new Error('只有apply分支可调用模拟指令写入工具')
        if (state.submissionAttempted) throw new Error('本次运行已尝试模拟指令写入，不重复调用')
        state.submissionAttempted = true
        const request = requestOf(value.request)
        const receipt = await sourceCall(soc, config, context, 'sendCommand', request)
        return { ...value, request, receipt }
      },
      applyResult(value: Submitted, _config: Config, context: Context) {
        const state = stateOf(context)
        if (value.stop !== 'apply' || !state.submissionAttempted || state.upstreamCalls.filter(call => call.operationKey === 'sendCommand').length !== 1) {
          throw new Error('缺少本次运行的一次模拟指令写入调用')
        }
        return {
          source: 'mock-service', simulated: true, sideEffect: false, stop: 'apply', stage: 'submitted', submitted: true,
          request: requestOf(value.request), commandName: value.commandName,
          message: '模拟指令工具已返回；设备效果尚未独立核对。',
          deviceEffectVerified: false, upstreamReceipt: value.receipt, upstreamCalls: callsOf(context),
        }
      },
    },
  }
}
