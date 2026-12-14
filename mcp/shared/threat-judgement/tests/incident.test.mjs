import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { readCompositions } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/compositions.ts'
import { resolveComposition } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/composition-version.ts'
import { fixedOperation, operations } from '../soc.ts'
import { dependency } from '../operations.ts'
import { evidenceReferences, nativeEvidenceAlgorithm, prepareEvidence, restoreEvidenceValues, submitJudgement } from '../split.ts'
import { validateJudgement } from '../validation.ts'

const FIRST = 'INC-20261010-000001'
const SECOND = 'INC-20261010-000002'
const CLAIM = 'create_incident_judgement_claim'
const WRITE = 'update_incident_judgement_result'
const FAIL = 'create_correlate_incident_judgement_fail'
const config = { connections: Object.fromEntries(operations.map(({ alias }) => [alias, `ai-soc-${alias}`])) }
const transportMeta = status => ({ 'io.deepseek.dsh/openapi-response': { status } })
const payload = data => ({ code: 200, data })
const jsonTool = (body, status = 200) => ({ isError: status >= 400, _meta: transportMeta(status), content: [{ type: 'text', text: JSON.stringify(body) }] })
const resource = data => ({ contents: [{ mimeType: 'application/json', text: JSON.stringify(payload(data)) }] })

test('optional SOC transport failures stay in the evidence ledger and never become a write receipt', async () => {
  const source = 'ai-soc-graph'
  const name = 'get_graph_lm_login_sequence'
  const timeout = Object.assign(new Error('private transport detail'), {
    stage: 'invocation', serverId: source, operationId: name, status: 504,
  })
  const soc = Object.assign(async (_source, _name, _args, _signal, _identity, timeoutMs) => {
    assert.equal(timeoutMs, 125_000)
    throw timeout
  }, { fingerprint: id => id })
  const signal = new AbortController().signal
  const context = { signal, call: fn => fn(), progress() {},
    shared: { fingerprints: { [source]: source, 'ai-soc-correlate': 'ai-soc-correlate' }, allow: new Set([name, WRITE]) } }
  const incident = { incident_id: FIRST, judgement_id: 'judgement-1', run_id: 'run-1', phase: 'enrich', writes: new Set() }
  const request = { resource: 'ai_soc_graph', tool: `ai_soc_graph__${name}`, args: {} }
  assert.deepEqual(await dependency(soc, request, 120, incident, config, context),
    { status: 'error', status_code: 504, error_type: 'SocReadTimeout', source, operation: name })
  assert.equal(incident.readFailures.get(name).status_code, 504)
  timeout.stage = 'discovery'
  await assert.rejects(dependency(soc, request, 120, incident, config, context), timeout)
  timeout.stage = 'invocation'
  await assert.rejects(dependency(soc, request, 120, incident, config, context, AbortSignal.abort()), { name: 'AbortError' })
  timeout.operationId = WRITE
  timeout.serverId = 'ai-soc-correlate'
  const write = { resource: 'ai_soc_correlate', tool: `ai_soc_correlate__${WRITE}`,
    args: { judgementId: incident.judgement_id, body: { runId: incident.run_id } } }
  incident.phase = 'write'
  assert.deepEqual(await dependency(soc, write, 120, incident, config, context),
    { status: 'error', status_code: 504, error_type: 'SocWriteTimeout', source: 'ai-soc-correlate', operation: WRITE })
  await assert.rejects(dependency(soc, write, 120, incident, config, context), /仅允许回查/u)
})

function fixture(options = {}) {
  const calls = []
  let id = FIRST
  const soc = Object.assign(async (connection, name, args, signal, fingerprint) => {
    signal.throwIfAborted()
    assert.equal(fingerprint, connection)
    calls.push([name, structuredClone(args)])
    if (name === 'get_correlate_incident') return options.queue ?? resource([])
    if (name === CLAIM) {
      id = args.incidentId
      if (options.conflict === id) return jsonTool({ code: '409', msg: 'COVERED 不可领取' }, 409)
      if (options.lostClaim) throw new Error('模拟连接关闭')
      if (options.claimReply) return options.claimReply
      return jsonTool(payload({ judgementId: `judgement-${id}`, incidentId: id }))
    }
    if (name === 'get_correlate_incident_by_incident_id') return resource({ incidentId: id, incidentType: '资产状态异常提醒', affectedAssetId: 2,
      contributingAlertsJson: options.noAlerts ? '[]' : '[{"alertId":"fixture-status-1"}]' })
    if (name === 'get_detect_alert_by_alert_id') return resource({ alert_id: 'fixture-status-1', source: 'EDR', affected_asset_id: 2,
      created_at: '2026-10-10T03:00:00Z', alert_type: '例行资产盘点记录',
      ocsf: { device: { hostname: 'inventory.example.test', ip: '198.51.100.10', asset: { uid: '2' } } } })
    if (name === 'list_detect_whitelist') return resource([{ whitelistId: 'inventory-list-1', type: 'ASSET_ID', value: '2', enabled: true }])
    if (name === 'get_correlate_threat_intel') return jsonTool(payload({ rows: [], total: 0 }))
    if ([WRITE, FAIL].includes(name) && options.lostWrite) throw new Error('模拟结果回执丢失')
    if ([WRITE, FAIL].includes(name)) return options.terminalReply ?? jsonTool(payload({ replayed: false }))
    assert.fail(`不在夹具范围内的操作：${name}`)
  }, {
    fingerprint: source => source,
    threatCatalog: async source => {
      const catalog = operations.filter(row => `ai-soc-${row.alias}` === source && row.name !== options.missing)
        .map(({ name, method, path, fields }) => ({ name, httpOperation: { method, path }, inputSchema: { type: 'object',
          ...(fields ? { properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])), required: Object.keys(fields) } : {}) } }))
      return options.catalog?.(catalog, source) ?? catalog
    },
  })
  return { calls, soc }
}

