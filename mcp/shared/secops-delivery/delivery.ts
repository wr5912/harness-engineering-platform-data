// 每份冻结包在本次运行中独立创建。重送回调只能取得原 Promise，不能再次发起查询或探测。
type Handler = (value: any, config: any, context: any) => unknown
export function withDelivery<T extends {components: Record<string, Handler>}>(result: T) {
  const runs = new WeakMap<object, { replies: Map<string, Promise<unknown> | null>, ready: string[] }>()
  function deliver(input: any, config: any, context: any) {
    const name = input?.method
    if (name === 'deliver' || typeof name !== 'string' || !Object.hasOwn(result.components, name)) throw new Error('未登记的检查')
    const fn = result.components[name]
    context.signal.throwIfAborted()
    if (!/^[a-f0-9]{32}$/.test(input?.deliveryId ?? '')) throw new Error('检查回执编号无效')
    let state = runs.get(context.shared)
    if (!state) runs.set(context.shared, state = { replies: new Map(), ready: [] })
    const { replies: attempts, ready } = state
    const key = JSON.stringify([context.runId, context.nodeId, name, input.deliveryId])
    const saved = attempts.get(key)
    if (saved === null) throw new Error('原检查已执行，回执已释放，不能重复执行')
    if (saved) return saved
    const pending = Promise.resolve().then(() => fn(input.value, config, context))
    attempts.set(key, pending)
    // 仅保留最近回执。释放大对象后仍保留编号，迟到的重复请求也不能重新执行。
    const release = () => {
      ready.push(key)
      if (ready.length > 32) attempts.set(ready.shift()!, null)
    }
    pending.then(release, release)
    return pending
  }
  Object.assign(result.components, {deliver})
  return result
}
