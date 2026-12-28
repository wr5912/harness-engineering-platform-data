type Value = Record<string, any>
type Dispatch = (request: any, signal?: AbortSignal) => Promise<{ status: number; value: Value }>

function catalogEntries(value: Value): Value[] {
  return [value.tools, value.resources?.resources, value.resourceTemplates?.resourceTemplates]
    .flatMap(entries => Array.isArray(entries) ? entries : [])
}

export function threatCompositionAdapter(dispatch: Dispatch, fingerprint: (connection: string) => string) {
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
  }
}