const lfxTest = { skip: !process.env.HEP_LFX_PYTHON, timeout: 90_000 }

function publishedRunner(soc, progress = () => {}, callerModel) {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
  const terminal = new Map()
  const signal = AbortSignal.timeout(80_000)
  return async (id, input, inputArtifact) => {
    const { published } = catalog.compositions.find(entry => entry.id === id)
    const candidate = process.env.THREAT_TEST_CANDIDATE === '1'
    const { config, workflow } = await resolveComposition(root, published, catalog, { lfxAdapter: soc }, candidate ? { candidate } : { published: true })
    const runId = 'run-' + randomUUID()
    const context = {
      runId, signal, sessionScoped: true, nodeId: 'root', call: fn => fn(), inputArtifact, callerModel,
      progress(event) { progress(event, this.nodeId) },
      shared: await workflow.prepare(input, config, signal),
      async once(key, call) {
        if (!terminal.has(key)) terminal.set(key, { state: 'responded', runId, result: await call() })
        return terminal.get(key)
      },
    }
    const result = await workflow.execute(input, config, context)
    return { result, artifacts: await workflow.artifacts(result, context) }
  }
}

test('LFX 待研判选案仅跳过已明确冲突的认领，歧义回执停止后续写入', lfxTest, async () => {
  const queue = resource({ rows: [{ incidentId: FIRST }, { incidentId: FIRST }, { incidentId: SECOND }], total: 3 })
  const confirmed = fixture({ queue, conflict: FIRST })
  const completed = await publishedRunner(confirmed.soc)('threat-evidence', { next_pending: true })
  assert.equal(completed.result.incident_id, SECOND)
  assert.equal(completed.result.status, 'fast')
  assert.deepEqual(confirmed.calls.filter(([name]) => name === CLAIM).map(([, args]) => args.incidentId), [FIRST, SECOND])
  const unknown = fixture({ queue, claimReply: jsonTool({ msg: 'Conflict' }, 409) })
  assert.equal((await publishedRunner(unknown.soc)('threat-evidence', { next_pending: true })).result.status, 'unknown')
  assert.equal(unknown.calls.filter(([name]) => name === CLAIM).length, 1)
  const truncated = fixture({ queue: resource({ _truncated: true, rows: [] }) })
  assert.equal((await publishedRunner(truncated.soc)('threat-evidence', { next_pending: true })).result.status, 'select_failed')
  assert.deepEqual(truncated.calls.map(([name]) => name), ['get_correlate_incident'])
  const unavailable = fixture({ queue: jsonTool({ code: 503, msg: 'API Key 认证服务暂不可用' }, 503) })
  const rejected = await publishedRunner(unavailable.soc)('threat-evidence', { next_pending: true })
  assert.equal(rejected.result.status, 'select_failed')
  assert.equal(rejected.result.delivery.markdown, 'SOC 待研判列表查询失败：SOC API Key 认证服务暂不可用（错误码 503）。本轮未认领事件。')
  assert.deepEqual(unavailable.calls.map(([name]) => name), ['get_correlate_incident'])
})

test('现行 LFX 冻结图交接同案快照，重复提交只回写一次', lfxTest, async () => {
  const { calls, soc } = fixture()
  const execute = publishedRunner(soc)
  const evidence = await execute('threat-evidence', { incident_id: FIRST })
  assert.equal(evidence.result.status, 'fast')
  const [snapshot] = evidence.artifacts
  assert.equal(snapshot.internal, true)
  const input = { run_id: evidence.result.run_id, outcome: { kind: 'fast' } }
  const read = (id, name, run) => {
    assert.deepEqual([id, name, run ?? input.run_id], ['threat-evidence', snapshot.id, evidence.result.run_id])
    return snapshot
  }
  const submitted = await execute('threat-judgement-submit', input, read)
  assert.equal(submitted.result.status, 'completed')
  const replay = await execute('threat-judgement-submit', input, read)
  assert.equal(replay.result.status, 'duplicate')
  const writes = calls.filter(([name]) => [WRITE, FAIL].includes(name))
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], WRITE)
  assert.equal(submitted.artifacts[0].body, writes[0][1].body.reportHtml)
})

test('LFX 按同案快照提交失败状态，业务 Worker 不可用时仍只回写一次', lfxTest, async t => {
  const worker = process.env.HEP_PYTHON
  t.after(() => {
    if (worker === undefined) delete process.env.HEP_PYTHON
    else process.env.HEP_PYTHON = worker
  })
  process.env.HEP_PYTHON = '/nonexistent/threat-worker'
  for (const lostWrite of [false, true]) {
    const { soc, calls } = fixture({ lostWrite })
    const execute = publishedRunner(soc)
    const run_id = `run-${randomUUID()}`
    const algorithm = lostWrite ? '44ed0143ab6cd2259e966426c19a1823b76efa5ff787f342b9ee49ed13a9e26e' : nativeEvidenceAlgorithm
    const snapshot = { contract: 1, algorithm, route: lostWrite ? 'failure' : 'full', files: {},
      fingerprints: Object.fromEntries(Object.values(config.connections).map(source => [source, source])),
      run: { schema_version: '1.0', incident_id: FIRST, run_id, judgement_id: `judgement-${FIRST}`,
        model: null, report_revision: 1, llm_invoked: false, status: 'evidence_failed' } }
    const input = { run_id, outcome: { kind: 'failure', reason: 'NoValidJudgement' } }
    const read = (id, name) => {
      assert.deepEqual([id, name], ['threat-evidence', 'threat-evidence-snapshot'])
      return { body: JSON.stringify(snapshot) }
    }
    const first = await execute('threat-judgement-submit', input, read)
    assert.equal(first.result.status, lostWrite ? 'unknown' : 'failed')
    assert.equal(first.result.complete, false)
    assert.deepEqual(first.artifacts, [])
    assert.equal((await execute('threat-judgement-submit', input, read)).result.status, lostWrite ? 'unknown' : 'duplicate')
    const status = lostWrite ? 'evidence_failed' : 'model_failed'
    assert.deepEqual(calls, [[FAIL, { judgementId: snapshot.run.judgement_id, body: {
      runId: run_id, errorType: input.outcome.reason, error: `${status}: ${input.outcome.reason}`,
      resultJson: { ...snapshot.run, status, error_type: input.outcome.reason }, agentName: 'threat-analysis',
    } }]])
  }
})

