import { createHash } from 'node:crypto'
import { admitReport, assertAdapter, connection, dependency, freezeOperations, incidentId, projectResult, runId, socFailureReason, socTimeoutSeconds } from './operations.ts'
import type { Context, Incident, Soc } from './operations.ts'
import { aliases, claimOperation, pendingOperation, pendingPage } from './soc.ts'
import { assembleEvidence, beginEvidence, eventTool, object, planBehavior, planCorroboration, readEventPages, responseData } from './evidence.ts'
import type { Request } from './evidence.ts'
import { alertIds, classifyFast, completeIntel, intelPageSize } from './fast-classification.ts'
import { fastTerminal, fullTerminal } from './terminal.ts'
import { factSources, observedTargetReferences, resolveEvidence, ruleSuggestions, validateJudgement, verifyFrozen } from './validation.ts'

const evidenceSource = 'threat-evidence'
const snapshotId = 'threat-evidence-snapshot'
const alertTool = 'ai_soc_detect__get_detect_alert_by_alert_id'
const whitelistTool = 'ai_soc_detect__list_detect_whitelist'
const intelTool = 'ai_soc_correlate__get_correlate_threat_intel'
const incidentTool = 'ai_soc_correlate__get_correlate_incident_by_incident_id'
export const nativeEvidenceAlgorithm = createHash('sha256').update('threat-evidence/typescript-v2').digest('hex')
// 允许先前发布的取证版本完成已认领案件。
const previousEvidenceAlgorithms = [
  createHash('sha256').update('threat-evidence/typescript-v1').digest('hex'),
  '5fd59554f3aa33c3bdb04223ae6ce0f63cc7952e2f8adef1b09579991dfa6168',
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
const outputSchema = {
  type: 'object', required: ['run_id', 'status'],
  properties: { run_id: runId, status: { type: 'string' } }, additionalProperties: true,
}
type Value = Record<string, any>
type SplitContext = Context & {
  sessionScoped?: true
  callerModel?: string
  inputArtifact?(compositionId: string, artifactId: string, runId?: string): { body: string }
  once?(key: string, call: () => Promise<unknown>): Promise<{ runId?: string; state: string; result?: unknown }>
}
type SplitState = Context['shared'] & { evidence?: Value; repair?: Value }
type Case = {
  incident: Incident
  snapshot?: Value
  outcome?: Value
  finished?: Value
  terminal?: ReturnType<typeof fastTerminal>
  refusal?: { code: number; message?: string }
  claimError?: string
  selection?: { status: 'empty' | 'select_failed'; reason: string }
  evidenceError?: string
  incidentData?: Value
  cached: Map<string, Value>
  batch?: Map<string, { payload: Request; reply?: Value | null }>
  collection?: ReturnType<typeof beginEvidence>['data']
  corroboration?: Request[]
  alertCount?: number
}

function readKey(payload: Value) {
  return JSON.stringify([payload.resource, payload.tool, payload.args])
}

function planReads(state: Case, requests: Request[]) {
  state.batch = new Map(requests.map(payload => [readKey(payload), { payload }]))
  return [...state.batch.keys()]
}

function evidenceSnapshot(state: Case, result?: Value): Value {
  const { incident, evidenceError, cached } = state
  return { route: result ? 'fast' : 'failure', files: {}, targets: [], run: {
    incident_id: incident.incident_id, run_id: incident.run_id, judgement_id: incident.judgement_id,
    schema_version: '1.0', model: null, llm_invoked: false, report_revision: 1,
    mcp_calls: cached?.size ?? 0, mcp_failures: [...cached?.values() ?? []].filter(row => row.status === 'error').length,
    ...(result ? { status: 'completed', route: 'fast_classification', result,
      validation: { status: 'not_applicable_fast_classification' } }
      : { status: 'evidence_failed', error_type: evidenceError ?? 'FrozenEvidenceUnavailable' }),
  } }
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

function caseStore() {
  const cases = new WeakMap<SplitState, Case>()
  return {
    open(incident: Incident, context: SplitContext, details: Pick<Case, 'snapshot' | 'outcome'> = {}) {
      if (cases.has(context.shared)) throw new Error('本次运行已装载案内状态')
      const state: Case = { ...details, incident, cached: new Map() }
      cases.set(context.shared, state)
      return state
    },
    get(context: SplitContext) {
      const state = cases.get(context.shared)
      if (!state) throw new Error('缺少本次运行的案内状态')
      return state
    },
  }
}

function receipt(phase: string, context: SplitContext, incident?: Incident) {
  context.progress({ status: 'completed', incident_id: incident?.incident_id, result: { phase } })
  return { phase }
}

export function prepareEvidence(soc: Soc) {
  const cases = caseStore()
  function info(incident: Incident) {
    return { run_id: incident.run_id, incident_id: incident.incident_id, claim_status: incident.claim_status ?? 'unknown' }
  }

  async function read(state: Case, payload: Value, config: Value, context: SplitContext) {
    const started = performance.now()
    assertAdapter(soc)
    const reply = await dependency(soc, payload, socTimeoutSeconds, state.incident, config, context)
    const timed = { ...reply, _host_latency_ms: Math.round(performance.now() - started) }
    state.cached.set(readKey(payload), timed)
    return timed
  }

  const lookup = (state: Case) => (payload: Request) => state.cached.get(readKey(payload))

  function failEvidence(state: Case, context: SplitContext, reason: string) {
    state.evidenceError = reason
    state.incident.phase = 'evidence_failed'
    return { ...receipt('freeze', context, state.incident), items: [] }
  }

  return {
    ...common(soc),
    inputSchema: { type: 'object', additionalProperties: false,
      properties: { incident_id: incidentId, next_pending: { type: 'boolean', const: true } },
      oneOf: [{ required: ['incident_id'] }, { required: ['next_pending'] }] },
    components: {
      async claim(input: Value, config: Value, context: SplitContext) {
        if (!context.sessionScoped) throw new Error('准备研判证据需要实例原生会话')
        const ordered = input.next_pending === true
        const incident: Incident = { incident_id: input.incident_id ?? '', run_id: context.runId, phase: ordered ? 'select' : 'claim', writes: new Set() }
        const state = cases.open(incident, context)
        assertAdapter(soc)
        let candidates: string[] = [incident.incident_id]
        if (ordered) {
          const reply = await read(state, { resource: 'ai_soc_correlate', tool: `ai_soc_correlate__${pendingOperation}`, args: pendingPage }, config, context)
          const data = responseData(reply)
          const rows = Array.isArray(data) ? data : data?.records ?? data?.items ?? data?.list ?? data?.content ?? data?.rows
          if (Number(reply.result?.code) !== 200 || !Array.isArray(rows) || (!rows.length && Number(data?.total) > 0)
            || rows.some(row => typeof row?.incidentId !== 'string' || !new RegExp(incidentId.pattern).test(row.incidentId))) {
            const reason = reply.status === 'error' ? socFailureReason(reply.error_type, reply.status_code) : 'SOC 回执缺少可核实的事件清单'
            state.selection = { status: 'select_failed', reason: `SOC 待研判列表查询失败：${reason}。本轮未认领事件。` }
            return receipt('finish', context)
          }
          candidates = [...new Set<string>(rows.filter(row => row.judgeStatus == null || ['NONE', 'NEW'].includes(row.judgeStatus))
            .map(row => row.incidentId))].slice(0, pendingPage.pageSize)
        }
        incident.phase = 'claim'
        for (const id of candidates) {
          incident.incident_id = id
          incident.writes.delete('claim')
          try {
            const reply = await dependency(soc, { resource: 'ai_soc_correlate', tool: `ai_soc_correlate__${claimOperation}`,
              args: { incidentId: incident.incident_id } }, socTimeoutSeconds, incident, config, context)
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
            } else if (reply.status === 'error') {
              state.claimError = socFailureReason(reply.error_type, reply.status_code)
            }
            if (ordered && state.refusal?.code === 409) {
              state.refusal = undefined
              incident.claim_status = undefined
              continue
            }
          } catch { context.signal.throwIfAborted() }
          incident.phase = 'finish'
          return receipt('finish', context, incident)
        }
        state.selection = { status: 'empty', reason: candidates.length ? '当前页的待研判事件均存在明确认领冲突，本轮未取得认领。' : '当前页没有待研判事件。' }
        incident.phase = 'finish'
        return receipt('finish', context)
      },
      async planAlerts(_input: Value, config: Value, context: SplitContext) {
        const state = cases.get(context), { incident } = state
        incident.phase = 'basic'
        try {
          const reply = await read(state, { resource: 'ai_soc_correlate', tool: incidentTool,
            args: { incidentId: incident.incident_id } }, config, context)
          const data = responseData(reply)
          if (data && typeof data === 'object' && !Array.isArray(data) &&
            (!Object.hasOwn(data, 'incidentId') || data.incidentId === incident.incident_id)) {
            const ids = alertIds(data)
            if (ids.length) {
              state.incidentData = data
              state.alertCount = ids.length
              return { ...receipt('basic', context, incident), items: planReads(state, [
                ...ids.map(alertId => ({ resource: 'ai_soc_detect', tool: alertTool, args: { alertId } })),
                { resource: 'ai_soc_detect', tool: whitelistTool, args: {} },
                { resource: 'ai_soc_correlate', tool: intelTool, args: { pageNum: 1, pageSize: intelPageSize } },
              ]) }
            }
            state.evidenceError = 'NoContributingAlerts'
          }
        } catch { context.signal.throwIfAborted() }
        state.evidenceError ??= 'IncidentReadUnconfirmed'
        incident.phase = 'evidence_failed'
        return { ...receipt('freeze', context, incident), items: [] }
      },
      async readBatch(input: Value, config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, batch } = state
        const item = batch?.get(input.item)
        if (!['basic', 'enrich'].includes(incident.phase) || !item || item.reply !== undefined) {
          throw new Error('读取不属于本案批次')
        }
        item.reply = null
        const reply = item.payload.tool === eventTool
          ? await readEventPages(item.payload, payload => read(state, payload, config, context),
            Math.min(30, Math.max(10, Math.floor(1200 / state.collection!.behavior.length))))
          : await read(state, item.payload, config, context)
        state.cached.set(readKey(item.payload), reply)
        item.reply = reply
        return { status: reply.status }
      },
      async basic(_input: Value, config: Value, context: SplitContext) {
        const state = cases.get(context), { incident } = state
        if (incident.phase !== 'basic') return receipt('freeze', context, incident)
        try {
          const entries = [...state.batch!.values()]
          const alerts = entries.filter(entry => entry.payload.tool === alertTool).flatMap(entry => {
            const alert = responseData(entry.reply ?? undefined)
            if (!object(alert)) return []
            const expected = entry.payload.args.alertId
            const returned = alert.alert_id ?? alert.alertId ?? alert.id
            return returned != null && String(returned) !== expected ? [] : [{ ...alert, alert_id: expected }]
          })
          if (!alerts.length) return failEvidence(state, context, 'NoResolvedAlerts')
          const white = responseData(entries.find(entry => entry.payload.tool === whitelistTool)?.reply ?? undefined)
          const queriedAt = new Date().toISOString()
          const intel = await completeIntel(async pageNum => {
            const payload = { resource: 'ai_soc_correlate', tool: intelTool, args: { pageNum, pageSize: intelPageSize } }
            return responseData(state.cached.get(readKey(payload)) ?? (pageNum === 1 ? undefined : await read(state, payload, config, context)))
          })
          const fast = Array.isArray(white) && intel && classifyFast(state.incidentData!, alerts, white, intel, queriedAt)
          if (fast) {
            state.snapshot = evidenceSnapshot(state, fast)
            incident.phase = 'write'
            return receipt('freeze', context, incident)
          }
          const planned = beginEvidence(state.incidentData!, alerts)
          state.collection = planned.data
          incident.phase = 'enrich'
          return { ...receipt('enrich', context, incident), items: planReads(state, planned.requests) }
        } catch (error) {
          context.signal.throwIfAborted()
          const reason = error instanceof Error && ['InvalidEvidenceTime', 'MissingThreatType', 'TooManyAnchorEntities'].includes(error.message)
            ? error.message : 'BasicEvidenceUnavailable'
          return failEvidence(state, context, reason)
        }
      },
      enrich(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context)
        if (!state.collection) return { ...receipt('freeze', context, state.incident), items: [] }
        return { ...receipt('behavior', context, state.incident), items: planReads(state, planBehavior(state.collection, lookup(state))) }
      },
      planCorroboration(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context)
        if (!state.collection) return { ...receipt('freeze', context, state.incident), items: [] }
        state.corroboration = planCorroboration(state.collection, lookup(state))
        return { ...receipt('corroboration', context, state.incident), items: planReads(state, state.corroboration) }
      },
      assemble(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { collection, incident } = state
        if (!collection) return receipt('freeze', context, incident)
        try {
          const { evidence, audit } = assembleEvidence(collection, lookup(state), incident.incident_id, state.alertCount!, state.corroboration!)
          const body = JSON.stringify(evidence)
          if (Buffer.byteLength(body) > 512 * 1024) return failEvidence(state, context, 'FrozenEvidenceTooLarge')
          const { run } = evidenceSnapshot(state)
          delete run.error_type
          state.snapshot = { route: 'full', threshold: 0.75, targets: observedTargetReferences(evidence),
            files: { 'five-source-output.json': body, 'five-source-audit.json': JSON.stringify(audit),
              'call-ledger.audit.json': JSON.stringify([...state.cached].map(([key, reply]) =>
                ({ scope: JSON.parse(key), status: reply.status, latency_ms: reply._host_latency_ms, error_type: reply.error_type }))) },
            run: { ...run, status: 'awaiting_judgement', route: 'five_source',
              input_sha256: createHash('sha256').update(body).digest('hex') } }
          incident.phase = 'write'
          return receipt('freeze', context, incident)
        } catch {
          context.signal.throwIfAborted()
          return failEvidence(state, context, 'FrozenEvidenceUnavailable')
        }
      },
      finishUnclaimed(_input: Value, _config: Value, context: SplitContext) {
        const { incident, refusal, claimError, selection } = cases.get(context)
        if (selection) return { run_id: incident.run_id, status: selection.status, claim_status: 'unclaimed',
          delivery: { status: 'not_generated', markdown: selection.reason } }
        const status = refusal ? 'rejected' : 'unknown'
        receipt(status, context, incident)
        let markdown = `SOC 事件认领${claimError ? `：${claimError}。` : '未返回可核验回执。'}认领结果未知，本轮未继续取证或回写。请在 SOC 按事件编号 ${incident.incident_id} 核验。\n`
        if (refusal) {
          const reason = refusal.message?.includes('不可领取')
            ? '该威胁事件的已有研判仍在锁定期，请查看历史研判。' + refusal.message.replace('不可领取', '').replace('T', ' ')
            : `${socFailureReason('SocRejected', refusal.code)}。本次认领被拒，未开始取证。`
          markdown = `### 研判未完成\n\n${reason}\n\n事件编号：${incident.incident_id}\n`
        }
        return { ...info(incident), status, ...(refusal ? { error_code: refusal.code } : {}),
          delivery: { status: 'not_generated', markdown } }
      },
      async freeze(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident } = state
        const snapshot = state.snapshot ?? evidenceSnapshot(state)
        if (snapshot.run?.incident_id !== incident.incident_id || snapshot.run?.run_id !== incident.run_id
            || snapshot.run?.judgement_id !== incident.judgement_id) throw new Error('冻结记录与本案身份不符')
        const frozen = snapshot.files['five-source-output.json']
        const evidence = frozen && JSON.parse(frozen)
        if (evidence && evidence.unified_event_id !== incident.incident_id) throw new Error('冻结五源的事件身份不符')
        const references = evidence ? evidenceReferences(evidence.enriched_context) : []
        const shared = context.shared as SplitState
        const readFailures = [...(incident.readFailures?.values() ?? [])]
        const result = { ...info(incident), status: snapshot.route, judgement_id: incident.judgement_id,
          ...(readFailures.length ? { soc_read_failures: readFailures } : {}),
          ...(evidence ? { evidence, evidence_references: references, target_references: snapshot.targets ?? [], evidence_sha256: snapshot.run.input_sha256,
            low_confidence_threshold: snapshot.threshold } : {}),
          ...(snapshot.route === 'fast' ? { verdict: snapshot.run.result.verdict } : {}),
          ...(snapshot.route === 'failure' ? { error_code: snapshot.run.error_type ?? 'EvidenceUnavailable' } : {}) }
        const visible = evidence ? limitModelEvidence(result) : result
        if (evidence) {
          snapshot.references = visible.evidence_references.map(({ ref, source, field }: Value) => ({ ref, source, field }))
          snapshot.targets = visible.target_references
        }
        const body = JSON.stringify({ ...snapshot, read_failures: readFailures, contract: 1, algorithm: nativeEvidenceAlgorithm, fingerprints: shared.fingerprints })
        shared.evidence = { id: snapshotId, filename: 'threat-evidence.json', contentType: 'application/json', internal: true, body }
        receipt(snapshot.route, context, incident)
        return visible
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
  chain_stage: { anyOf: [text, { type: 'null' }] },
  chain_support_refs: { ...list(evidenceRef, 8), uniqueItems: true },
  next_steps: list(shape({ technique: text, technique_name: text, description: text }), 3),
  actions: list(shape({ action: text, target_ref: { type: 'string', pattern: '^T[0-9]{3}$' },
    priority: { type: 'string', enum: ['P1', 'P2', 'P3'] }, reason: text }), 2),
  attack_stage: text, technique: text, technique_name: text, uncertainty: text,
  secondary: shape({
    type: { ...text, description: '具体观察到的独立行为，自然语言描述，不依赖固定关键词。' },
    description: { ...text, description: '说明同案观察及其为何是独立发现。' },
    evidence_refs: { ...list(evidenceRef, 6), minItems: 1, uniqueItems: true,
      description: '填写其他攻击发现时必带；直接支撑该发现的同案冻结编号，同在描述该发现的一条 claims[].refs 中。至少一项来自关联图、终端明细或威胁情报。' },
  }, ['type', 'description']),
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
      chain_stage: detail.chain_stage, chain_support_refs: detail.chain_support_refs,
      actions: detail.actions, next_steps: detail.next_steps, decision: decisionSchema,
    }, []), minProperties: 1, maxProperties: 1 },
  }),
  choice('failure', ['reason'], { reason: failureReason }),
]

