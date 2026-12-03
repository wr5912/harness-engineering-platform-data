import { createHash } from 'node:crypto'
import { admitReport, assertAdapter, connection, dependency, freezeOperations, incidentId, projectResult, runId } from './operations.ts'
import type { Context, Incident, Soc } from './operations.ts'
import { aliases, claimOperation, operations } from './soc.ts'
import { algorithmSource, openWorkspace, startWorker } from './worker.ts'

const evidenceSource = 'threat-evidence'
const snapshotId = 'threat-evidence-snapshot'
const alertTool = 'ai_soc_detect__get_detect_alert_by_alert_id'
const whitelistTool = 'ai_soc_detect__list_detect_whitelist'
const intelTool = 'ai_soc_correlate__get_correlate_threat_intel'
const assetOperations = operations.filter(op => op.method === 'GET' && op.path?.includes('{assetId}'))
const batchTools = new Set([alertTool, whitelistTool, ...assetOperations.map(op => `ai_soc_${op.alias}__${op.name}`)])
// 允许先前发布的取证版本完成已认领案件。
const previousEvidenceAlgorithms = [
  '1b84c40f966994163dceb4bf8f7939ff7f133003ca5d63204da2073681fcaa32',
  '63d0ef8adfa2911ea7dad98bbfdd650b458653f325ed075e191d2a5f3015fd38',
  '403c3920fb3a14e1ad8ad87cf23e1862a6e690b3af28cb409b35a24beae124a6',
  '44ed0143ab6cd2259e966426c19a1823b76efa5ff787f342b9ee49ed13a9e26e',
  'f97da874677b89de104f98e0d7a0a35a73914f13549f7a38b2fd745e3f57f629',
  '22bcdf4acd4c5fc69f75fc39eae60e852a7adb95f4a6cb2d653bef1d1ef3e1bf',
  '080c16196801d44946380669d4ccc6ece5ea3ddee8dad55910536c5fe1973923',
  'd217ea4a482a331d13816b4f383bc325c6013fd44d799cd18f9c3554cd493499',
  '4a441f1d790397f17d503414d271086c5aa5ac4be1e88c15acce2a030d433fcc',
]
const factSources = ['graph', 'edr_detail', 'asset', 'threat_intel', 'history']
const outputSchema = {
  type: 'object', required: ['run_id', 'status'],
  properties: { run_id: runId, status: { type: 'string' } }, additionalProperties: true,
}
type Value = Record<string, any>
type SplitContext = Context & {
  sessionScoped?: true
  inputArtifact?(compositionId: string, artifactId: string, runId?: string): { body: string }
  once?(key: string, call: () => Promise<unknown>): Promise<{ runId?: string; state: string; result?: unknown }>
}
type SplitState = Context['shared'] & { evidence?: Value; repair?: Value }
type Case = {
  incident: Incident
  snapshot?: Value
  outcome?: Value
  finished?: Value
  refusal?: { code: number; message?: string }
  batch?: Map<string, { payload: Value; reply?: Value | null }>
  worker?: ReturnType<typeof startWorker>
  close?: () => Promise<void>
  stageContext: SplitContext
}

function readKey(payload: Value) {
  return JSON.stringify([payload.resource, payload.tool, payload.args])
}

