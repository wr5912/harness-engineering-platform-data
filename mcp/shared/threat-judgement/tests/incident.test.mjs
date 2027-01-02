import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { evidenceReferences, pythonFixture } from './python-fixture.mjs'

const program = process.env.HARNESS_PROGRAM_ROOT
assert.ok(program, '请从工作区环境入口运行编排测试')
const { resolveComposition } = await import(pathToFileURL(join(program, 'tests/support/composition-runtime.mjs')).href)
const { createCompositionProviderRegistry } = await import(pathToFileURL(join(program, 'packages/host/hep-mcp/src/composition-providers.ts')).href)
const { operations, algorithm: nativeEvidenceAlgorithm } = pythonFixture('bindings')

const FIRST = 'INC-20261010-000001'
const SECOND = 'INC-20261010-000002'
const THIRD = 'INC-20261010-000003'
const PENDING = 'get_correlate_incident_judge_pending'
const CLAIM = 'create_incident_judgement_claim'
const WRITE = 'update_incident_judgement_result'
const FAIL = 'create_correlate_incident_judgement_fail'
const config = { connections: Object.fromEntries(operations.map(({ alias }) => [alias, `ai-soc-${alias}`])) }
const transportMeta = status => ({ 'io.deepseek.dsh/openapi-response': { status } })
const payload = data => ({ code: 200, data })
const jsonTool = (body, status = 200) => ({ isError: status >= 400, _meta: transportMeta(status), content: [{ type: 'text', text: JSON.stringify(body) }] })
const resource = data => ({ contents: [{ mimeType: 'application/json', text: JSON.stringify(payload(data)) }] })

test('研判 Python 业务校验保留原值、超时和一次性结案边界', () => { pythonFixture('tests') })

function fixture(options = {}) {
  const calls = []
  let id = FIRST
  const fixtureCatalog = source => {
    const catalog = operations.filter(row => `ai-soc-${row.alias}` === source && row.name !== options.missing)
      .map(({ name, method, path, fields }) => ({ name, httpOperation: { method, path: path ?? `/fixture/${name}` }, inputSchema: { type: 'object',
        ...(fields ? { properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])), required: Object.keys(fields) } : {}) } }))
    return options.catalog?.(catalog, source) ?? catalog
  }
  const soc = Object.assign(async (connection, name, args, signal, fingerprint) => {
    signal.throwIfAborted()
    assert.equal(fingerprint, connection)
    calls.push([name, structuredClone(args)])
    if (name === PENDING) {
      assert.deepEqual(args, { pageNum: 1, pageSize: 5, previewPriority: false })
      return typeof options.queue === 'function' ? options.queue() : options.queue ?? resource({ rows: [], total: 0 })
    }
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
    catalog: async (source, names, signal, expected) => {
      signal.throwIfAborted()
      assert.equal(source, expected)
      return fixtureCatalog(source).filter(entry => names.includes(entry.name))
    },
  })
  return { calls, soc }
}

const lfxTest = { skip: !process.env.HEP_LFX_PYTHON, timeout: 90_000 }