export function evidenceReferences(evidence: Value | undefined) {
  const references: Array<{ ref: string; source: string; field: string; preview: string | number | boolean }> = []
  for (const source of factSources) {
    const candidates: Array<{ field: string; preview: string | number | boolean; rank: number }> = []
    let visited = 0
    function collect(value: unknown, path: string, depth: number) {
      if (++visited > 4096 || depth > 12 || path.length > 240) return
      if (typeof value === 'boolean' || typeof value === 'number' || (typeof value === 'string' && value.trim())) {
        if (path) candidates.push({ field: path, preview: typeof value === 'string' ? clipText(value, 120) : value,
          rank: /(?:^|\.)(?:cmdline|command_line|commandLine|image|src_ip|dst_ip|dst_ports?|srcPort|dstPort|pass_count|denied_count|session_id|process_guid|parent_guid|observed_at|action|outcome|result|status)(?:\[\d+\])?$/i.test(path) ? 1 : 0 })
      } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          if (visited >= 4096) break
          if (!key || /[.\[\]]/.test(key) || /^(?:ref|entity_ref|node_id|activity_id|segment_id|parent_ref|event_type|rule_id|rule_name)$/i.test(key)) continue
          if (Array.isArray(value) && !path) continue
          collect(item, Array.isArray(value) ? `${path}[${key}]` : path ? `${path}.${key}` : key, depth + 1)
        }
      }
    }
    collect(evidence?.[source], '', 0)
    const selected = new Set([...candidates].sort((a, b) => b.rank - a.rank).slice(0, 10))
    for (const { field, preview } of candidates.filter(candidate => selected.has(candidate))) {
      references.push({ ref: `R${String(references.length + 1).padStart(3, '0')}`, source, field, preview })
    }
  }
  return references
}