test('LFX 直接处理认领拒绝和不明确回执，无需启动业务 Worker', lfxTest, async t => {
  const worker = process.env.HEP_PYTHON
  t.after(() => {
    if (worker === undefined) delete process.env.HEP_PYTHON
    else process.env.HEP_PYTHON = worker
  })
  process.env.HEP_PYTHON = '/nonexistent/threat-worker'
  for (const options of [
    { conflict: FIRST },
    { claimReply: jsonTool({}, 409) },
    { claimReply: jsonTool(payload({ judgementId: 'wrong-case', incidentId: SECOND })) },
    { lostClaim: true },
  ]) {
    const { calls, soc } = fixture(options)
    const { result, artifacts } = await publishedRunner(soc)('threat-evidence', { incident_id: FIRST })
    assert.equal(result.status, options.conflict ? 'rejected' : 'unknown')
    assert.equal(result.error_code, options.conflict ? 409 : undefined)
    assert.deepEqual(calls, [[CLAIM, { incidentId: FIRST }]])
    assert.deepEqual(artifacts, [])
  }
  const { calls, soc } = fixture()
  const accepted = await publishedRunner(soc)('threat-evidence', { incident_id: FIRST })
  assert.equal(accepted.result.status, 'fast')
  assert.equal(accepted.result.claim_status, 'claimed')
  assert.equal(calls.filter(([name]) => name === CLAIM).length, 1)
  const [{ body }] = accepted.artifacts
  assert.equal(JSON.parse(body).run.judgement_id, `judgement-${FIRST}`)
})

test('冻结进程只可提交本案路径参数，或同一研判的对象正文', () => {
  const request = (name, args) => ({ resource: 'ai_soc_correlate', tool: `ai_soc_correlate__${name}`, args })
  const admitted = fixedOperation(request(CLAIM, { incidentId: FIRST }), FIRST)
  assert.deepEqual(admitted.args, { incidentId: FIRST })
  for (const args of [{ incidentId: FIRST, body: {} }, { body: { incidentId: FIRST } }, { incidentId: SECOND }]) {
    assert.throws(() => fixedOperation(request(CLAIM, args), FIRST))
  }
  assert.throws(() => fixedOperation(request(WRITE, { judgementId: 'fixture', body: [] }), FIRST, 'fixture'))
  assert.throws(() => fixedOperation(request(FAIL, { judgementId: 'other', body: {} }), FIRST, 'fixture'))
})

test('仅从同案冻结路径补充原值，保留错误的显式值供校验拒绝', () => {
  const image = String.raw`C:\Windows\System32\example.exe`
  const frozen = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '行为核查' } },
    enriched_context: { edr_detail: { entities: [{ processes: [{ image, active: false }] }] } } }
  const references = evidenceReferences(frozen.enriched_context)
  assert.deepEqual(references.map(({ ref, preview }) => [ref, preview]), [['R001', image], ['R002', false]])
  const snapshot = { route: 'full', references, files: { 'five-source-output.json': JSON.stringify(frozen) } }
  const edr = field => ({ source: 'edr_detail', field })
  const exact = edr('entities[0].processes[0].image')
  const supplied = { ...exact, value: '另一个文件' }
  const missing = edr('entities[0].processes[1].image')
  const counter = { ref: 'R002', fact: '未运行' }
  const malformed = edr('entities..0.processes[0].image')
  const outcome = { kind: 'result', judgement: {
    primary_claim: { result: '证据不足' }, key_claims: [{ evidence: [exact, supplied, missing, malformed] }],
    counter_evidence: [counter],
  } }
  restoreEvidenceValues(snapshot, outcome)
  assert.equal(exact.value, image)
  assert.deepEqual(counter, { ...edr('entities[0].processes[0].active'), value: false, fact: '未运行' })
  assert.equal(outcome.judgement.unified_event_id, FIRST)
  assert.equal(outcome.judgement.primary_claim.type, '行为核查')
  assert.equal(supplied.value, '另一个文件')
  assert.ok([missing, malformed].every(ref => !Object.hasOwn(ref, 'value')))
  for (const ref of [{ ref: 'R999' }, { ref: 'R001', value: image }]) {
    const invalid = { kind: 'result', judgement: { key_claims: [{ evidence: [ref] }] } }
    assert.throws(() => restoreEvidenceValues(snapshot, invalid), /证据编号/)
  }
  assert.ok(evidenceReferences({ edr_detail: { rows: Array(100).fill(image.repeat(20)) } })
    .every(({ preview }, i, all) => all.length === 10 && preview.length === 121))
})