function publishedRunner(soc, progress = () => {}, callerModel) {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
  const configurations = new Map(['threat-evidence', 'threat-judgement-submit'].map(id =>
    [id, catalog.compositions.find(entry => entry.id === id).published]))
  const provider = configurations.get('threat-evidence').provider
  assert.deepEqual(configurations.get('threat-judgement-submit').provider, provider)
  const providers = createCompositionProviderRegistry('threat-judgement-offline-fixture')
  providers.register({
    ...provider,
    contractVersion: 1,
    ownerId: 'threat-judgement-offline-fixture',
    lfxWorkflows: [...configurations.keys()],
    runtime: { lfxAdapter: soc },
  })
  const terminal = new Map()
  const signal = AbortSignal.timeout(80_000)
  return async (id, input, inputArtifact, sessionScoped = true) => {
    const { config, workflow } = await resolveComposition(root, configurations.get(id), catalog,
      { providerSnapshot: providers.snapshot }, { published: true })
    const runId = 'run-' + randomUUID()
    const staged = [], failures = []
    const context = {
      runId, signal, sessionScoped, nodeId: 'root', call: fn => fn(), inputArtifact, callerModel,
      progress(event) {
        progress(event, this.nodeId)
        if (event.status === 'failed') failures.push(event.error)
      },
      shared: await workflow.prepare(input, config, signal),
      stageArtifact(artifact) { staged.push(artifact) },
      async once(key, call) {
        if (!terminal.has(key)) terminal.set(key, { state: 'responded', runId, result: await call() })
        return terminal.get(key)
      },
    }
    try {
      const result = await workflow.execute(input, config, context)
      return { result, artifacts: staged }
    } catch (error) {
      if (failures.at(-1)) throw new Error(failures.at(-1), { cause: error })
      throw error
    }
  }
}