function clipText(value: string, length: number) {
  return value.length > length ? [...value].slice(0, length).join('') + '…' : value
}

function sampleEvidence(value: unknown, items: number, chars: number): unknown {
  if (typeof value === 'string') return clipText(value, chars)
  if (Array.isArray(value)) return value.slice(0, items).map(item => sampleEvidence(item, items, chars))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sampleEvidence(item, items, chars)]))
  }
  return value
}

export function limitModelEvidence(result: Value) {
  // Leave room for the MCP envelope below DSH's 50 KB tool-result spill threshold.
  const fits = (value: Value) => Buffer.byteLength(JSON.stringify(value, null, 2)) <= 38_000
  if (fits(result)) return result
  const compact = { ...result, evidence_sampled: true }
  for (const [items, chars] of [[16, 384], [12, 384], [8, 256], [4, 192], [2, 128], [1, 96]]) {
    const candidate = { ...compact, evidence: sampleEvidence(result.evidence, items, chars) }
    if (fits(candidate)) return candidate
  }
  const evidence = result.evidence
  const references = result.evidence_references.map(({ ref, source, field, preview }: Value) =>
    ({ ref, source, field, preview: typeof preview === 'string' ? clipText(preview, 48) : preview }))
  const targets = result.target_references.filter((item: Value) => Buffer.byteLength(JSON.stringify(item)) <= 320)
  const { enriched_context, ...metadata } = evidence
  for (const count of [50, 25, 10, 0]) {
    const candidate = { ...compact, evidence: {
      ...sampleEvidence(metadata, 8, 160) as Value,
      enriched_context: Object.fromEntries(factSources.map(source => [source, sampleEvidence(enriched_context?.[source], 1, 64) ?? null])),
    }, evidence_references: references.slice(0, count), target_references: targets.slice(0, Math.min(count, 20)) }
    if (fits(candidate)) return candidate
    const { claim_type } = evidence.event_snapshot.judgement_target
    const minimum = { ...candidate, evidence: {
      unified_event_id: evidence.unified_event_id, data_completeness: sampleEvidence(evidence.data_completeness, 2, 64),
      event_snapshot: { judgement_target: { claim_type: clipText(claim_type, 192) } },
      enriched_context: Object.fromEntries(factSources.map(source => [source, null])),
    } }
    if (fits(minimum)) return minimum
  }
  return { ...compact, soc_read_failures: [], evidence: {
    unified_event_id: evidence.unified_event_id, event_snapshot: {
      judgement_target: { claim_type: clipText(evidence.event_snapshot.judgement_target.claim_type, 192) },
    }, enriched_context: Object.fromEntries(factSources.map(source => [source, null])),
  }, evidence_references: [], target_references: [] }
}