function planReads(state: Case, requests: Value[]) {
  state.batch = new Map(requests.map(payload => [readKey(payload), { payload }]))
  return [...state.batch.keys()]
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

function caseStore(soc: Soc) {
  const cases = new WeakMap<SplitState, Case>()
  return {
    open(incident: Incident, context: SplitContext, details: Pick<Case, 'snapshot' | 'outcome'> = {}) {
      if (cases.has(context.shared)) throw new Error('本次运行已装载案内状态')
      const state: Case = { ...details, incident, stageContext: context }
      cases.set(context.shared, state)
      return state
    },
    async start(state: Case, config: Value) {
      const { incident, stageContext: context } = state
      assertAdapter(soc)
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
        state.worker = startWorker(workspace.root, incident, context.signal, async (payload, timeout, signal) => {
          if (!['basic', 'enrich'].includes(incident.phase)) throw new Error('仅在本案取证阶段允许读取 SOC')
          if (batchTools.has(payload.tool) || (payload.tool === intelTool && payload.args?.pageNum === 1)) {
            const reply = state.batch?.get(readKey(payload))?.reply
            if (!reply) throw new Error('本案批次没有可核对的读取回执')
            return reply
          }
          return dependency(soc, payload, timeout, incident, config, state.stageContext, signal)
        })
      } catch (error) {
        await close()
        throw error
      }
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

export function prepareEvidence(soc: Soc) {
  const cases = caseStore(soc)
  function info(incident: Incident) {
    return { run_id: incident.run_id, incident_id: incident.incident_id, claim_status: incident.claim_status ?? 'unknown' }
  }

  async function collectStage(state: Case, phase: string, config: Value, context: SplitContext) {
    const { incident } = state
    try {
      if (phase === 'plan_alerts') {
        await cases.start(state, config)
        const bound = await state.worker!.step('bind', { judgement_id: incident.judgement_id })
        if (bound.phase !== 'plan_alerts' || bound.identity?.judgement_id !== incident.judgement_id) throw new Error('案内认领身份不符')
        incident.phase = 'basic'
      }
      const step = await state.worker!.step(phase)
      if (step.identity?.incident_id !== incident.incident_id || step.identity?.run_id !== incident.run_id
          || (incident.judgement_id && step.identity.judgement_id !== incident.judgement_id)) {
        throw new Error('案内回执身份不符')
      }
      incident.phase = step.phase
      if (phase === 'plan_alerts') {
        if (step.phase !== 'basic') return { ...receipt('freeze', context, incident), items: [] }
        const ids: unknown = step.alert_ids
        if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id) ||
            new Set(ids).size !== ids.length) throw new Error('告警批次与本案引用不符')
        const pageSize = step.intel_page_size
        if (!Number.isSafeInteger(pageSize) || pageSize <= 0) throw new Error('情报名单分页大小无效')
        const items = planReads(state, [
          ...ids.map(alertId => ({ resource: 'ai_soc_detect', tool: alertTool, args: { alertId } })),
          { resource: 'ai_soc_detect', tool: whitelistTool, args: {} },
          { resource: 'ai_soc_correlate', tool: intelTool, args: { pageNum: 1, pageSize } },
        ])
        return { ...receipt('basic', context, incident), items }
      }
      if (phase === 'basic' && step.phase === 'enrich') {
        const ids: unknown = step.asset_ids
        if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id))) throw new Error('资产批次与本案引用不符')
        const items = planReads(state, ids.flatMap(assetId => assetOperations.map(({ alias, name }) => ({
          resource: `ai_soc_${alias}`, tool: `ai_soc_${alias}__${name}`, args: { assetId },
        }))))
        return { ...receipt('enrich', context, incident), items }
      }
      return receipt(phase === 'basic' && step.phase === 'write' ? 'freeze' : step.phase, context, incident)
    } catch {
      context.signal.throwIfAborted()
      incident.phase = incident.judgement_id ? 'evidence_failed' : 'claim_unknown'
      return { ...receipt(incident.judgement_id ? 'freeze' : 'finish', context, incident),
        ...(phase === 'plan_alerts' ? { items: [] } : {}) }
    }
  }

  return {
    ...common(soc),
    inputSchema: { type: 'object', required: ['incident_id'], additionalProperties: false, properties: { incident_id: incidentId } },
    components: {
      async claim(input: Value, config: Value, context: SplitContext) {
        if (!context.sessionScoped) throw new Error('准备研判证据需要实例原生会话')
        const incident: Incident = { incident_id: input.incident_id, run_id: context.runId, phase: 'claim', writes: new Set() }
        const state = cases.open(incident, context)
        assertAdapter(soc)
        try {
          const reply = await dependency(soc, { resource: 'ai_soc_correlate', tool: `ai_soc_correlate__${claimOperation}`,
            args: { incidentId: incident.incident_id } }, 30, incident, config, context)
          const body = reply.status === 'success' ? reply.result?.data : undefined
          const judgement = body?.judgementId
          if (typeof judgement === 'string' && judgement.trim() && [...judgement].length <= 160
            && ![...judgement].some(char => char.charCodeAt(0) < 32 || char === '/' || char === '\\')
            && (!Object.hasOwn(body, 'incidentId') || body.incidentId === incident.incident_id)) {
            incident.judgement_id = judgement
            incident.claim_status = 'claimed'
            return receipt('basic', context, incident)
          }
          if (reply.status === 'error' && reply.result?.code) {
            state.refusal = { code: reply.result.code, message: reply.result.msg }
            incident.claim_status = 'rejected'
          }
        } catch { context.signal.throwIfAborted() }
        incident.phase = 'finish'
        return receipt('finish', context, incident)
      },
      planAlerts(_input: Value, config: Value, context: SplitContext) {
        return collectStage(cases.get(context), 'plan_alerts', config, context)
      },
      async readBatch(input: Value, config: Value, context: SplitContext) {
        const { incident, batch } = cases.get(context)
        const read = batch?.get(input.item)
        if (!['basic', 'enrich'].includes(incident.phase) || !read || read.reply !== undefined) {
          throw new Error('读取不属于本案批次')
        }
        read.reply = null
        const started = performance.now()
        assertAdapter(soc)
        const reply = await dependency(soc, read.payload, 120, incident, config, context)
        read.reply = { ...reply, _host_latency_ms: Math.round(performance.now() - started) }
        return { status: reply.status }
      },
      basic(_input: Value, config: Value, context: SplitContext) {
        const state = cases.get(context)
        if (state.incident.phase !== 'basic') return receipt('freeze', context, state.incident)
        return collectStage(state, 'basic', config, context)
      },
      enrich(_input: Value, config: Value, context: SplitContext) {
        return collectStage(cases.get(context), 'enrich', config, context)
      },
      finishUnclaimed(_input: Value, _config: Value, context: SplitContext) {
        const { incident, refusal } = cases.get(context)
        const status = refusal ? 'rejected' : 'unknown'
        receipt(status, context, incident)
        let markdown = '认领结果未知，未继续取证或回写。请按本次运行核验，不重新认领。\n'
        if (refusal) {
          const reason = refusal.message?.includes('不可领取')
            ? '该威胁事件的已有研判仍在锁定期，请查看历史研判。' + refusal.message.replace('不可领取', '').replace('T', ' ')
            : [401, 403].includes(refusal.code)
              ? '当前没有该事件的研判权限，请联系管理员核对 SOC 账号。'
              : `该威胁事件无法领取，SOC 错误码 ${refusal.code}。本次未开始取证。`
          markdown = `### 研判未完成\n\n${reason}\n\n运行 ID：${incident.run_id.replaceAll('-', '\\-')}\n`
        }
        return { ...info(incident), status, ...(refusal ? { error_code: refusal.code, skip_pending_candidate: refusal.code === 409 } : {}),
          delivery: { status: 'not_generated', markdown } }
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
          ...(evidence ? { evidence, evidence_references: references, target_references: snapshot.targets ?? [], evidence_sha256: snapshot.run.input_sha256,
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
const failureReason = { type: 'string', enum: ['EvidenceUnavailable', 'ModelUnavailable', 'NoValidJudgement'] }
const text = { type: 'string', minLength: 1, maxLength: 800 }
const score = { type: 'number', minimum: 0, maximum: 1 }
const evidenceRef = { type: 'string', pattern: '^R[0-9]{3}$' }
const list = (items: Value, maxItems: number) => ({ type: 'array', items, maxItems })
const shape = (properties: Value, required = Object.keys(properties)) => ({
  type: 'object', additionalProperties: false, properties, required,
})
const detail = {
  facts: list(shape({ ref: evidenceRef, text }), 8),
  claims: list(shape({ claim: text, refs: { ...list(evidenceRef, 6), minItems: 1 }, weight: score }), 8),
  counter: list(shape({ claim: text, fact: text, ref: evidenceRef }), 8),
  path: list(shape({ description: text, refs: { ...list(evidenceRef, 8), minItems: 1 } }), 8),
  next_steps: list(shape({ technique: text, technique_name: text, description: text }), 3),
  actions: list(shape({ action: text, target_ref: { type: 'string', pattern: '^T[0-9]{3}$' },
    priority: { type: 'string', enum: ['P1', 'P2', 'P3'] }, reason: text }), 2),
  attack_stage: text, technique: text, technique_name: text, uncertainty: text,
  secondary: shape({ type: text, description: text }),
}
const decisionSchema = shape({
  verdict: { type: 'string', enum: ['真实告警', '误报', '可疑'] },
  primary_result: { type: 'string', enum: ['支持', '反驳', '证据不足'] },
  confidence_score: score, summary: text, ...detail,
}, ['verdict', 'primary_result', 'confidence_score', 'summary'])
const repairId = 'threat-judgement-repair'
const suggestions = shape({
  items: list(shape({
    rule_level: { type: 'string', enum: ['检测规则', '关联规则'] },
    suggestion: text, impact_scope: text, evidence_refs: { ...list(text, 6), minItems: 1 },
  }), 2),
  no_suggestion_reason: shape({ kind: { type: 'string', enum: ['data_insufficient', 'no_rule_issue', 'no_safe_adjustment'] }, detail: text }),
}, ['items'])
const outcomes = [
  choice('fast'),
  choice('result_v2', ['decision'], { decision: decisionSchema, suggestions }),
  choice('repair_v2', ['failed_run_id', 'patch'], {
    failed_run_id: runId, patch: { ...shape({
      facts: detail.facts, claims: detail.claims, counter: detail.counter, path: detail.path,
      actions: detail.actions, next_steps: detail.next_steps,
    }, []), minProperties: 1, maxProperties: 1 },
  }),
  choice('failure', ['reason'], { reason: failureReason }),
]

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
  if (snapshot.route !== 'full' || !['result', 'result_v2', 'repair_v2'].includes(outcome.kind)) return
  const frozen = JSON.parse(snapshot.files['five-source-output.json'])
  const evidence = frozen.enriched_context
  const index = new Map<string, Value>(snapshot.references?.map((row: Value) => [row.ref, row]) ?? [])
  if (outcome.kind !== 'result') {
    const decision = outcome.decision
    function factRef(ref: string, field: string) {
      const saved = index.get(ref)
      if (!saved) throw new Error(`${field} 引用的证据编号 ${ref} 未在本次取证登记`)
      return saved
    }
    function reference(ref: string, field: string) {
      const { source, field: path } = factRef(ref, field)
      return { source, field: path }
    }
    const ids = new Map<string, string>()
    const facts = (decision.facts ?? []).map(({ ref, text }: Value, offset: number) => {
      if (ids.has(ref)) throw new Error(`事实重复引用 ${ref}`)
      const id = `F${String(offset + 1).padStart(2, '0')}`
      ids.set(ref, id)
      return { id, fact: text, source: factRef(ref, 'verified_facts').source }
    })
    const path = (decision.path ?? []).map(({ description, refs }: Value) => ({ description, fact_refs: refs.map((ref: string) => {
      if (!ids.has(ref)) throw new Error(`已观察路径引用的 ${ref} 未列入 facts`)
      return ids.get(ref)
    }) }))
    outcome.judgement = {
      verdict: decision.verdict, primary_claim: { result: decision.primary_result }, confidence_score: decision.confidence_score,
      reasoning_summary: decision.summary, verified_facts: facts, uncertainty_notes: decision.uncertainty ?? null,
      secondary_findings: decision.secondary ?? null, attack_stage: decision.attack_stage ?? null,
      technique: decision.technique ?? null, technique_name: decision.technique_name ?? null,
      key_claims: (decision.claims ?? []).map(({ claim, refs, weight }: Value) => ({
        claim, result: '支持', weight, evidence: refs.map((ref: string) => reference(ref, 'key_claims')),
      })),
      counter_evidence: (decision.counter ?? []).map(({ claim, fact, ref }: Value) => ({
        claim, fact, ...reference(ref, 'counter_evidence'),
      })),
      attack_chain_speculation: { current_stage: decision.attack_stage ?? null, observed_path: path,
        possible_next_steps: decision.next_steps ?? [], supporting_evidence: [...new Set(path.flatMap((node: Value) => node.fact_refs))] },
      rule_optimization_suggestions: [],
      recommended_actions: (decision.actions ?? []).map(({ target_ref, ...action }: Value) => {
        const row = snapshot.targets?.find((target: Value) => target.ref === target_ref)
        if (!row) throw new Error(`处置目标编号 ${target_ref} 未在本次取证登记`)
        const { ref, ...target } = row
        return { ...action, target }
      }),
    }
  }
  const judgement = outcome.judgement
  if (!Object.hasOwn(judgement, 'unified_event_id')) judgement.unified_event_id = frozen.unified_event_id
  if (judgement.primary_claim && !Object.hasOwn(judgement.primary_claim, 'type'))
    judgement.primary_claim.type = frozen.event_snapshot?.judgement_target?.claim_type
  const { key_claims, counter_evidence } = judgement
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

  async function storeTerminal(incident: Incident, config: Value, context: SplitContext, tool: string, body: Value) {
    assertAdapter(soc)
    const judgementId = incident.judgement_id
    const response: Value = await dependency(soc, {
      resource: 'ai_soc_correlate', tool, args: { judgementId, body },
    }, 30, incident, config, context)
      .catch(() => {
        context.signal.throwIfAborted()
        return { status: 'error', status_code: null, error_type: 'RuntimeError' }
      })
    const status = response.status === 'success' ? 'saved' : response.status_code ? 'failed' : 'unknown'
    return { judgement_id: judgementId, attempts: 1, status, ...(status === 'saved'
      ? { replayed: (response.result?.data ?? response.result)?.replayed === true }
      : { error_type: response.error_type ?? 'SocWriteError', ...(response.status_code ? { code: response.status_code } : {}) }) }
  }

  async function finishFailure(state: Case, config: Value, context: SplitContext) {
    const { incident, snapshot, outcome } = state
    const status = snapshot!.route === 'full' ? 'model_failed' : 'evidence_failed'
    const reason = outcome!.reason
    const run: Value = { ...snapshot!.run, status, error_type: reason }
    const summary = await storeTerminal(incident, config, context, 'ai_soc_correlate__create_correlate_incident_judgement_fail', {
      runId: incident.run_id, errorType: reason, error: `${status}: ${reason}`, resultJson: run,
      agentName: 'threat-analysis', ...(run.model ? { model: run.model } : {}),
    })
    const message = { saved: '已保存', failed: '保存失败', unknown: '结果未知，待核验' }[summary.status]
    const label = status === 'model_failed' ? '模型调用失败' : '取证失败'
    const markdown = `### 研判未完成\n\n${label}。当前没有可发布的正式结论，未生成正式摘要与报告。\n\n运行 ID：${incident.run_id.replaceAll('-', '\\-')}\n\nSOC 失败状态回写：${message}\n`
    state.finished = { result: { ...run, claim_status: 'claimed', delivery: { status: 'not_generated', markdown, storage: { summary } } } }
    return summary.status
  }

  return {
    ...common(soc),
    inputSchema: { type: 'object', additionalProperties: false, required: ['run_id', 'outcome'], properties: {
      run_id: runId,
      outcome: {
        type: 'object',
        description: 'JSON 对象。result_v2 只提交研判判断和本次冻结编号。repair_v2 使用明确失败的提交 Run，仅修正回执指定字段。fast 使用名单结论，failure 填写失败原因。',
        properties: Object.assign({}, ...outcomes.map(({ properties }) => properties), {
          kind: { type: 'string', enum: outcomes.map(item => item.properties.kind.const) },
        }),
        required: ['kind'],
        oneOf: outcomes,
      },
    } },
    components: {
      async loadSnapshot(input: Value, config: Value, context: SplitContext) {
        if (!context.inputArtifact || !context.once) throw new Error('提交研判需要原取证会话权限')
        const snapshot = JSON.parse(context.inputArtifact(evidenceSource, snapshotId).body)
        if (snapshot.contract !== 1 || ![algorithmSource.sha256, ...previousEvidenceAlgorithms].includes(snapshot.algorithm) ||
          snapshot.run?.run_id !== input.run_id ||
          !snapshot.run.judgement_id || aliases.some(alias => {
            const id = connection(config, alias)
            return snapshot.fingerprints[id] !== context.shared.fingerprints[id]
          })) throw new Error('冻结证据、算法或 SOC 来源不匹配，请核对原运行')
        const outcome = structuredClone(input.outcome)
        if (outcome.kind === 'repair_v2') {
          const saved = JSON.parse(context.inputArtifact('threat-judgement-submit', repairId, outcome.failed_run_id).body)
          if (saved.prepare_run_id !== input.run_id || saved.evidence_sha256 !== snapshot.run.input_sha256
            || Object.keys(outcome.patch).length !== 1 || !Object.hasOwn(outcome.patch, saved.field)) {
            throw new Error('修正参数必须匹配同案原提交及其校验回执')
          }
          const repair = await context.once(`repair:${outcome.failed_run_id}`, async () => true)
          if (repair.state !== 'responded' || repair.runId !== context.runId)
            throw new Error('这次校验失败已受理修正，请回查原提交运行')
          outcome.decision = { ...saved.decision, ...outcome.patch }
          outcome.suggestions = saved.suggestions
        }
        if (outcome.suggestions) outcome.suggestions.incident_id = snapshot.run.incident_id
        const incident: Incident = { ...snapshot.run, phase: 'write', claim_status: 'claimed', writes: new Set() }
        const state = cases.open(incident, context, { snapshot, outcome })
        if (outcome.kind !== 'failure') await cases.start(state, config)
        return receipt('snapshot_loaded', context, incident)
      },
      async validate(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, snapshot, outcome } = state
        if (outcome?.kind === 'failure') {
          if (snapshot?.route === 'full' || snapshot?.route === 'failure') return receipt('write', context, incident)
          return { ...receipt('invalid', context, incident), error: 'snapshot already has a deterministic verdict' }
        }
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
        const state = cases.get(context), { outcome, snapshot } = state
        const field = outcome?.kind === 'result_v2' ? repairField(input.error) : undefined
        if (field) {
          const body = JSON.stringify({ prepare_run_id: state.incident.run_id, evidence_sha256: snapshot!.run.input_sha256,
            field, decision: outcome!.decision, suggestions: outcome!.suggestions })
          const shared = context.shared as SplitState
          shared.repair = { id: repairId, filename: 'threat-judgement-repair.json', contentType: 'application/json', internal: true, body }
        }
        receipt('validation_failed', context, state.incident)
        return { ...info(context, state), status: 'validation_failed', complete: false, error: input.error,
          ...(field ? { repair_field: field } : {}) }
      },
      async write(_input: Value, config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, snapshot } = state
        const key = createHash('sha256').update(JSON.stringify([snapshot!.fingerprints[connection(config, 'correlate')], incident.judgement_id])).digest('hex')
        const once = await context.once!(key, async () => {
          if (state.outcome?.kind === 'failure') return finishFailure(state, config, context)
          const wrote = await state.worker!.step('write')
          if (wrote.phase !== 'finish' || wrote.identity?.judgement_id !== incident.judgement_id) throw new Error('终态回执身份不符')
          const body = wrote.writeback
          const result = body?.resultJson
          if (body && (body.runId !== incident.run_id || result?.incident_id !== incident.incident_id || result.run_id !== incident.run_id ||
            result.judgement_id !== incident.judgement_id || result.status !== 'completed' ||
            typeof body.reportHtml !== 'string' || !body.reportHtml || Buffer.byteLength(body.reportHtml) > 1024 * 1024)) {
            throw new Error('回写正文与本案冻结身份或报告合同不符')
          }
          const summary = body && await storeTerminal(incident, config, context, 'ai_soc_correlate__update_incident_judgement_result', body)
          const done = await state.worker!.step('finish', { summary })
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
      return context ? [...context.shared.threat_artifacts.values(), ...(context.shared.repair ? [context.shared.repair] : [])] : []
    },
  }
}

function repairField(error: string) {
  if (/^处置目标编号|^recommended_actions/u.test(error)) return 'actions'
  if (/^事实重复引用|^verified_facts/u.test(error)) return 'facts'
  if (/^已观察路径|^observed_path|^attack chain contains/u.test(error)) return 'path'
  if (/^key_claims|^claim evidence/u.test(error)) return 'claims'
  if (/^counter_evidence/u.test(error)) return 'counter'
  if (/^(?:real alert requires 1 to 3 )?possible_next_steps/u.test(error)) return 'next_steps'
}