test('精简研判从同案冻结证据还原事实和目标，拒绝不存在的目标编号', () => {
  const destination = { ip: '198.51.100.21', port: 443 }
  const frozen = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { graph: { path_hints: [{ src_ip: '192.0.2.10', dst_ip: destination.ip, dst_ports: [443] }] } } }
  const snapshot = { route: 'full', targets: [{ ref: 'T001', ...destination }],
    references: evidenceReferences(frozen.enriched_context), files: { 'five-source-output.json': JSON.stringify(frozen) } }
  const decision = { verdict: '可疑', primary_result: '证据不足', confidence_score: 0.5, summary: '存在连接。归因仍缺乏证据。',
    facts: [{ ref: 'R002', text: '已观察到目标连接' }],
    path: [{ description: '发现目标连接', refs: ['R002', 'R003'] }],
    next_steps: [{ technique: 'T1078', technique_name: '有效账户', description: '核查是否继续使用账号' }],
    actions: [{ target_ref: 'T001', action: '核查目标连接', priority: 'P2', reason: '已观察到目标连接' }] }
  const invalid = { kind: 'result_v2', decision: { ...decision, actions: [{ ...decision.actions[0], target_ref: 'T002' }] } }
  assert.throws(() => restoreEvidenceValues(snapshot, invalid), /T002/u)
  assert.throws(() => restoreEvidenceValues(snapshot, { kind: 'result_v2', decision: {
    ...decision, path: [{ description: '发现目标连接', refs: ['R999'] }],
  } }), /R999.*未在本次取证登记/u)
  const outcome = { kind: 'result_v2', decision }
  restoreEvidenceValues(snapshot, outcome)
  assert.deepEqual(outcome.judgement.primary_claim, { type: '连接核查', result: '证据不足' })
  assert.deepEqual(outcome.judgement.verified_facts, [
    { id: 'F01', fact: '已观察到目标连接', source: 'graph' },
    { id: 'F02', fact: 'path_hints[0].dst_ports[0] = 443', source: 'graph' },
  ])
  assert.deepEqual(outcome.judgement.attack_chain_speculation.observed_path[0].fact_refs, ['F01', 'F02'])
  assert.deepEqual(outcome.judgement.attack_chain_speculation.possible_next_steps, [])
  assert.deepEqual(validateJudgement(outcome.judgement, frozen).result.verified_facts, outcome.judgement.verified_facts)
  assert.deepEqual(outcome.judgement.recommended_actions[0].target, destination)
  assert.deepEqual(outcome.judgement.rule_optimization_suggestions, [])
  const independent = { kind: 'result_v2', decision: { ...decision, chain_stage: '侦察', chain_support_refs: ['R001'] } }
  restoreEvidenceValues(snapshot, independent)
  const chain = independent.judgement.attack_chain_speculation
  assert.equal(chain.current_stage, '侦察')
  assert.deepEqual(chain.supporting_evidence, ['F03'])
  assert.deepEqual(chain.observed_path[0].fact_refs, ['F01', 'F02'])
  assert.throws(() => restoreEvidenceValues(snapshot, { kind: 'result_v2', decision: {
    ...decision, chain_support_refs: ['R999'],
  } }), /R999.*未在本次取证登记/u)
})

test('其他发现依其专属冻结引用核验，不按名称词表判断且不改变正式字段', () => {
  const frozen = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { graph: { observed: { count: 2, destination: '192.0.2.12' }, classification: '示例分类' },
      asset: { host_name: '测试资产' } } }
  const snapshot = { route: 'full', references: [
    { ref: 'R001', source: 'graph', field: 'observed.count' },
    { ref: 'R002', source: 'graph', field: 'observed.destination' },
    { ref: 'R003', source: 'asset', field: 'host_name' },
    { ref: 'R004', source: 'graph', field: 'observed.missing' },
    { ref: 'R005', source: 'graph', field: 'classification' },
  ] }
  // 分类值只是覆盖合同分支；使用普通观测数据，不为样例作真实安全定性。
  const decision = { verdict: '真实告警', primary_result: '证据不足', confidence_score: 0.8,
    summary: '校验测试使用两个已登记的连接字段。', path: [{ description: '观察到连接记录', refs: ['R001'] }],
    next_steps: [{ technique: 'test', technique_name: '后续核查', description: '核查目标状态' }],
    claims: [{ claim: '观察到两条连接记录', refs: ['R001', 'R002'], weight: 0.8 },
      { claim: '核对设备名称', refs: ['R003'], weight: 0.5 }],
    secondary: { type: '周期性连接', description: '在同一观察范围内记录到两条连接。', evidence_refs: ['R001', 'R002'] } }
  function evaluate(change = {}, secondaryChange = {}) {
    const outcome = { kind: 'result_v2', decision: { ...structuredClone(decision),
      secondary: { ...decision.secondary, ...secondaryChange }, ...change } }
    const cited = restoreEvidenceValues(snapshot, outcome, frozen)
    return validateJudgement(outcome.judgement, frozen, cited).result
  }
  assert.deepEqual(evaluate().secondary_findings, { type: '周期性连接', description: '在同一观察范围内记录到两条连接。' })
  assert.throws(() => evaluate({ verdict: '可疑' }), /只适用于真实告警/u)
  assert.throws(() => evaluate({}, { type: ' ' }), /类型或说明无效/u)
  assert.throws(() => evaluate({}, { evidence_refs: undefined }), /缺少直接支持该发现的证据编号/u)
  assert.throws(() => evaluate({}, { evidence_refs: ['R001', 'R001'] }), /不同的冻结证据编号/u)
  assert.throws(() => evaluate({}, { evidence_refs: ['R999'] }), /R999.*未在本次取证登记/u)
  assert.throws(() => evaluate({}, { evidence_refs: ['R004'] }), /原值无法与本案冻结证据核对/u)
  assert.throws(() => evaluate({}, { evidence_refs: ['R001', 'R003'] }), /未对应同一条支持主张/u)
  assert.throws(() => evaluate({}, { evidence_refs: ['R003'] }), /自身的引用缺少/u)
  assert.throws(() => evaluate({}, { evidence_refs: ['R005'] }), /不能只引用规则、分类或结论字段/u)
  assert.throws(() => evaluate({ secondary: undefined }), /真实告警需要支持的原主张或独立次要发现/u)
  assert.equal(evaluate({ verdict: '可疑', secondary: undefined }).secondary_findings, null)
})