function restoreSecondary(secondary: Value | undefined, evidence: Value, reference: (ref: string, field: string) => Value) {
  if (secondary == null) return { findings: null, references: [] }
  const { type, description, evidence_refs: refs } = secondary
  if (refs !== undefined && (!Array.isArray(refs) || refs.length < 1 || refs.length > 6 ||
    new Set(refs).size !== refs.length || !refs.every(ref => typeof ref === 'string' && /^R[0-9]{3}$/u.test(ref)))) {
    throw new Error('secondary_findings 的 evidence_refs 必须是 1–6 个不同的冻结证据编号')
  }
  return { findings: { type, description }, references: (refs ?? []).map((ref: string) => {
    const { source, field } = reference(ref, 'secondary_findings')
    return { source, field, value: resolveEvidence(evidence?.[source], field) }
  }) }
}

export function restoreEvidenceValues(snapshot: Value, outcome: Value, frozen?: Value) {
  if (snapshot.route !== 'full' || !['result', 'result_v2', 'repair_v2'].includes(outcome.kind)) return []
  let secondaryEvidence: Value[] = []
  frozen ??= JSON.parse(snapshot.files['five-source-output.json']) as Value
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
    const facts: Array<{ id: string; fact: string; source: string }> = (decision.facts ?? []).map(({ ref, text }: Value, offset: number) => {
      if (ids.has(ref)) throw new Error(`事实重复引用 ${ref}`)
      const { source, field } = reference(ref, 'verified_facts')
      const value = resolveEvidence(evidence?.[source], field)
      if (value === undefined || value === null || value === '') throw new Error(`verified_facts[${offset}] 的证据原值无法核对`)
      const id = `F${String(offset + 1).padStart(2, '0')}`
      ids.set(ref, id)
      return { id, fact: text, source }
    })
    function asFact(ref: string, label: string) {
      const existing = ids.get(ref)
      if (existing) return existing
      const { source, field } = reference(ref, label)
      const value = resolveEvidence(evidence?.[source], field)
      if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${label}引用的 ${ref} 无法核对冻结原值`)
      if (facts.length >= 8) throw new Error(`${label}、事实与攻击链支持证据合计最多引用八个不同的证据编号`)
      const id = `F${String(facts.length + 1).padStart(2, '0')}`
      facts.push({ id, fact: `${field} = ${value}`, source })
      ids.set(ref, id)
      return id
    }
    const path = (decision.path ?? []).map(({ description, refs }: Value) =>
      ({ description, fact_refs: refs.map((ref: string) => asFact(ref, '已观察路径')) }))
    const support = Object.hasOwn(decision, 'chain_support_refs')
      ? decision.chain_support_refs.map((ref: string) => asFact(ref, '攻击链支持证据'))
      : path.flatMap((node: Value) => node.fact_refs)
    const { findings: secondaryFindings, references: findingReferences } = restoreSecondary(decision.secondary, evidence, reference)
    secondaryEvidence = findingReferences
    outcome.judgement = {
      verdict: decision.verdict, primary_claim: { result: decision.primary_result }, confidence_score: decision.confidence_score,
      reasoning_summary: decision.summary, verified_facts: facts, uncertainty_notes: decision.uncertainty ?? null,
      secondary_findings: secondaryFindings, attack_stage: decision.attack_stage ?? null,
      technique: decision.technique ?? null, technique_name: decision.technique_name ?? null,
      key_claims: (decision.claims ?? []).map(({ claim, refs, weight }: Value) => ({
        claim, result: '支持', weight, evidence: refs.map((ref: string) => reference(ref, 'key_claims')),
      })),
      counter_evidence: (decision.counter ?? []).map(({ claim, fact, ref }: Value) => ({
        claim, fact, ...reference(ref, 'counter_evidence'),
      })),
      attack_chain_speculation: { current_stage: Object.hasOwn(decision, 'chain_stage') ? decision.chain_stage : decision.attack_stage ?? null, observed_path: path,
        possible_next_steps: decision.verdict === '真实告警' ? decision.next_steps ?? [] : [],
        supporting_evidence: [...new Set(support)] },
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
    const value = factSources.includes(source) ? resolveEvidence(evidence?.[source], field) : undefined
    if (value !== undefined) ref.value = value
  }
  return secondaryEvidence
}

export function submitJudgement(soc: Soc) {
  const cases = caseStore()
  function info(context: SplitContext, state: Case) {
    return { run_id: context.runId, incident_id: state.incident.incident_id, prepare_run_id: state.incident.run_id }
  }

  async function storeTerminal(incident: Incident, config: Value, context: SplitContext, tool: string, body: Value) {
    assertAdapter(soc)
    const judgementId = incident.judgement_id
    const response: Value = await dependency(soc, {
      resource: 'ai_soc_correlate', tool, args: { judgementId, body },
    }, socTimeoutSeconds, incident, config, context)
      .catch(() => {
        context.signal.throwIfAborted()
        return { status: 'error', status_code: null, error_type: 'RuntimeError' }
      })
    const status = response.status === 'success' ? 'saved' : response.result?.code ? 'failed' : 'unknown'
    return { judgement_id: judgementId, attempts: 1, status, ...(status === 'saved'
      ? { replayed: (response.result?.data ?? response.result)?.replayed === true }
      : { error_type: response.error_type ?? 'SocWriteError', ...(response.status_code ? { code: response.status_code } : {}) }) }
  }

  async function finishFailure(state: Case, config: Value, context: SplitContext) {
    const { incident, snapshot, outcome } = state
    const status = snapshot!.route === 'full' ? 'model_failed' : 'evidence_failed'
    const reason = status === 'evidence_failed' ? snapshot!.run.error_type ?? outcome!.reason : outcome!.reason
    const run: Value = { ...snapshot!.run, status, error_type: reason }
    const summary = await storeTerminal(incident, config, context, 'ai_soc_correlate__create_correlate_incident_judgement_fail', {
      runId: incident.run_id, errorType: reason, error: `${status}: ${reason}`, resultJson: run,
      agentName: 'threat-analysis', ...(run.model ? { model: run.model } : {}),
    })
    const message = { saved: '已保存', failed: '保存失败', unknown: '结果未知，待核验' }[summary.status]
    const explanations: Record<string, string> = {
      NoContributingAlerts: 'SOC 事件详情缺少贡献告警编号',
      NoResolvedAlerts: 'SOC 未返回与本案贡献告警编号匹配的告警详情',
      IncidentReadUnconfirmed: 'SOC 未返回可核实的本案事件详情',
      InvalidEvidenceTime: 'SOC 告警与事件缺少可用于检索的有效时间',
      MissingThreatType: 'SOC 告警与事件均缺少威胁分类',
      TooManyAnchorEntities: '事件实体超出本次可核验的取证范围',
      BasicEvidenceUnavailable: '无法从已取得的 SOC 数据建立本案基础取证',
      FrozenEvidenceUnavailable: '取证编排无法生成满足同案校验的冻结快照',
      NoValidJudgement: '未形成通过校验的研判结论',
      ModelUnavailable: '模型未返回可提交的研判结论',
    }
    const label = explanations[reason] ?? (status === 'model_failed' ? '模型研判失败' : '取证数据不可用')
    const markdown = `### 研判未完成\n\n${label}。当前没有可发布的正式结论，未生成正式摘要与报告。\n\n事件编号：${incident.incident_id}\n\nSOC 失败状态回写：${message}\n`
    state.finished = { result: { ...run, claim_status: 'claimed', delivery: { status: 'not_generated', markdown, storage: { summary } } } }
    return summary.status
  }

  return {
    ...common(soc),
    inputSchema: { type: 'object', additionalProperties: false, required: ['run_id', 'outcome'], properties: {
      run_id: runId,
      outcome: {
        type: 'object',
        description: 'JSON 对象。result_v2 只提交研判判断和本次冻结编号。「真实告警」须有证据支持原主张或独立的其他攻击发现。两者均缺时按证据重判为「可疑」或「误报」。repair_v2 使用明确失败的提交 Run，patch 只含回执 repair_field 指定的一个字段。fast 使用名单结论，failure 填写失败原因。',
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
        if (snapshot.contract !== 1 || ![nativeEvidenceAlgorithm, ...previousEvidenceAlgorithms].includes(snapshot.algorithm) ||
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
          outcome.decision = saved.field === 'decision' ? outcome.patch.decision : { ...saved.decision, ...outcome.patch }
          outcome.suggestions = saved.suggestions
        }
        if (outcome.suggestions) outcome.suggestions.incident_id = snapshot.run.incident_id
        const incident: Incident = { ...snapshot.run, phase: 'write', claim_status: 'claimed', writes: new Set() }
        cases.open(incident, context, { snapshot, outcome })
        return receipt('snapshot_loaded', context, incident)
      },
      async validate(_input: Value, _config: Value, context: SplitContext) {
        const state = cases.get(context), { incident, snapshot, outcome } = state
        if (outcome?.kind === 'failure') {
          if (snapshot?.route === 'full' || snapshot?.route === 'failure') return receipt('write', context, incident)
          return { ...receipt('invalid', context, incident), error: '本案已有冻结名单结论' }
        }
        if (outcome?.kind === 'fast') {
          try {
            state.terminal = fastTerminal(snapshot!)
            return receipt('write', context, incident)
          } catch (error) {
            return { ...receipt('invalid', context, incident), error: error instanceof Error ? error.message : '冻结名单结论无效' }
          }
        }
        if (snapshot?.route !== 'full') {
          return { ...receipt('invalid', context, incident), error: '提交类型与本案冻结取证路径不符' }
        }
        try {
          const frozen = verifyFrozen(snapshot!)
          const secondaryEvidence = restoreEvidenceValues(snapshot!, outcome!, frozen)
          const { result, validation } = validateJudgement(outcome!.judgement, frozen, secondaryEvidence)
          const suggestions = ruleSuggestions(snapshot!, outcome!, frozen, result)
          state.terminal = fullTerminal({ ...snapshot!.run, status: 'completed', route: 'five_source',
            model: context.callerModel ?? snapshot!.run.model,
            llm_invoked: true, reasoning: 'business_agent', result, validation,
            ...(suggestions ? { rule_suggestions: suggestions } : {}) })
        } catch (error) {
          let message = error instanceof Error ? error.message : '请核对本案证据引用'
          if (message.startsWith('secondary_findings') && outcome?.kind === 'result_v2' && outcome.decision?.verdict === '真实告警') {
            message += '。若同案证据能直接支持该发现，请按回执修正，不必删除发现。若证据确实不足，撤回未证实的判断、保留已观察事实，并复核摘要和定性'
            if (outcome.decision.primary_result !== '支持') message += '；原主张未获支持时，不可仅省略该发现后仍报真实告警'
          }
          return { ...receipt('invalid', context, incident), error: message }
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
          const terminal = state.terminal
          if (!terminal) throw new Error('缺少已校验的研判正文')
          const body = terminal.body
          const result = body.resultJson
          if (body.runId !== incident.run_id || result?.incident_id !== incident.incident_id || result.run_id !== incident.run_id ||
            result.judgement_id !== incident.judgement_id || result.status !== 'completed' ||
            typeof body.reportHtml !== 'string' || !body.reportHtml || Buffer.byteLength(body.reportHtml) > 1024 * 1024) {
            throw new Error('回写正文与本案冻结身份或报告合同不符')
          }
          const summary = await storeTerminal(incident, config, context, 'ai_soc_correlate__update_incident_judgement_result', body)
          const done = terminal.finish(summary)
          if (done.phase !== 'done' || done.result?.run_id !== incident.run_id || done.result?.incident_id !== incident.incident_id) {
            throw new Error('交付回执身份不符')
          }
          state.finished = done
          return done.result.delivery?.storage?.summary?.status
        })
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
        const state = cases.get(context), { incident, finished, snapshot } = state
        const verdict = finished!.result
        admitReport(incident, verdict, finished!.report_html, context.shared)
        const writeback = verdict.delivery?.storage?.summary
        const write = writeback?.status
        const failures = snapshot?.read_failures ?? []
        const diagnostics = failures.map(({ source, operation, error_type, status_code }: Value) =>
          `- ${source} / ${operation}：${socFailureReason(error_type, status_code)}。`)
        if (diagnostics.length) diagnostics.unshift(verdict.status === 'completed'
          ? '**SOC 取证缺口**（结论以已核实来源为限）' : '**SOC 取证缺口**（本案未形成正式结论）')
        if (write === 'failed' || write === 'unknown') diagnostics.push(
          `**SOC ${verdict.status === 'completed' ? '研判结果' : '失败状态'}回写**：${socFailureReason(writeback.error_type, writeback.code)}。${write === 'unknown'
            ? 'SOC 是否已保存待核验，请按事件编号查看 SOC 记录。' : '本次回写被拒，请按事件编号查看 SOC 记录。'}`)
        if (diagnostics.length) verdict.delivery.markdown = [verdict.delivery.markdown, diagnostics.join('\n')].filter(Boolean).join('\n\n')
        const complete = verdict.status === 'completed' && verdict.validation?.status !== 'failed' && write === 'saved' && !!verdict.report
        const status = complete ? 'completed' : write === 'unknown' ? 'unknown' : verdict.status === 'completed' ? 'partial' : 'failed'
        receipt(status, context, incident)
        return { ...info(context, state), status, complete,
          counts: { total: 1, completed: Number(complete), unknown: Number(status === 'unknown') },
          summary: { text: '以本案校验、SOC 回写状态及报告为准。' },
          results: [projectResult(verdict)], source: { sha256: snapshot?.algorithm ?? nativeEvidenceAlgorithm } }
      },
    },
    artifacts(_result: Value, context?: { shared: SplitState }) {
      return context ? [...context.shared.threat_artifacts.values(), ...(context.shared.repair ? [context.shared.repair] : [])] : []
    },
  }
}

function repairField(error: string) {
  if (/^真实告警需要支持|^primary_claim 与|^secondary_findings|^置信度偏低或取证不全|^研判摘要或不确定性/u.test(error)) return 'decision'
  if (/^处置目标编号|^recommended_actions/u.test(error)) return 'actions'
  if (/^事实重复引用|^verified_facts/u.test(error)) return 'facts'
  if (/^已观察路径|^observed_path|^attack chain contains/u.test(error)) return 'path'
  if (/^攻击链支持证据/u.test(error)) return 'chain_support_refs'
  if (/^possible_next_steps/u.test(error)) return 'next_steps'
  if (/^key_claims|^claim evidence/u.test(error)) return 'claims'
  if (/^counter_evidence/u.test(error)) return 'counter'
}
