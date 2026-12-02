import { inferFrozen } from '@hep-extension/threat-frozen-inference'

type Value = Record<string, any>
type Route = { provider: string; model: string; reasoningEffort?: string }
type Dispatch = (request: Value, signal?: AbortSignal) => Promise<{ status: number; value: Value }>
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 240

function checkedRoute(value: Value | undefined): Route {
  if (!text(value?.provider) || !text(value?.model) || value.reasoningEffort !== undefined && !text(value.reasoningEffort)) {
    throw new Error('未核实威胁研判的原生模型配置；未认领事件')
  }
  return { provider: value.provider, model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }) }
}
function catalogEntries(value: Value): Value[] {
  return [value.tools, value.resources?.resources, value.resourceTemplates?.resourceTemplates]
    .flatMap(entries => Array.isArray(entries) ? entries : [])
}

/** 只接入原生连接目录和原封不动的两条研判消息，不提供可向模型开放的推理工具。 */
export function threatCompositionAdapter(dispatch: Dispatch, fingerprint: (connection: string) => string, llm: any) {
  return {
    async threatCatalog(connection: string, signal: AbortSignal, expected: string) {
      signal.throwIfAborted()
      if (fingerprint(connection) !== expected) throw new Error('研判来源在发现前发生变化')
      const reply = await dispatch({ action: 'test', serverId: connection }, signal)
      signal.throwIfAborted()
      if (reply.status >= 400 || fingerprint(connection) !== expected || !Array.isArray(reply.value?.tools)) {
        throw new Error(`未能核对研判来源的操作目录：${connection}`)
      }
      return catalogEntries(reply.value)
    },
    async threatModelRoute(options: Value | undefined, signal: AbortSignal) {
      signal.throwIfAborted()
      // 原业务实例可能采用会话模型或单独覆盖；部署前把核实的同一路由显式绑定，不读取管理模型默认值。
      const route = checkedRoute(options)
      // 只解析路由与推理档位，不请求模型生成，也不发送案件证据。
      let prepared
      try { prepared = await llm.prepareCall({ ...route, temperature: 0.1 }, signal) }
      catch { signal.throwIfAborted(); throw new Error('同一研判模型未在当前服务登记；未认领事件') }
      signal.throwIfAborted()
      if (typeof prepared?.stream !== 'function' || prepared.config?.provider !== route.provider || prepared.config?.model !== route.model
        || route.reasoningEffort !== undefined && prepared.config.reasoningEffort !== route.reasoningEffort) {
        throw new Error('同一研判模型未在当前服务登记；未认领事件')
      }
      return checkedRoute(prepared.config)
    },
    async inferThreatFrozen(route: Route, payload: Value, signal: AbortSignal) {
      if (!Array.isArray(payload?.messages) || payload.messages.length !== 2
        || payload.messages.some((entry: any) => typeof entry?.content !== 'string')
        || payload.model !== route.model || payload.tools !== undefined
        || !Number.isFinite(payload.temperature) || payload.temperature < 0 || payload.temperature > 1) throw new Error('冻结的研判模型请求无效')
      signal.throwIfAborted()
      return inferFrozen({ llm }, checkedRoute(route), payload, signal)
    },
  }
}