test('真实 EDR GUID 留在事实中，未解析的内部实体编号仍会被拒绝', () => {
  const guid = '{8DDE3387-BE61-6AFB-E703-000000000000}'
  const frozen = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { edr_detail: { session_guid: guid } } }
  const snapshot = { route: 'full', references: evidenceReferences(frozen.enriched_context),
    files: { 'five-source-output.json': JSON.stringify(frozen) } }
  const fact = `EDR 会话编号为 ${guid}。`
  const outcome = { kind: 'result_v2', decision: { verdict: '误报', primary_result: '证据不足',
    confidence_score: 0.7, summary: '未观察到足以支持主张的行为。', facts: [{ ref: 'R001', text: fact }] } }
  restoreEvidenceValues(snapshot, outcome)
  assert.equal(validateJudgement(outcome.judgement, frozen).result.verified_facts[0].fact, fact)
  outcome.judgement.verified_facts[0].fact += '涉及 E1。'
  assert.throws(() => validateJudgement(outcome.judgement, frozen), /内部实体引用/)
})

for (const field of ['actions', 'decision']) test(`现行 LFX 冻结图按回执修正 ${field}，同案报告与 SOC 回写一致`, lfxTest, async () => {
  const { soc, calls } = fixture()
  const submit = publishedRunner(soc, undefined, 'test-model')
  const run_id = `run-${randomUUID()}`
  const evidence = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { graph: { path_hints: [{ src_ip: '192.0.2.10', dst_ip: '198.51.100.21', dst_ports: [443] }] } } }
  const raw = JSON.stringify(evidence)
  const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: 'full',
    files: { 'five-source-output.json': raw }, references: evidenceReferences(evidence.enriched_context),
    targets: [{ ref: 'T001', ip: '198.51.100.21', port: 443 }],
    fingerprints: Object.fromEntries(Object.values(config.connections).map(value => [value, value])),
    run: { schema_version: '1.0', incident_id: FIRST, run_id, judgement_id: `judgement-${FIRST}`, route: 'five_source',
      model: null, report_revision: 1, status: 'evidence_ready', input_sha256: createHash('sha256').update(raw).digest('hex') } }
  const repairs = new Map()
  async function execute(outcome) {
    const delivery = await submit('threat-judgement-submit', { run_id, outcome }, (id, name, referencedRun) => {
      if (id === 'threat-evidence') {
        assert.equal(name, 'threat-evidence-snapshot')
        return { body: JSON.stringify(snapshot) }
      }
      assert.deepEqual([id, name], ['threat-judgement-submit', 'threat-judgement-repair'])
      return repairs.get(referencedRun)
    })
    for (const artifact of delivery.artifacts.filter(item => item.internal)) repairs.set(delivery.result.run_id, artifact)
    return delivery
  }
  const action = { target_ref: 'T999', action: '核查目标连接', priority: 'P2', reason: '已观察到目标连接' }
  const decision = { verdict: '可疑', primary_result: '证据不足',
    confidence_score: 0.5, summary: '存在连接。归因仍缺乏证据。', facts: [{ ref: 'R002', text: '已观察到目标连接' }],
    path: [{ description: '观察到目标连接', refs: ['R002', 'R003'] }],
    next_steps: [{ technique: 'T1078', technique_name: '有效账户', description: '核查是否继续使用账号' }],
    actions: [{ ...action, target_ref: 'T001' }] }
  const invalid = field === 'actions' ? { ...decision, actions: [action] } : { ...decision, verdict: '真实告警' }
  const failed = await execute({ kind: 'result_v2', decision: invalid })
  assert.equal(failed.result.status, 'validation_failed')
  assert.equal(failed.result.repair_field, field)
  assert.equal(calls.length, 0)
  const repair = { kind: 'repair_v2', failed_run_id: failed.result.run_id,
    patch: { [field]: field === 'actions' ? decision.actions : decision } }
  await assert.rejects(execute({ ...repair, patch: { facts: [] } }), /校验回执/u)
  const completed = await execute(repair)
  assert.equal(completed.result.status, 'completed', JSON.stringify(completed.result))
  await assert.rejects(execute(repair), /已受理修正/u)
  const writes = calls.filter(([name]) => [WRITE, FAIL].includes(name))
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], WRITE)
  assert.equal(writes[0][1].body.model, 'test-model')
  assert.equal(writes[0][1].body.resultJson.model, 'test-model')
  assert.equal(writes[0][1].body.reportHtml, completed.artifacts.find(item => item.id === `report-${run_id}`).body)
  assert.match(writes[0][1].body.reportHtml, /path_hints\[0\]\.dst_ports\[0\] = 443/u)
  assert.doesNotMatch(writes[0][1].body.reportHtml, /核查是否继续使用账号/u)
})

