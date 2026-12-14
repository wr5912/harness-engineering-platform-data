import { createHash } from 'node:crypto'
import { dependencyError } from '@hep-extension/report-document'
import { fromJSONSchema } from 'zod'
type Dispatch = (request: Record<string, any>, signal?: AbortSignal) => Promise<{ status: number; value: any }>

function toolArguments(tool: any, operation: string, args: Record<string, any>) {
  const properties = tool.inputSchema?.properties ?? {}, body = properties.body
  if (!body || Object.hasOwn(args, 'body')) return args
  const parameters = Object.keys(properties).filter(key => key !== 'body')
  if (!parameters.length) return { body: body.properties?.arguments ? { arguments: args } : args }
  if (Object.keys(args).some(key => !parameters.includes(key))) {
    throw new Error(`操作 ${operation} 需要显式 body，并保留路径与查询参数`)
  }
  return args
}

function operationProjections(value: any, operation: string) {
  // 资料和工具可能投影同一 GET，保留全部可核合同和实际调用的优先顺序。
  return [value?.tools, value?.resources?.resources, value?.resourceTemplates?.resourceTemplates]
    .flatMap(entries => Array.isArray(entries) ? entries.filter(entry => entry?.name === operation) : [])
}

export function createSoc(dispatch: Dispatch, servers: () => any[]) {
  const catalogs = new Map<string, { identity: string; promise: Promise<any> }>()
  const fingerprint = (connection: string) => {
    const server = servers().find(item => item.id === connection && item.enabled !== false)
    if (!server?.specUrl) throw new Error(`所需 OpenAPI 连接未登记：${connection}`)
    return createHash('sha256').update(JSON.stringify(server)).digest('hex')
  }
  const discover = (connection: string, operation: string, identity: string, signal: AbortSignal) => {
    const cached = catalogs.get(connection)
    if (cached?.identity === identity) return cached.promise
    const promise = dispatch({ action: 'test', serverId: connection }, signal).then(reply => {
      if (reply.status >= 400 || !Array.isArray(reply.value?.tools)) {
        throw dependencyError('discovery', {
          connection,
          operation,
          status: reply.status,
          detail: reply.value?.error ?? reply.value?.message ?? '发现回执缺少 tools 数组',
          receipt: reply.value,
        })
      }
      return reply.value
    }, error => {
      signal.throwIfAborted()
      throw dependencyError('discovery', { connection, operation, detail: error?.message ?? '发现请求失败，未提供错误消息', cause: error })
    })
    const catalog = { identity, promise }
    catalogs.set(connection, catalog)
    promise.catch(() => { if (catalogs.get(connection) === catalog) catalogs.delete(connection) })
    return promise
  }
  const invoke = async (connection: string, operation: string, args: Record<string, any>, signal: AbortSignal, expected?: string, timeoutMs = 30_000) => {
    signal.throwIfAborted()
    const identity = fingerprint(connection)
    if (expected && identity !== expected) throw new Error('连接配置已变化，请重新提交；本次不会切换目标')
    const server = servers().find(item => item.id === connection && item.enabled !== false)
    if (!server?.specUrl) throw new Error(`所需 OpenAPI 连接未登记：${connection}`)
    const discovered = await discover(connection, operation, identity, signal)
    const tool = discovered.tools.find((item: any) => item.name === operation)
    const resource = discovered.resources?.resources?.find((item: any) => item.name === operation)
    const template = discovered.resourceTemplates?.resourceTemplates?.find((item: any) => item.name === operation)
    if (!tool && !resource && !template) throw dependencyError('discovery', {
      connection,
      operation,
      detail: `连接已返回目录，但未暴露所需操作：${operation}`,
    })
    if (fingerprint(connection) !== identity) throw new Error('连接目标已变化，请重新提交')
    const request = tool ? { action: 'callTool', toolName: operation,
      arguments: toolArguments(tool, operation, args) }
      : template ? { action: 'readResource', uriTemplate: template.uriTemplate, arguments: args }
        : { action: 'readResource', uri: resource.uri }
    const reply = await dispatch({ ...request, serverId: connection, timeoutMs }, signal)
    if (reply.status >= 400) throw dependencyError('invocation', {
      connection,
      operation,
      status: reply.status,
      detail: reply.value?.error ?? reply.value?.message ?? `上游返回 HTTP ${reply.status}，未提供可展示的错误详情`,
      receipt: reply.value,
    })
    return reply.value
  }
  const catalog = async (connection: string, operations: readonly string[], signal: AbortSignal, expected: string) => {
    signal.throwIfAborted()
    if (fingerprint(connection) !== expected) throw new Error('读取操作目录前来源已变化')
    const reply = await dispatch({ action: 'test', serverId: connection }, signal)
    signal.throwIfAborted()
    if (reply.status >= 400 || fingerprint(connection) !== expected || !Array.isArray(reply.value?.tools)) {
      throw new Error('当前来源的操作目录不可核验')
    }
    return operations.flatMap(operation => operationProjections(reply.value, operation))
  }
  const describe = async (connection: string, operation: string, signal: AbortSignal) => {
    const expected = fingerprint(connection)
    const [selected] = await catalog(connection, [operation], signal, expected)
    if (!selected?.inputSchema || selected.httpOperation?.method !== 'GET') throw new Error('当前目录未核实该操作为GET只读能力；分组标签不授权')
    return { inputSchema: selected.inputSchema, readonly: true, operation, connection, fingerprint: expected }
  }
  return Object.assign(invoke, { fingerprint, describe, catalog, validateSchema: (schema: any, args: any) => fromJSONSchema(schema).safeParse(args).success })
}
