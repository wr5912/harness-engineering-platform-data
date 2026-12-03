import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fixedOperation, operations } from '../soc.ts'
import { evidenceReferences, prepareEvidence, restoreEvidenceValues, submitJudgement } from '../split.ts'
import { startWorker } from '../worker.ts'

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

function fixture(options = {}) {
  const calls = []
  let id = FIRST
  const soc = Object.assign(async (connection, name, args, signal, fingerprint) => {
    signal.throwIfAborted()
    assert.equal(fingerprint, connection)
    calls.push([name, structuredClone(args)])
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
    if (name === WRITE && options.lostWrite) throw new Error('模拟结果回执丢失')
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

test('拆分流程冻结快判，错误引用无写入，终态只回写一次并保留回执未知', async () => {
  for (const lostWrite of [false, true]) {
    const f = fixture({ lostWrite }), prepare = prepareEvidence(f.soc), submit = submitJudgement(f.soc)
    const signal = AbortSignal.timeout(10_000)
    async function context(workflow) {
      return { shared: await workflow.prepare({}, config, signal), signal, sessionScoped: true,
        runId: `run-${randomUUID()}`, nodeId: 'result', call: fn => fn(), progress() {} }
    }
    const prepared = await context(prepare)
    const claimed = await prepare.components.claim({ incident_id: FIRST }, config, prepared)
    assert.equal(claimed.phase, 'basic')
    const basic = await prepare.components.basic(claimed, config, prepared)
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
    await assert.rejects(execute({ ...input, outcome: { kind: 'result', evidence_sha256: '0'.repeat(64) } }), /证据指纹/)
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
    assert.equal(submit.artifacts(receipt, delivery)[0].body, writes[0][1].body.reportHtml)
  }
})

test('只读取证共享两路并发，乱序告警回执仍按原案证据归档', async () => {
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
      await new Promise(resolve => setTimeout(resolve, id === 'one' ? 80 : 8))
      replies.push(id)
      return resource({ alert_id: id, source: 'EDR', affected_asset_id: 2,
        created_at: '2026-10-10T03:00:00Z', alert_type: '例行资产盘点记录',
        ocsf: { device: { hostname: 'inventory.example.test', asset: { uid: '2' } } } })
    } finally { --inFlight }
  }, soc)
  const prepare = prepareEvidence(delayed), signal = AbortSignal.timeout(3_000)
  const context = { shared: await prepare.prepare({}, config, signal), signal, sessionScoped: true,
    runId: 'run-' + randomUUID(), nodeId: 'basic', call: fn => fn(), progress() {} }
  const claimed = await prepare.components.claim({ incident_id: FIRST }, config, context)
  const basic = await prepare.components.basic(claimed, config, context)
  const result = await prepare.components.freeze(basic, config, context)
  assert.equal(result.status, 'fast')
  assert.deepEqual([...calls].sort(), ['one', 'three', 'two'])
  assert.equal(peak, 2)
  assert.ok(replies.indexOf('two') < replies.indexOf('one'))
  const [snapshot] = prepare.artifacts(result, context)
  assert.equal(JSON.parse(snapshot.body).run.incident_id, FIRST)
})

test('进程回调身份重复或帧超限时中止阶段及在途读取', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threat-callback-test-'))
  try {
    for (const extra of ['print(frame, flush=True)', 'sys.stdout.write("x" * (16 * 1024 * 1024) + "\\n")']) {
      await writeFile(join(root, 'composition_pipeline.py'), [
        'import json, sys', 'input()', 'input()',
        'frame = json.dumps(dict(kind="soc", value=dict(id=1, payload={}, timeout=10)))',
        'print(frame, flush=True)', extra, 'sys.stdout.flush()', 'input()',
      ].join('\n'))
      const dispatched = []
      const worker = startWorker(root, { incident_id: FIRST, run_id: 'run-test' }, AbortSignal.timeout(3_000),
        (_payload, _timeout, signal) => new Promise((_, reject) => {
          dispatched.push(signal)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }), 2)
      try {
        await assert.rejects(worker.step('basic'), /案内阶段未返回/)
        assert.equal(dispatched.length, 1)
        assert.equal(dispatched[0].aborted, true)
      } finally { await worker.close() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