test('草稿允许按回执补独立发现引用，且仅写回一次原报告', {
  ...lfxTest, skip: lfxTest.skip || process.env.THREAT_TEST_CANDIDATE !== '1',
}, async () => {
  const { soc, calls } = fixture()
  const execute = publishedRunner(soc)
  const run_id = `run-${randomUUID()}`
  const evidence = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { graph: { observed: { count: 2 } } } }
  const raw = JSON.stringify(evidence)
  const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: 'full',
    files: { 'five-source-output.json': raw }, references: evidenceReferences(evidence.enriched_context),
    fingerprints: Object.fromEntries(Object.values(config.connections).map(value => [value, value])),
    run: { incident_id: FIRST, run_id, judgement_id: `judgement-${FIRST}`, input_sha256: createHash('sha256').update(raw).digest('hex') } }
  const decision = { verdict: '真实告警', primary_result: '证据不足', confidence_score: 0.8,
    summary: '合成测试：观察到两条连接。', path: [{ description: '两条连接记录', refs: ['R001'] }],
    next_steps: [{ technique: 'test', technique_name: '后续核查', description: '核查目标状态' }],
    claims: [{ claim: '观察到两条连接', refs: ['R001'], weight: 0.8 }],
    secondary: { type: '周期性连接', description: '同一观察范围内有两条连接记录。' } }
  let repair
  const run = outcome => execute('threat-judgement-submit', { run_id, outcome }, (id, name, ref) => {
    if (id === 'threat-evidence') {
      assert.equal(name, 'threat-evidence-snapshot')
      return { body: JSON.stringify(snapshot) }
    }
    assert.deepEqual([id, name, ref], ['threat-judgement-submit', 'threat-judgement-repair', repair.result.run_id])
    return repair.artifacts.find(item => item.internal)
  })
  repair = await run({ kind: 'result_v2', decision })
  assert.equal(repair.result.status, 'validation_failed')
  assert.equal(repair.result.repair_field, 'decision')
  assert.match(repair.result.error, /缺少直接支持该发现的证据编号.*请按回执修正，不必删除发现.*保留已观察事实.*不可仅省略/u)
  assert.equal(calls.length, 0)
  const correction = { kind: 'repair_v2', failed_run_id: repair.result.run_id,
    patch: { decision: { ...decision, secondary: { ...decision.secondary, evidence_refs: ['R001'] } } } }
  const completed = await run(correction)
  assert.equal(completed.result.status, 'completed', JSON.stringify(completed.result))
  const [[operation, write]] = calls
  assert.equal(operation, WRITE)
  assert.equal(calls.length, 1)
  assert.deepEqual(write.body.resultJson.result.secondary_findings, decision.secondary)
  assert.equal(write.body.reportHtml, completed.artifacts.find(item => item.id === `report-${run_id}`).body)
  await assert.rejects(run(correction), /已受理修正/u)
  assert.equal(calls.length, 1)
})

for (const primarySupported of [true, false]) test(`草稿首次提交保留整案摘要（原主张${primarySupported ? '获支持' : '证据不足'}）`, {
  ...lfxTest, skip: lfxTest.skip || process.env.THREAT_TEST_CANDIDATE !== '1',
}, async () => {
  const { soc, calls } = fixture()
  const execute = publishedRunner(soc)
  const run_id = `run-${randomUUID()}`
  // 仅用普通设备记录覆盖参数和回写分支，不用此样例判断攻击是否成立。
  const evidence = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '设备活动核查', primary_entity: { asset_id: '1' } } },
    enriched_context: { graph: { observed: { count: 2 } },
      edr_detail: { assets: [{ asset_id: '1', activity_segments: [{ scope: 'anchor', other_activities: [{ status: '已登记' }] }] }] } } }
  const raw = JSON.stringify(evidence)
  const references = evidenceReferences(evidence.enriched_context)
  const ref = field => references.find(row => row.field === field).ref
  const eventRef = ref('assets[0].activity_segments[0].other_activities[0].status'), connectionRef = ref('observed.count')
  const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: 'full', references,
    files: { 'five-source-output.json': raw },
    fingerprints: Object.fromEntries(Object.values(config.connections).map(value => [value, value])),
    run: { incident_id: FIRST, run_id, judgement_id: `judgement-${FIRST}`, input_sha256: createHash('sha256').update(raw).digest('hex') } }
  const summary = primarySupported ? '合成测试：主设备活动已有登记；另观察到两条连接，具体用途未核实。'
    : '合成测试：原主张未获证实；两条连接记录用于验证独立发现分支。'
  const finding = { type: '周期性连接', description: '同一观察范围内有两条连接记录。' }
  const decision = { verdict: '真实告警', primary_result: primarySupported ? '支持' : '证据不足', confidence_score: 0.8, summary,
    facts: [{ ref: connectionRef, text: '观察到两条连接。' }], path: [{ description: '观察记录', refs: [connectionRef] }],
    claims: primarySupported ? [{ claim: '主设备活动已有登记', refs: [eventRef], weight: 0.8 }]
      : [{ claim: '观察到两条连接', refs: [connectionRef], weight: 0.8 }],
    next_steps: [{ technique: 'test', technique_name: '后续核查', description: '核查连接用途' }],
    ...(primarySupported ? {} : { secondary: { ...finding, evidence_refs: [connectionRef] } }) }
  const completed = await execute('threat-judgement-submit', { run_id, outcome: { kind: 'result_v2', decision } }, (id, name) => {
    assert.deepEqual([id, name], ['threat-evidence', 'threat-evidence-snapshot'])
    return { body: JSON.stringify(snapshot) }
  })
  assert.equal(completed.result.status, 'completed', JSON.stringify(completed.result))
  assert.equal(completed.artifacts.some(item => item.internal), false)
  assert.deepEqual(calls.map(([op]) => op), [WRITE])
  const { body } = calls[0][1]
  assert.equal(body.resultJson.result.reasoning_summary, summary)
  assert.equal(body.resultJson.result.primary_claim.result, decision.primary_result)
  assert.deepEqual(body.resultJson.result.secondary_findings, primarySupported ? null : finding)
  assert.equal(body.reportHtml, completed.artifacts.find(item => item.id === `report-${run_id}`).body)
  assert.match(body.reportHtml, /两条连接/u)
})

