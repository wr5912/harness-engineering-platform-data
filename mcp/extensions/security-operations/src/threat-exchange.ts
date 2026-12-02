import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import type { CompositionExtension } from '@harness-platform/mcp/extension'

type Value = Record<string, any>
type Request = { id: string; incident_id: string; incident_run_id: string; input_sha256: string;
  phase: 'infer' | 'rules'; messages: Value[]; temperature: number }
type Exchange = { owner: string; pending: Map<string, { request: Request; submit: (output?: Value) => void }> }
const agent = 'security-operations-expert'
const runPattern = /^run-[a-f0-9-]{36}$/
const occurrencePattern = /^schedule-[a-f0-9]{64}$/
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= max
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function createThreatExchange() {
  const scope = new AsyncLocalStorage<Exchange>()
  const active = new Map<string, Exchange>()

  const exchangeWorkflow: NonNullable<CompositionExtension['exchangeWorkflow']> = async (raw, context, signal, start, inspect) => {
    const { sessionId, instanceId, agentId, runtimeGeneration, workspaceId } = context.scope
    if (agentId !== agent || !sessionId || !instanceId || !runtimeGeneration) throw new Error('缺少本业务智能体的运行会话')
    const owner = JSON.stringify([workspaceId, instanceId, runtimeGeneration, sessionId, context.subject.id, context.subject.identitySource])
    const value = raw as Value
    if (!value || Array.isArray(value)) throw new Error('研判交接参数无效')
    signal.throwIfAborted()
    if (value.action === 'start') {
      const scheduled = value.occurrence !== undefined
      if (scheduled && !occurrencePattern.test(value.occurrence)) throw new Error('到期投递标识无效')
      if (!scheduled && !/^[a-f0-9-]{36}$/.test(value.admission ?? '')) throw new Error('会话调用标识无效')
      if (active.size >= 128) throw new Error('研判交接已满；未认领事件')
      const entry: Exchange = { owner, pending: new Map() }
      const receipt = await scope.run(entry, () => start({
        compositionId: scheduled ? 'threat-analysis-pending' : 'threat-analysis',
        toolName: scheduled ? 'analyze_pending_threat_incidents' : 'analyze_threat_incident',
        input: scheduled ? { batch_size: 1 } : value.input,
        execution: { execution_id: scheduled ? `schedule-${digest(JSON.stringify([workspaceId, instanceId, value.occurrence]))}`
          : `threat-${digest(JSON.stringify([owner, value.admission]))}` },
      }, config => config.options?.reasoning === 'business-agent'))
      const runId = receipt?.result?.run_id
      if (receipt?.ok !== true || !runPattern.test(runId ?? '')) throw new Error('研判受理回执不完整')
      if (!active.has(runId)) {
        active.set(runId, entry)
        const expiry = setTimeout(() => { if (active.get(runId) === entry) active.delete(runId) }, 45 * 60_000)
        expiry.unref()
      }
      return receipt
    }
    const runId = value.run_id
    const entry = active.get(runId)
    if (!entry || entry.owner !== owner) throw new Error('运行不属于当前业务会话')
    // 同时使用平台原有 Run 访问控制，交接不授予产物访问权。
    const run = inspect(runId)
    if (value.action === 'read') {
      if (!run) throw new Error('原研判运行不可用')
      if (!['accepted', 'queued', 'running'].includes(run.status)) return run
      return { status: run.status, request: entry.pending.values().next().value?.request }
    }
    const slot = entry.pending.get(value.request_id)
    if (value.action !== 'submit' || !slot || value.request_id !== slot.request.id ||
      value.incident_id !== slot.request.incident_id || value.incident_run_id !== slot.request.incident_run_id ||
      value.input_sha256 !== slot.request.input_sha256) throw new Error('研判结果与待办证据快照不匹配')
    const output = value.output
    if (output?.failed !== true && (!output || !text(output.provider, 128) || !text(output.model, 200) ||
      !text(output.content, 48 * 1024) || !/^[a-f0-9]{64}$/.test(output.prompt_sha256 ?? ''))) throw new Error('业务模型回执无效')
    entry.pending.delete(slot.request.id)
    slot.submit(output.failed === true ? undefined : { model: output.model, business_provider: output.provider, business_prompt_sha256: output.prompt_sha256,
      choices: [{ message: { content: output.content } }] })
    return { status: 'received' }
  }

  function requireThreatReasoner() {
    const entry = scope.getStore()
    if (!entry) throw new Error('没有接入业务智能体研判；未认领事件')
    return entry
  }

  async function askThreatReasoner(entry: Exchange, incident: Value, phase: Request['phase'], payload: Value, signal: AbortSignal) {
    signal.throwIfAborted()
    const messages = payload.messages
    if (!Array.isArray(messages) || messages.length !== 2 || messages[0]?.role !== 'system' || messages[1]?.role !== 'user' ||
      !text(messages[0].content, 256 * 1024) || !text(messages[1].content, 4 * 1024 * 1024)) throw new Error('冻结证据格式无效')
    const input_sha256 = digest(messages[1].content)
    const request = { id: randomUUID(), incident_id: incident.incident_id, incident_run_id: incident.run_id,
      input_sha256, phase, messages: [{ role: 'system', content: phase === 'rules' ? messages[0].content : '' }, messages[1]],
      temperature: payload.temperature }
    return new Promise<Value>((resolve, reject) => {
      const abort = () => {
        entry.pending.delete(request.id)
        reject(signal.reason)
      }
      entry.pending.set(request.id, { request, submit: output => {
        signal.removeEventListener('abort', abort)
        if (output) resolve(output)
        else reject(new Error('业务智能体模型调用未完成'))
      } })
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  return { exchangeWorkflow, requireThreatReasoner, askThreatReasoner }
}
