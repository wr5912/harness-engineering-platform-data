import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { create, incidentIds } from '../src/index.ts'
import { fixedOperation, operations } from '../src/soc.ts'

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
  const calls = [], nodes = [], models = []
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
    threatModelRoute: async () => ({ provider: 'fixture', model: 'fixture-model' }),
    inferThreatFrozen: async (...args) => { models.push(args); assert.fail('快判与拒领不请求模型') },
  })
  async function run(input = { incident_id: FIRST }, parent) {
    const workflow = create(soc), signal = AbortSignal.timeout(10_000)
    const shared = await workflow.prepare(input, config, signal, parent)
    const context = { shared, signal, runId: `run-${randomUUID()}`, nodeId: 'root', call: fn => fn(), progress: value => nodes.push(value) }
    const { components } = workflow
    const { items } = await components.prepareBatch(input, config, context)
    const results = []
    for (const [index, item] of items.entries()) {
      let state = await components.claim({ items, item, index }, config, context)
      while (state.phase !== 'finish') state = await components[state.phase](state, config, context)
      results.push(await components.finish(state, config, context))
    }
    const result = await components.finishBatch({ items: results }, config, context)
    return { result, artifacts: workflow.artifacts(result, context), shared }
  }
  return { run, calls, models, nodes }
}

test('单件与批量互斥、保序去重，禁止缩短或改写事件 ID', () => {
  assert.deepEqual(incidentIds({ incident_ids: [SECOND, FIRST, SECOND] }), [SECOND, FIRST])
  for (const invalid of [{}, { incident_id: `${FIRST} ` }, { incident_ids: [] }, { incident_id: FIRST, incident_ids: [FIRST] }]) {
    assert.throws(() => incidentIds(invalid))
  }
})

test('认领冲突与下一件快判各一次，结果回写与同次报告的 UTF-8 字节完全一致', async () => {
  const f = fixture({ conflict: FIRST }), { result, artifacts } = await f.run({ incident_ids: [FIRST, SECOND, FIRST] })
  const [first, second] = result.results
  assert.deepEqual([first.incident_id, first.status, first.claim_status, first.error_code, first.skip_pending_candidate], [FIRST, 'claim_failed', 'rejected', 409, true])
  assert.deepEqual([second.incident_id, second.status, second.claim_status, second.validation.status], [SECOND, 'completed', 'claimed', 'not_applicable_fast_classification'])
  assert.equal(second.delivery.storage.summary.status, 'saved')
  assert.equal(f.models.length, 0)
  const names = f.calls.map(([name]) => name)
  assert.deepEqual(names, [CLAIM, CLAIM, 'get_correlate_incident_by_incident_id', 'get_detect_alert_by_alert_id', 'list_detect_whitelist', 'get_correlate_threat_intel', WRITE])
  const { judgementId, body } = f.calls.at(-1)[1]
  assert.equal(judgementId, second.judgement_id)
  assert.equal(body.runId, second.run_id)
  assert.equal(body.verdict, '误报')
  assert.equal(body.resultJson.claim_status, undefined)
  assert.equal(body.confidence, undefined)
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0].body, body.reportHtml)
  assert.equal(second.report.bytes, Buffer.byteLength(body.reportHtml))
  assert.equal(second.report.sha256, createHash('sha256').update(body.reportHtml).digest('hex'))
  assert.equal(second.report.id, artifacts[0].id)
  assert.equal(JSON.stringify(result).includes('<!doctype html>'), false)
})

test('认领回执丢失不继续，未认领不取证或写终态', async () => {
  const f = fixture({ lostClaim: true }), { result, artifacts } = await f.run()
  assert.equal(result.status, 'unknown')
  assert.equal(result.results[0].claim_status, 'unknown')
  assert.deepEqual(f.calls.map(([name]) => name), [CLAIM])
  assert.deepEqual(artifacts, [])
})

