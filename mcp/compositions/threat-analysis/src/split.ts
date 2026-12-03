import { createHash } from 'node:crypto'
import { admitReport, assertAdapter, connection, dependency, freezeOperations, incidentId, projectResult, runId } from './index.ts'
import type { Context, Incident, Soc } from './index.ts'
import { aliases } from './soc.ts'
import { algorithmSource, openWorkspace, startWorker } from './worker.ts'

const evidenceSource = 'threat-evidence'
const snapshotId = 'threat-evidence-snapshot'
// 允许先前发布的取证版本完成已认领案件。
const previousEvidenceAlgorithm = '1b84c40f966994163dceb4bf8f7939ff7f133003ca5d63204da2073681fcaa32'
const factSources = ['graph', 'edr_detail', 'asset', 'threat_intel', 'history']
const json = { type: 'object', additionalProperties: true }
const outputSchema = {
  type: 'object', required: ['run_id', 'status'],
  properties: { run_id: runId, status: { type: 'string' } }, additionalProperties: true,
}
type Value = Record<string, any>
type SplitContext = Context & {
  sessionScoped?: true
  inputArtifact?(compositionId: string, artifactId: string): { body: string }
  once?(key: string, call: () => Promise<unknown>): Promise<{ runId?: string; state: string; result?: unknown }>
}
type SplitState = Context['shared'] & { evidence?: Value }
type Case = {
  incident: Incident
  snapshot?: Value
  outcome?: Value
  finished?: Value
  worker?: ReturnType<typeof startWorker>
  close?: () => Promise<void>
  stageContext: SplitContext
}

function common(soc: Soc) {
  return {
    responseMode: 'complete' as const,
    outputSchema,
    connections: (config: Value) => aliases.map(alias => connection(config, alias)),
    async prepare(_input: Value, config: Value, signal: AbortSignal, context?: Pick<Context, 'call'>) {
      assertAdapter(soc)
      return { ...await freezeOperations(soc, config, signal, context), threat_artifacts: new Map() }
    },
  }
}

function caseStore(soc: Soc, readConcurrency = 1) {
  const cases = new WeakMap<SplitState, Case>()
  return {
    async open(incident: Incident, config: Value, context: SplitContext, details: Pick<Case, 'snapshot' | 'outcome'> = {}) {
      if (cases.has(context.shared)) throw new Error('本次运行已装载案内状态')
      assertAdapter(soc)
      const state: Case = { ...details, incident, stageContext: context }
      cases.set(context.shared, state)
      const workspace = await openWorkspace()
      let closing: Promise<void> | undefined
      const onAbort = () => { void close().catch(() => undefined) }
      const dispose = async () => {
        context.signal.removeEventListener('abort', onAbort)
        try { await state.worker?.close() } finally { await workspace.close() }
      }
      const close = () => closing ??= dispose()
      state.close = close
      context.signal.addEventListener('abort', onAbort, { once: true })
      try {
        state.worker = startWorker(workspace.root, incident, '', context.signal, (kind, payload, timeout, signal) => {
          if (kind !== 'soc') throw new Error('模型只能由安全运营智能体调用')
          return dependency(soc, kind, payload, timeout, incident, config, state.stageContext, signal)
        }, readConcurrency)
      } catch (error) {
        await close()
        throw error
      }
      return state
    },
    get(context: SplitContext) {
      const state = cases.get(context.shared)
      if (!state) throw new Error('缺少本次运行的案内状态')
      state.stageContext = context
      return state
    },
  }
}

function receipt(phase: string, context: SplitContext, incident?: Incident) {
  context.progress({ status: 'completed', incident_id: incident?.incident_id, result: { phase } })
  return { phase }
}