test('旧快判快照无需 Python 即可交付，错误引用无写入，终态只回写一次并保留回执未知', async t => {
  const originalPython = process.env.HEP_PYTHON
  t.after(() => {
    if (originalPython === undefined) delete process.env.HEP_PYTHON
    else process.env.HEP_PYTHON = originalPython
  })
  for (const lostWrite of [false, true]) {
    process.env.HEP_PYTHON = '/nonexistent/threat-worker'
    const f = fixture({ lostWrite }), prepare = prepareEvidence(f.soc), submit = submitJudgement(f.soc)
    const signal = AbortSignal.timeout(10_000)
    async function context(workflow) {
      return { shared: await workflow.prepare({}, config, signal), signal, sessionScoped: true,
        runId: `run-${randomUUID()}`, nodeId: 'result', call: fn => fn(), progress() {} }
    }
    const prepared = await context(prepare)
    const claimed = await prepare.components.claim({ incident_id: FIRST }, config, prepared)
    assert.equal(claimed.phase, 'basic')
    const planned = await prepare.components.planAlerts(claimed, config, prepared)
    await Promise.all(planned.items.map(item => prepare.components.readBatch({ item }, config, prepared)))
    const basic = await prepare.components.basic(planned, config, prepared)
    assert.equal(basic.phase, 'freeze')
    const evidence = await prepare.components.freeze(basic, config, prepared)
    assert.equal(evidence.status, 'fast')
    assert.equal(evidence.claim_status, 'claimed')
    const [snapshot] = prepare.artifacts(evidence, prepared)
    assert.equal(snapshot.internal, true)
    const input = { run_id: evidence.run_id, outcome: { kind: 'fast' } }
    await assert.rejects(submit.components.loadSnapshot(input, config, await context(submit)), /原取证会话权限/)
    let terminal
    async function execute(request, algorithm = JSON.parse(snapshot.body).algorithm) {
      const delivery = await context(submit)
      delivery.inputArtifact = (id, name) => {
        assert.deepEqual([id, name], ['threat-evidence', snapshot.id])
        return { ...snapshot, body: JSON.stringify({ ...JSON.parse(snapshot.body), algorithm }) }
      }
      delivery.once = async (_key, call) => terminal ??= { state: 'responded', result: await call(), runId: delivery.runId }
      const loaded = await submit.components.loadSnapshot(request, config, delivery)
      const validated = await submit.components.validate(loaded, config, delivery)
      if (validated.phase === 'invalid') return { result: submit.components.finishInvalid(validated, config, delivery), delivery }
      const written = await submit.components.write(validated, config, delivery)
      const finish = written.phase === 'prior' ? submit.components.finishPrior : submit.components.deliver
      return { result: finish(written, config, delivery), delivery }
    }
    await assert.rejects(execute({ ...input, run_id: `run-${randomUUID()}` }), /冻结证据/)
    await assert.rejects(execute(input, '0'.repeat(64)), /算法/)
    const validation = await execute({ ...input, outcome: { kind: 'failure', reason: 'NoValidJudgement' } })
    assert.equal(validation.result.status, 'validation_failed')
    assert.deepEqual(f.calls.filter(([name]) => [WRITE, FAIL].includes(name)), [])
    const previousAlgorithm = '1b84c40f966994163dceb4bf8f7939ff7f133003ca5d63204da2073681fcaa32'
    const { result: receipt, delivery } = await (lostWrite ? execute(input) : execute(input, previousAlgorithm))
    assert.equal(receipt.status, lostWrite ? 'unknown' : 'completed')
    const { result: replay } = await execute(input)
    assert.equal(replay.status, lostWrite ? 'unknown' : 'duplicate')
    assert.equal(replay.original_run_id, delivery.runId)
    const writes = f.calls.filter(([name]) => [WRITE, FAIL].includes(name))
    assert.equal(writes.length, 1)
    assert.equal(writes[0][0], WRITE)
    const writeback = writes[0][1].body
    assert.equal(writeback.runId, evidence.run_id)
    assert.equal(writeback.route, 'fast_classification')
    assert.equal(writeback.llmInvoked, false)
    assert.equal(writeback.verdict, evidence.verdict)
    assert.equal(writeback.validationStatus, 'not_applicable_fast_classification')
    assert.equal(writeback.resultJson.incident_id, FIRST)
    assert.equal(writeback.resultJson.delivery, undefined)
    assert.match(writeback.reportHtml, /名单及证据明细/u)
    assert.doesNotMatch(receipt.results[0].delivery.markdown, /run-[a-z0-9-]{36}/u)
    assert.equal(submit.artifacts(receipt, delivery)[0].body, writeback.reportHtml)
  }
})