test('LFX 待研判选案仅跳过已明确冲突的认领，歧义回执停止后续写入', lfxTest, async () => {
  const row = incidentId => ({ incidentId, queueMode: 'ENFORCE', queueState: 'ELIGIBLE' })
  const queue = resource({ rows: [row(FIRST), row(SECOND)], total: 2 })
  let reads = 0
  const confirmed = fixture({
    queue: () => ++reads === 1 ? queue : resource({ rows: [row(THIRD), row(SECOND)], total: 2 }),
    conflict: FIRST,
    catalog: entries => [...entries, ...entries.filter(entry => entry.name === PENDING)
      .map(entry => ({ ...entry, uriTemplate: entry.httpOperation.path + '{?pageNum,pageSize,previewPriority}' }))],
  })
  const completed = await publishedRunner(confirmed.soc)('threat-evidence', { next_pending: true })
  assert.equal(completed.result.incident_id, THIRD)
  assert.equal(completed.result.status, 'fast')
  assert.deepEqual(confirmed.calls.slice(0, 4).map(([name, args]) => args.incidentId ?? name), [PENDING, FIRST, PENDING, THIRD])
  const unchanged = fixture({ queue, conflict: FIRST })
  assert.equal((await publishedRunner(unchanged.soc)('threat-evidence', { next_pending: true })).result.status, 'claim_conflict')
  assert.deepEqual(unchanged.calls.map(([name, args]) => args.incidentId ?? name), [PENDING, FIRST, PENDING, PENDING])
  for (const body of [{ msg: 'Conflict' }, { code: 409, truncated: true }, { code: 409, data: { judgementId: 'conflicting' } }]) {
    const unknown = fixture({ queue, claimReply: jsonTool(body, 409) })
    assert.equal((await publishedRunner(unknown.soc)('threat-evidence', { next_pending: true })).result.status, 'unknown')
    assert.deepEqual(unknown.calls.map(([name]) => name), [PENDING, CLAIM])
  }
  for (const data of [{ _truncated: true, rows: [] }, { rows: [row(FIRST)], total: 2 },
    { rows: [row(FIRST), row(FIRST)], total: 2 }, { rows: [{ ...row(FIRST), queueMode: 'OBSERVE' }], total: 1 }]) {
    const invalid = fixture({ queue: resource(data) })
    assert.equal((await publishedRunner(invalid.soc)('threat-evidence', { next_pending: true })).result.status, 'select_failed')
    assert.deepEqual(invalid.calls.map(([name]) => name), [PENDING])
  }
  const unavailable = fixture({ queue: jsonTool({ code: 503, msg: 'API Key 认证服务暂不可用' }, 503) })
  const rejected = await publishedRunner(unavailable.soc)('threat-evidence', { next_pending: true })
  assert.equal(rejected.result.status, 'select_failed')
  assert.equal(rejected.result.delivery.markdown, 'SOC 待研判列表查询失败：SOC API Key 认证服务暂不可用（错误码 503）。本轮未认领事件。')
  assert.deepEqual(unavailable.calls.map(([name]) => name), [PENDING])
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
    const { soc, calls } = fixture({ lostWrite, catalog(entries, source) {
      assert.equal(source, 'ai-soc-correlate')
      for (const entry of entries) if (entry.name === FAIL) entry.inputSchema.properties.traceId = { type: 'string' }
      return entries
    } })
    const execute = publishedRunner(soc)
    const run_id = `run-${randomUUID()}`
    const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: lostWrite ? 'failure' : 'full', files: {},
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

for (const field of ['actions', 'decision']) test(`现行 LFX 冻结图按回执修正 ${field}，同案报告与 SOC 回写一致`, lfxTest, async () => {
  const { soc, calls } = fixture()
  const submit = publishedRunner(soc, undefined, 'test-model')
  const run_id = `run-${randomUUID()}`
  const evidence = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { graph: { path_hints: [{ src_ip: '192.0.2.10', dst_ip: '198.51.100.21', dst_ports: [443] }] } } }
  const raw = JSON.stringify(evidence)
  const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: 'full',
    files: { 'five-source-output.json': raw }, references: await evidenceReferences(evidence.enriched_context),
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
    claims: [{ claim: '观察到目标连接', refs: ['R002'], weight: 0.5 }],
    findings: [{ type: '可疑连接', nature: '可疑异常', description: '观察到目标连接，尚无法判断其用途。', evidence_refs: ['R002'] }],
    next_steps: [{ technique: 'T1078', technique_name: '有效账户', description: '核查是否继续使用账号' }],
    actions: [{ ...action, target_ref: 'T001' }] }
  const invalid = field === 'actions' ? { ...decision, actions: [action] } : { ...decision, verdict: '真实告警' }
  const failed = await execute({ kind: 'result_v3', decision: invalid })
  assert.equal(failed.result.status, 'validation_failed')
  assert.equal(failed.result.repair_field, field)
  assert.equal(calls.length, 0)
  const repair = { kind: 'repair_v3', failed_run_id: failed.result.run_id,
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

test('同案快判交付核对原会话、快照算法与终态只写一次', lfxTest, async () => {
  for (const lostWrite of [false, true]) {
    const f = fixture({ lostWrite })
    const run = publishedRunner(f.soc)
    const evidence = await run('threat-evidence', { incident_id: FIRST })
    const [snapshot] = evidence.artifacts
    const input = { run_id: evidence.result.run_id, outcome: { kind: 'fast' } }
    const execute = (value, algorithm = JSON.parse(snapshot.body).algorithm, scoped = true) =>
      run('threat-judgement-submit', value, (id, name, referencedRun) => {
        assert.deepEqual([id, name, referencedRun], ['threat-evidence', snapshot.id, value.run_id])
        return { ...snapshot, body: JSON.stringify({ ...JSON.parse(snapshot.body), algorithm }) }
      }, scoped)
    await assert.rejects(execute(input, nativeEvidenceAlgorithm, false), /原取证会话权限/u)
    await assert.rejects(execute({ ...input, run_id: `run-${randomUUID()}` }), /冻结证据/u)
    await assert.rejects(execute(input, '0'.repeat(64)), /算法/u)
    const wrongOutcome = await execute({ ...input, outcome: { kind: 'failure', reason: 'NoValidJudgement' } })
    assert.equal(wrongOutcome.result.status, 'validation_failed')
    assert.deepEqual(f.calls.filter(([name]) => [WRITE, FAIL].includes(name)), [])
    const previousAlgorithm = '1b84c40f966994163dceb4bf8f7939ff7f133003ca5d63204da2073681fcaa32'
    await assert.rejects(execute(input, previousAlgorithm), /算法/u)
    const delivery = await execute(input)
    assert.equal(delivery.result.status, lostWrite ? 'unknown' : 'completed')
    const replay = await execute(input)
    assert.equal(replay.result.status, lostWrite ? 'unknown' : 'duplicate')
    assert.equal(replay.result.original_run_id, delivery.result.run_id)
    const writes = f.calls.filter(([name]) => [WRITE, FAIL].includes(name))
    assert.equal(writes.length, 1)
    const [[operation, request]] = writes
    assert.equal(operation, WRITE)
    assert.equal(request.body.runId, evidence.result.run_id)
    assert.equal(request.body.route, 'fast_classification')
    assert.equal(request.body.llmInvoked, false)
    assert.equal(request.body.verdict, evidence.result.verdict)
    assert.equal(request.body.validationStatus, 'not_applicable_fast_classification')
    assert.equal(request.body.resultJson.incident_id, FIRST)
    assert.equal(request.body.resultJson.delivery, undefined)
    assert.match(request.body.reportHtml, /名单及证据明细/u)
    assert.doesNotMatch(delivery.result.results[0].delivery.markdown, /run-[a-z0-9-]{36}/u)
    assert.equal(delivery.artifacts[0].body, request.body.reportHtml)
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

test('冻结编排允许按回执补独立发现引用，且仅写回一次原报告', lfxTest, async () => {
  const { soc, calls } = fixture()
  const execute = publishedRunner(soc)
  const run_id = `run-${randomUUID()}`
  const evidence = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '连接核查' } },
    enriched_context: { graph: { observed: { count: 2 } } } }
  const raw = JSON.stringify(evidence)
  const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: 'full',
    files: { 'five-source-output.json': raw }, references: await evidenceReferences(evidence.enriched_context),
    fingerprints: Object.fromEntries(Object.values(config.connections).map(value => [value, value])),
    run: { incident_id: FIRST, run_id, judgement_id: `judgement-${FIRST}`, input_sha256: createHash('sha256').update(raw).digest('hex') } }
  const decision = { verdict: '真实告警', primary_result: '证据不足', confidence_score: 0.8,
    summary: '合成测试：观察到两条连接。', path: [{ description: '两条连接记录', refs: ['R001'] }],
    next_steps: [{ technique: 'test', technique_name: '后续核查', description: '核查目标状态' }],
    claims: [{ claim: '观察到两条连接', refs: ['R001'], weight: 0.8 }],
    findings: [{ type: '周期性连接', nature: '已确认攻击', description: '同一观察范围内有两条连接记录。', evidence_refs: ['R001'] }] }
  let repair
  const run = outcome => execute('threat-judgement-submit', { run_id, outcome }, (id, name, ref) => {
    if (id === 'threat-evidence') {
      assert.equal(name, 'threat-evidence-snapshot')
      return { body: JSON.stringify(snapshot) }
    }
    assert.deepEqual([id, name, ref], ['threat-judgement-submit', 'threat-judgement-repair', repair.result.run_id])
    return repair.artifacts.find(item => item.internal)
  })
  repair = await run({ kind: 'result_v3', decision })
  assert.equal(repair.result.status, 'validation_failed')
  assert.equal(repair.result.repair_field, 'decision')
  assert.match(repair.result.error, /findings\[0\].*须直接引用于 facts/u)
  assert.equal(calls.length, 0)
  const correction = { kind: 'repair_v3', failed_run_id: repair.result.run_id,
    patch: { decision: { ...decision, facts: [{ ref: 'R001', text: '冻结记录的连接计数为二。' }] } } }
  const completed = await run(correction)
  assert.equal(completed.result.status, 'completed', JSON.stringify(completed.result))
  const [[operation, write]] = calls
  assert.equal(operation, WRITE)
  assert.equal(calls.length, 1)
  assert.deepEqual(write.body.resultJson.result.findings, [{ type: '周期性连接', nature: '已确认攻击',
    description: decision.findings[0].description, evidence: [{ source: 'graph', field: 'observed.count', value: 2 }] }])
  assert.match(write.body.reportHtml, /攻击与异常行为发现[\s\S]*周期性连接[\s\S]*已确认攻击/u)
  assert.equal(write.body.reportHtml, completed.artifacts.find(item => item.id === `report-${run_id}`).body)
  await assert.rejects(run(correction), /已受理修正/u)
  assert.equal(calls.length, 1)
})

for (const primarySupported of [true, false]) test(`首次提交保留整案摘要（原主张${primarySupported ? '获支持' : '证据不足'}）`, lfxTest, async () => {
  const { soc, calls } = fixture()
  const execute = publishedRunner(soc)
  const run_id = `run-${randomUUID()}`
  // 仅用普通设备记录覆盖参数和回写分支，不用此样例判断攻击是否成立。
  const evidence = { unified_event_id: FIRST, event_snapshot: { judgement_target: { claim_type: '设备活动核查', primary_entity: { asset_id: '1' } } },
    enriched_context: { graph: { observed: { count: 2 } },
      edr_detail: { assets: [{ asset_id: '1', activity_segments: [{ scope: 'anchor', other_activities: [{ status: '已登记' }] }] }] } } }
  const raw = JSON.stringify(evidence)
  const references = await evidenceReferences(evidence.enriched_context)
  const ref = field => references.find(row => row.field === field).ref
  const eventRef = ref('assets[0].activity_segments[0].other_activities[0].status'), connectionRef = ref('observed.count')
  const snapshot = { contract: 1, algorithm: nativeEvidenceAlgorithm, route: 'full', references,
    files: { 'five-source-output.json': raw },
    fingerprints: Object.fromEntries(Object.values(config.connections).map(value => [value, value])),
    run: { incident_id: FIRST, run_id, judgement_id: `judgement-${FIRST}`, input_sha256: createHash('sha256').update(raw).digest('hex') } }
  const summary = primarySupported ? '合成测试：主设备活动已有登记；另观察到两条连接，具体用途未核实。'
    : '合成测试：原主张未获证实；两条连接记录用于验证独立发现分支。'
  const finding = { type: '周期性连接', nature: '已确认攻击', description: '同一观察范围内有两条连接记录。' }
  const decision = { verdict: '真实告警', primary_result: primarySupported ? '支持' : '证据不足', confidence_score: 0.8, summary,
    facts: [{ ref: connectionRef, text: '观察到两条连接。' }], path: [{ description: '观察记录', refs: [connectionRef] }],
    claims: [{ claim: '观察到两条连接', refs: [connectionRef], weight: 0.8 },
      ...(primarySupported ? [{ claim: '主设备活动已有登记', refs: [eventRef], weight: 0.8 }] : [])],
    next_steps: [{ technique: 'test', technique_name: '后续核查', description: '核查连接用途' }],
    findings: [{ ...finding, evidence_refs: [connectionRef] }] }
  const completed = await execute('threat-judgement-submit', { run_id, outcome: { kind: 'result_v3', decision } }, (id, name) => {
    assert.deepEqual([id, name], ['threat-evidence', 'threat-evidence-snapshot'])
    return { body: JSON.stringify(snapshot) }
  })
  assert.equal(completed.result.status, 'completed', JSON.stringify(completed.result))
  assert.equal(completed.artifacts.some(item => item.internal), false)
  assert.deepEqual(calls.map(([op]) => op), [WRITE])
  const { body } = calls[0][1]
  assert.equal(body.resultJson.result.reasoning_summary, summary)
  assert.equal(body.resultJson.result.primary_claim.result, decision.primary_result)
  assert.deepEqual(body.resultJson.result.findings, [{ ...finding, evidence: [{ source: 'graph', field: 'observed.count', value: 2 }] }])
  assert.ok(body.reportHtml.includes(finding.type))
  assert.equal(body.reportHtml, completed.artifacts.find(item => item.id === `report-${run_id}`).body)
  assert.match(body.reportHtml, /两条连接/u)
})