export function prepareEvidence(soc: Soc, readConcurrency = 2) {
  const cases = caseStore(soc, readConcurrency)
  function info(incident: Incident) {
    return { run_id: incident.run_id, incident_id: incident.incident_id, claim_status: incident.claim_status ?? 'unknown' }
  }

  async function collectStage(state: Case, phase: string, context: SplitContext) {
    const { incident } = state
    try {
      const step = await state.worker!.step(phase)
      if (step.identity?.incident_id !== incident.incident_id || step.identity?.run_id !== incident.run_id
          || (incident.judgement_id && step.identity.judgement_id !== incident.judgement_id)) {
        throw new Error('案内回执身份不符')
      }
      incident.phase = step.phase
      incident.claim_status = step.claim_status
      incident.judgement_id = step.identity.judgement_id
      return receipt(phase === 'basic' && step.phase === 'write' ? 'freeze' : step.phase, context, incident)
    } catch {
      context.signal.throwIfAborted()
      incident.phase = incident.judgement_id ? 'evidence_failed' : 'claim_unknown'
      return receipt(incident.judgement_id ? 'freeze' : 'finish', context, incident)
    }
  }

  return {
    ...common(soc),
    inputSchema: { type: 'object', required: ['incident_id'], additionalProperties: false, properties: { incident_id: incidentId } },
    components: {
      async claim(input: Value, config: Value, context: SplitContext) {
        if (!context.sessionScoped) throw new Error('准备研判证据需要实例原生会话')
        const incident: Incident = { incident_id: input.incident_id, run_id: context.runId, phase: 'claim', writes: new Set() }
        return collectStage(await cases.open(incident, config, context), 'claim', context)
      },
      basic(_input: Value, _config: Value, context: SplitContext) {
        return collectStage(cases.get(context), 'basic', context)
      },
      enrich(_input: Value, _config: Value, context: SplitContext) {
        return collectStage(cases.get(context), 'enrich', context)
      },
      async finishUnclaimed(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident } = state
        try {
          const result = incident.phase === 'finish' ? (await state.worker!.step('finish')).result : {}
          const status = incident.claim_status === 'rejected' ? 'rejected' : 'unknown'
          receipt(status, context, incident)
          return { ...result, ...info(incident), status }
        } finally { await state.close?.() }
      },
      async freeze(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident } = state
        let snapshot: Value
        try {
          snapshot = await state.worker!.step('freeze')
        } catch {
          context.signal.throwIfAborted()
          snapshot = { route: 'failure', files: {}, run: { incident_id: incident.incident_id, run_id: incident.run_id,
            judgement_id: incident.judgement_id, schema_version: '1.0', model: null, llm_invoked: false,
            report_revision: 1, status: 'evidence_failed', error_type: 'FrozenEvidenceUnavailable' } }
        } finally { await state.close?.() }
        if (snapshot.run?.incident_id !== incident.incident_id || snapshot.run?.run_id !== incident.run_id
            || snapshot.run?.judgement_id !== incident.judgement_id) throw new Error('冻结记录与本案身份不符')
        const frozen = snapshot.files['five-source-output.json']
        const evidence = frozen && JSON.parse(frozen)
        if (evidence && evidence.unified_event_id !== incident.incident_id) throw new Error('冻结五源的事件身份不符')
        const references = evidence ? evidenceReferences(evidence.enriched_context) : []
        if (references.length) snapshot.references = references.map(({ ref, source, field }) => ({ ref, source, field }))
        const shared = context.shared as SplitState
        const body = JSON.stringify({ ...snapshot, contract: 1, algorithm: algorithmSource.sha256, fingerprints: shared.fingerprints })
        shared.evidence = { id: snapshotId, filename: 'threat-evidence.json', contentType: 'application/json', internal: true, body }
        receipt(snapshot.route, context, incident)
        return { ...info(incident), status: snapshot.route, judgement_id: incident.judgement_id,
          ...(evidence ? { evidence, evidence_references: references, evidence_sha256: snapshot.run.input_sha256,
            low_confidence_threshold: snapshot.threshold } : {}),
          ...(snapshot.route === 'fast' ? { verdict: snapshot.run.result.verdict } : {}),
          ...(snapshot.route === 'failure' ? { error_code: snapshot.run.error_type ?? 'EvidenceUnavailable' } : {}) }
      },
    },
    artifacts(_result: Value, context?: { shared: SplitState }) {
      return context?.shared.evidence ? [context.shared.evidence] : []
    },
  }
}

const choice = (kind: string, required: string[] = [], properties: Value = {}) => ({
  type: 'object', additionalProperties: false,
  required: ['kind', ...required], properties: { kind: { type: 'string', const: kind }, ...properties },
})
const evidenceDigest = { type: 'string', pattern: '^[a-f0-9]{64}$' }
const failureReason = { type: 'string', enum: ['EvidenceUnavailable', 'ModelUnavailable', 'NoValidJudgement'] }