test('缺少、截断或自相矛盾的回执不能确认认领或允许续领', async () => {
  const claimed = payload({ judgementId: 'unconfirmed' })
  for (const reply of [jsonTool({ data: claimed.data }), jsonTool({ msg: '冲突但缺少业务回执' }, 409),
    jsonTool({ ...claimed, success: false }), jsonTool({ ...claimed, _truncated: true }),
    jsonTool(claimed, 302), jsonTool(claimed, 403), { ...jsonTool({ code: 409 }), isError: true }]) {
    const f = fixture({ claimReply: reply }), { result } = await f.run()
    assert.equal(result.results[0].claim_status, 'unknown')
    assert.notEqual(result.results[0].skip_pending_candidate, true)
    assert.deepEqual(f.calls.map(([name]) => name), [CLAIM])
  }
})

test('HTTP 成功但缺少业务成功码，不得把终态回写标为已保存', async () => {
  const f = fixture({ terminalReply: jsonTool({ data: { saved: true } }) }), { result, artifacts } = await f.run()
  assert.equal(result.results[0].status, 'completed')
  assert.equal(result.results[0].delivery.storage.summary.status, 'unknown')
  assert.deepEqual(f.calls.filter(([name]) => [WRITE, FAIL].includes(name)).map(([name]) => name), [WRITE])
  assert.equal(artifacts.length, 1)
})

test('结果回写超时只保留未知，仍归档已校验的同次原报告', async () => {
  const f = fixture({ lostWrite: true }), { result, artifacts } = await f.run()
  assert.equal(result.results[0].delivery.storage.summary.status, 'unknown')
  assert.deepEqual(f.calls.filter(([name]) => [WRITE, FAIL].includes(name)).map(([name]) => name), [WRITE])
  assert.equal(artifacts.length, 1)
})

test('确认认领后取证失败只写失败；预检缺操作时连认领也不发', async () => {
  const failed = fixture({ noAlerts: true }), { result, artifacts } = await failed.run()
  assert.equal(result.results[0].status, 'evidence_failed')
  assert.equal(result.results[0].delivery.storage.summary.status, 'saved')
  assert.deepEqual(failed.calls.filter(([name]) => [WRITE, FAIL].includes(name)).map(([name]) => name), [FAIL])
  assert.deepEqual(artifacts, [])
  const blocked = fixture({ missing: WRITE })
  await assert.rejects(blocked.run(), /未认领事件/)
  assert.deepEqual(blocked.calls, [])
})

test('认领前拒绝同名不同路径、重复定义及错位的必需参数', async () => {
  for (const [name, change] of [
    [CLAIM, entry => [{ ...entry, httpOperation: { ...entry.httpOperation, path: '/fixture/other' } }]],
    [CLAIM, entry => [entry, structuredClone(entry)]],
    [CLAIM, entry => [{ ...entry, inputSchema: { type: 'object', properties: { body: { type: 'object' } }, required: ['body'] } }]],
    [WRITE, entry => [{ ...entry, inputSchema: { ...entry.inputSchema, required: ['body'] } }]],
    [FAIL, entry => [{ ...entry, httpOperation: { ...entry.httpOperation, method: 'PUT' } }]],
    ['search_event', entry => [{ ...entry, inputSchema: { ...entry.inputSchema, properties: { body: { type: 'string' } } } }]],
  ]) {
    const f = fixture({ catalog: entries => entries.flatMap(entry => entry.name === name ? change(entry) : [entry]) })
    await assert.rejects(f.run(), new RegExp(`${name}；未认领事件`))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.models, [])
  }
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

test('固定父流程只经共享运行身份接收原件，不把正文序列化到快照', async () => {
  const map = new Map(), f = fixture()
  const { result, shared, artifacts } = await f.run({ incident_id: FIRST }, { shared: { threat_artifacts: map }, call: fn => fn() })
  assert.equal(shared.threat_artifacts, map)
  const [item] = result.results
  assert.equal(map.get(item.report.id).body, artifacts[0].body)
  assert.deepEqual(JSON.parse(JSON.stringify(shared)).threat_artifacts, {})
})
