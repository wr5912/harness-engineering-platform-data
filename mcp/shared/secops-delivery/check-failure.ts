// 只接住单次查询返回前的通信失败。不能把取消、鉴权、存证或代码错误写成 SOC 无记录。
export function recordCheckFailure(context: any, check: string, error: any, store: Function) {
  context.signal.throwIfAborted()
  const code = error?.code ?? error?.cause?.code ?? error?.name
  if (check === 'identity' || error?.persistenceFailure || error?.name === 'ProgressFailure'
      || error?.name === 'AbortError' || error?.status || error?.response
      || !['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'ReadError'].includes(code)) throw error
  const message = code === 'ETIMEDOUT' ? '这项查询超时，未返回结果。' : '这项查询的连接中断，未返回完整结果。'
  store(context, check, 'unknown', {
    message, check_failure: code, gaps: [{status: 'unknown', reason: message}],
  })
  return {status: 'failed', complete: false, message}
}