export function evidenceReferences(evidence: Value | undefined) {
  const references: Array<{ ref: string; source: string; field: string; preview: string | number | boolean }> = []
  for (const source of factSources) {
    const first = references.length
    function collect(value: unknown, path: string, depth: number) {
      if (references.length - first >= 10 || depth > 12 || path.length > 240) return
      if (typeof value === 'boolean' || typeof value === 'number' || (typeof value === 'string' && value.trim())) {
        if (path) references.push({ ref: `R${String(references.length + 1).padStart(3, '0')}`, source,
          field: path, preview: typeof value === 'string' && value.length > 120 ? value.slice(0, 120) + '…' : value })
      } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          if (references.length - first >= 10) break
          if (!key || /[.\[\]]/.test(key) || /^(?:entity_ref|node_id|activity_id|event_type|rule_id|rule_name)$/i.test(key)) continue
          if (Array.isArray(value) && !path) continue
          collect(item, Array.isArray(value) ? `${path}[${key}]` : path ? `${path}.${key}` : key, depth + 1)
        }
      }
    }
    collect(evidence?.[source], '', 0)
  }
  return references
}

export function restoreEvidenceValues(snapshot: Value, outcome: Value) {
  if (snapshot.route !== 'full' || outcome.kind !== 'result') return
  const frozen = JSON.parse(snapshot.files['five-source-output.json'])
  const evidence = frozen.enriched_context
  const judgement = outcome.judgement
  if (!Object.hasOwn(judgement, 'unified_event_id')) judgement.unified_event_id = frozen.unified_event_id
  if (judgement.primary_claim && !Object.hasOwn(judgement.primary_claim, 'type'))
    judgement.primary_claim.type = frozen.event_snapshot?.judgement_target?.claim_type
  const { key_claims, counter_evidence } = judgement
  const index = new Map<string, Value>(snapshot.references?.map((row: Value) => [row.ref, row]) ?? [])
  const refs = [
    ...(Array.isArray(key_claims) ? key_claims.flatMap(claim => Array.isArray(claim?.evidence) ? claim.evidence : []) : []),
    ...(Array.isArray(counter_evidence) ? counter_evidence : []),
  ]
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object') continue
    if (Object.hasOwn(ref, 'ref')) {
      const saved = index.get(ref.ref)
      if (!saved || ['source', 'field', 'value'].some(key => Object.hasOwn(ref, key)))
        throw new Error('证据编号未在本次取证登记，或与原字段引用混用')
      ref.source = saved.source
      ref.field = saved.field
      delete ref.ref
    }
    if (Object.hasOwn(ref, 'value')) continue
    const { source, field } = ref
    if (!factSources.includes(source) ||
        typeof field !== 'string' || !/^[^.\[\]]+(?:\.[^.\[\]]+|\[\d+\])*$/.test(field)) continue
    let value = evidence?.[source]
    for (const [, key, index] of field.matchAll(/([^.\[\]]+)|\[(\d+)\]/g)) {
      const part = index ?? key
      if (!value || typeof value !== 'object' || (Array.isArray(value) ? !/^\d+$/.test(part) : index !== undefined)) {
        value = undefined
        break
      }
      const property = Array.isArray(value) ? Number(part) : part
      value = Object.hasOwn(value, property) ? value[property] : undefined
    }
    if (value !== undefined) ref.value = value
  }
}