test('LFX 有界批次读取本案告警，保留乱序回执和来源失败', lfxTest, async () => {
  const { soc } = fixture()
  const calls = [], replies = []
  let inFlight = 0, peak = 0
  const delayed = Object.assign(async (connection, name, args, ...rest) => {
    if (name === 'get_correlate_incident_by_incident_id') {
      return resource({ incidentId: FIRST, incidentType: '资产状态异常提醒', affectedAssetId: 2,
        contributingAlertsJson: JSON.stringify(['one', 'two', 'three'].map(alertId => ({ alertId }))) })
    }
    if (name !== 'get_detect_alert_by_alert_id') return soc(connection, name, args, ...rest)
    const id = args.alertId
    calls.push(id)
    peak = Math.max(peak, ++inFlight)
    try {
      await new Promise(resolve => setTimeout(resolve, id === 'one' ? 200 : 8))
      replies.push(id)
      if (id === 'two') return jsonTool({ code: 404 }, 404)
      return resource({ alert_id: id, source: 'EDR', affected_asset_id: 2,
        created_at: '2026-10-10T03:00:00Z', alert_type: '例行资产盘点记录',
        ocsf: { device: { hostname: 'inventory.example.test', asset: { uid: '2' } } } })
    } finally { --inFlight }
  }, soc)
  const progress = []
  const { result, artifacts: [snapshot] } = await publishedRunner(delayed, (event, id) => progress.push({ ...event, id }))
    ('threat-evidence', { incident_id: FIRST })
  assert.equal(result.status, 'fast')
  assert.ok(progress.some(event => event.id.endsWith('/alert-batch') && event.completed === 5 && event.total === 5))
  assert.deepEqual([...calls].sort(), ['one', 'three', 'two'])
  assert.equal(peak, 2)
  assert.ok(replies.indexOf('two') < replies.indexOf('one'))
  const { run } = JSON.parse(snapshot.body)
  assert.equal(run.incident_id, FIRST)
  assert.equal(run.mcp_failures, 1)
})

test('LFX 完整取证保留同案原值，限制模型回执大小并记录单项失败', lfxTest, async () => {
  const { soc } = fixture()
  const assetReads = operations.filter(op => op.path?.includes('{assetId}')).map(op => op.name)
  const tags = Array.from({ length: 20 }, (_, index) => `${index} ${'资产审计标签'.repeat(320)}`)
  const calls = [], progress = []
  let inFlight = 0, peak = 0
  const delayed = Object.assign(async (connection, name, args, ...rest) => {
    if (name === 'list_detect_whitelist') return resource([])
    if (assetReads.includes(name)) {
      calls.push([name, args])
      peak = Math.max(peak, ++inFlight)
      try {
        await new Promise(resolve => setTimeout(resolve, name === assetReads[0] ? 150 : 10))
        if (name === 'get_soc_asset_by_asset_id') {
          return resource({ assetId: 2, hostname: 'inventory.example.test', tagsJson: JSON.stringify(tags) })
        }
        if (name === 'get_soc_asset_importance') return jsonTool({ code: 404 }, 404)
        return resource([])
      } finally { --inFlight }
    }
    if (name === 'search_event') return jsonTool(payload({ hits: { hits: [], total: { value: 0, relation: 'eq' } } }))
    if (['get_correlate_intel_check', 'get_graph_flow_host_pair_ports', 'get_graph_lm_login_sequence'].includes(name)) return resource([])
    return soc(connection, name, args, ...rest)
  }, soc)
  const { result, artifacts: [snapshot] } = await publishedRunner(delayed, (event, id) => progress.push({ ...event, id }))
    ('threat-evidence', { incident_id: FIRST })
  assert.equal(result.status, 'full')
  assert.equal(result.evidence.unified_event_id, FIRST)
  assert.equal(result.evidence_sampled, true)
  assert.ok(Buffer.byteLength(JSON.stringify(result, null, 2)) <= 38_000)
  const frozen = JSON.parse(snapshot.body)
  const evidence = frozen.files['five-source-output.json']
  assert.deepEqual(JSON.parse(evidence).enriched_context.asset.entities[0].tags, tags)
  assert.equal(result.evidence_sha256, createHash('sha256').update(evidence).digest('hex'))
  assert.deepEqual(result.evidence_references.map(({ ref, source, field }) => ({ ref, source, field })), frozen.references)
  assert.equal(result.evidence.enriched_context.asset.entities[0].hostname, 'inventory.example.test')
  assert.deepEqual(calls.toSorted(([a], [b]) => a.localeCompare(b)), assetReads.toSorted().map(name => [name, { assetId: 2 }]))
  assert.ok(progress.some(event => event.id.endsWith('/asset-batch') && event.completed === 6 && event.total === 6))
  assert.equal(peak, 2)
  assert.equal(frozen.run.mcp_failures, 1)
})

test('LFX 批次并发读取名单首页，后续分页仍逐页核对', lfxTest, async () => {
  const { soc } = fixture()
  const listCalls = [], progress = []
  let inFlight = 0, peak = 0
  const delayed = Object.assign(async (connection, name, args, ...rest) => {
    if (!['list_detect_whitelist', 'get_correlate_threat_intel'].includes(name)) return soc(connection, name, args, ...rest)
    listCalls.push([name, args])
    if (args.pageNum === 2) return jsonTool(payload({ rows: [{ id: 201, enabled: false }], total: 201 }))
    peak = Math.max(peak, ++inFlight)
    try {
      await new Promise(resolve => setTimeout(resolve, 60))
      if (name === 'list_detect_whitelist') return await soc(connection, name, args, ...rest)
      return jsonTool(payload({ rows: Array.from({ length: 200 }, (_, index) => ({ id: index + 1, enabled: false })), total: 201 }))
    } finally { --inFlight }
  }, soc)
  const { result, artifacts: [snapshot] } = await publishedRunner(delayed, (event, id) => progress.push({ ...event, id }))
    ('threat-evidence', { incident_id: FIRST })
  assert.equal(result.status, 'fast')
  assert.equal(peak, 2)
  assert.deepEqual(listCalls.filter(([name]) => name === 'get_correlate_threat_intel').map(([, args]) => args),
    [{ pageNum: 1, pageSize: 200 }, { pageNum: 2, pageSize: 200 }])
  assert.equal(listCalls.filter(([name]) => name === 'list_detect_whitelist').length, 1)
  assert.ok(progress.some(event => event.id.endsWith('/alert-batch') && event.completed === 3 && event.total === 3))
  assert.equal(JSON.parse(snapshot.body).run.mcp_failures, 0)
})
