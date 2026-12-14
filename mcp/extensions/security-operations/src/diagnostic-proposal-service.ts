type Model = { provider: string; model: string; reasoningEffort?: string }

function proposalFailure(failure?: { code?: string; message?: unknown }) {
  const code = failure?.code ? `（${failure.code}）` : ''
  const detail = failure?.message ? `：${String(failure.message).slice(0, 240)}` : ''
  return new Error(`诊断提议模型未正常完成${code}${detail}`)
}

export function diagnosticProposalService(llm: any, defaultModel: () => Model, prompt: string) {
  return async (input: any, signal: AbortSignal) => {
    const route = defaultModel()
    if (!route?.provider || !route.model) throw new Error('平台诊断提议模型未配置')
    const prepared = await llm.prepareCall(route, signal)
    const messages = [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(input) }] }]
    let text = '', finished = false
    for await (const chunk of prepared.stream({ ...prepared.config, system: prompt, messages, signal })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type !== 'finish') continue
      if (chunk.reason?.kind !== 'stop') throw proposalFailure(chunk.reason?.failure)
      finished = true
    }
    if (!finished) throw new Error('诊断提议执行未知；不自动重发')
    return { proposal: JSON.parse(text), model: route }
  }
}