export function submitJudgement(soc: Soc) {
  const cases = caseStore(soc)
  function info(context: SplitContext, state: Case) {
    return { run_id: context.runId, incident_id: state.incident.incident_id, prepare_run_id: state.incident.run_id }
  }

  return {
    ...common(soc),
    inputSchema: { type: 'object', additionalProperties: false, required: ['run_id', 'outcome'], properties: {
      run_id: runId,
      outcome: {
        type: 'object',
        description: 'JSON 对象。result 提交同次证据指纹和研判，优先引用取证回执的 ref；也可填 source 和 field，原值由编排读取。fast 使用名单结论，failure 填写失败原因。',
        properties: { kind: { type: 'string', enum: ['result', 'fast', 'failure'] }, evidence_sha256: evidenceDigest,
          judgement: json, suggestions: json, reason: failureReason },
        required: ['kind'],
        oneOf: [
          choice('fast'),
          choice('result', ['evidence_sha256', 'judgement'], { evidence_sha256: evidenceDigest, judgement: json, suggestions: json }),
          choice('failure', ['reason'], { reason: failureReason }),
        ],
      },
    } },
    components: {
      async loadSnapshot(input: Value, config: Value, context: SplitContext) {
        if (!context.inputArtifact || !context.once) throw new Error('提交研判需要原取证会话权限')
        const snapshot = JSON.parse(context.inputArtifact(evidenceSource, snapshotId).body)
        if (snapshot.contract !== 1 || ![algorithmSource.sha256, previousEvidenceAlgorithm].includes(snapshot.algorithm) ||
          snapshot.run?.run_id !== input.run_id ||
          !snapshot.run.judgement_id || aliases.some(alias => {
            const id = connection(config, alias)
            return snapshot.fingerprints[id] !== context.shared.fingerprints[id]
          })) throw new Error('冻结证据、算法或 SOC 来源不匹配，请核对原运行')
        if (input.outcome.kind === 'result' && input.outcome.evidence_sha256 !== snapshot.run.input_sha256) {
          throw new Error('研判结果引用的证据指纹与原运行不符')
        }
        const incident: Incident = { ...snapshot.run, phase: 'write', claim_status: 'claimed', writes: new Set() }
        await cases.open(incident, config, context, { snapshot, outcome: input.outcome })
        return receipt('snapshot_loaded', context, incident)
      },
      async validate(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, snapshot, outcome } = state
        try {
          restoreEvidenceValues(snapshot!, outcome!)
        } catch (error) {
          await state.close?.()
          return { ...receipt('invalid', context, incident), error: error instanceof Error ? error.message : '请核对本案证据引用' }
        }
        const validation = await state.worker!.step('restore', { snapshot, outcome })
        if (validation.error || validation.phase !== 'write') {
          await state.close?.()
          return { ...receipt('invalid', context, incident), error: validation.error ?? '请核对本案输出' }
        }
        return receipt('write', context, incident)
      },
      finishInvalid(input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context)
        receipt('validation_failed', context, state.incident)
        return { ...info(context, state), status: 'validation_failed', complete: false, error: input.error }
      },
      async write(_input: Value, config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, snapshot } = state
        const key = createHash('sha256').update(JSON.stringify([snapshot!.fingerprints[connection(config, 'correlate')], incident.judgement_id])).digest('hex')
        const once = await context.once!(key, async () => {
          const wrote = await state.worker!.step('write')
          if (wrote.phase !== 'finish' || wrote.identity?.judgement_id !== incident.judgement_id) throw new Error('终态回执身份不符')
          const done = await state.worker!.step('finish')
          if (done.phase !== 'done' || done.result?.run_id !== incident.run_id || done.result?.incident_id !== incident.incident_id) {
            throw new Error('交付回执身份不符')
          }
          state.finished = done
          return done.result.delivery?.storage?.summary?.status
        })
        await state.close?.()
        if (state.finished) {
          const storage = state.finished.result.delivery?.storage?.summary?.status
          return { ...receipt('deliver', context, incident), storage }
        }
        const status = once.state === 'responded' && once.result === 'saved' ? 'duplicate' : 'unknown'
        return { ...receipt('prior', context, incident), status, ...(once.runId ? { original_run_id: once.runId } : {}) }
      },
      finishPrior(input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context)
        receipt(input.status, context, state.incident)
        return { ...info(context, state), status: input.status, complete: false,
          ...(input.original_run_id ? { original_run_id: input.original_run_id } : {}) }
      },
      deliver(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, finished } = state
        const verdict = finished!.result
        admitReport(incident, verdict, finished!.report_html, context.shared)
        const write = verdict.delivery?.storage?.summary?.status
        const complete = verdict.status === 'completed' && verdict.validation?.status !== 'failed' && write === 'saved' && !!verdict.report
        const status = complete ? 'completed' : write === 'unknown' ? 'unknown' : verdict.status === 'completed' ? 'partial' : 'failed'
        receipt(status, context, incident)
        return { ...info(context, state), status, complete,
          counts: { total: 1, completed: Number(complete), unknown: Number(status === 'unknown') },
          summary: { text: '以本案校验、SOC 回写状态及报告为准。' },
          results: [projectResult(verdict)], source: algorithmSource }
      },
    },
    artifacts(_result: Value, context?: { shared: SplitState }) {
      return context ? [...context.shared.threat_artifacts.values()] : []
    },
  }
}
