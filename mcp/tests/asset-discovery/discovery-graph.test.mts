import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadDraftLfxBundle } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/src/lfx-authoring.ts'
import { lfxRuntimeDirectory } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { lfxFixtureApiKey, lfxFixtureRequest, startLfxFixture } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/tests/lfx/native-http.mts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const program = fileURLToPath(new URL('../../../../../harness-engineering-platform/', import.meta.url))
const apiHeaders = { 'content-type': 'application/json', 'x-api-key': lfxFixtureApiKey }
const callbackToken = 'asset-discovery-graph-fixture'
const terminals = ['single-result', 'range-result']
const single = '192.0.2.7', range = '192.0.2.0/30'
const source = 'ai-soc-master'
const op = {
  probe: 'create_soc_asset_probe', identify: 'create_soc_discovery_identify', plan: 'create_soc_discovery_tasks',
  scope: 'get_soc_discovery_tasks_scope', start: 'start_soc_discovery_tasks', task: 'get_soc_discovery_tasks_by_task_id',
}
const cases = [
  { title: '单地址成功', branch: 'single', ranges: single, operations: [op.probe, op.identify] },
  { title: '范围成功', branch: 'range', ranges: range, operations: [op.plan, op.scope, op.start, op.task, op.scope] },
  { title: '单地址被 SOC 拒绝', branch: 'single', ranges: single, operations: [op.probe], code: 'soc_rejected' },
  { title: '范围核对失败', branch: 'range', ranges: range, operations: [op.plan, op.scope], code: 'scope_mismatch' },
] as const

type Scenario = (typeof cases)[number]
const entry = JSON.parse(await readFile(new URL('../../compositions/asset-discovery/composition.json', import.meta.url), 'utf8'))
const config = entry.draft ?? entry.published
const bundle = loadDraftLfxBundle(root, entry.id, config)
const { flow } = bundle

function socFixture(scenario: Scenario) {
  const scope = { includedRanges: scenario.ranges, excludedRanges: '', autoAdopt: false }
  const task = { id: '19', status: 'done', coverageJson: { previewTaskId: '11', ...scope },
    total: 1, doneCount: 1, adoptedCount: 0, pendingCount: 1, unreachableCount: 0 }
  const preview = { taskId: '11', stage: 'preview', previewHash: 'mock-preview', ...scope }
  const replies = new Map<string, unknown>([
    [op.probe, { ip: scenario.ranges, reachable: true }],
    [op.identify, { ip: scenario.ranges, vendor: 'fixture-vendor' }],
    [op.plan, preview],
    [op.scope, { ...preview, canStart: !('code' in scenario), requiresConfirmation: true }],
    [op.start, { taskId: '19', task }],
    [op.task, { task, findings: [] }],
  ])
  return (operation: string) => {
    assert.ok(replies.has(operation))
    const payload = operation === op.probe && 'code' in scenario ? { code: 403 } : { code: 200, data: replies.get(operation) }
    return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
  }
}

async function callbackFixture(t: TestContext, scenario: Scenario) {
  const calls: string[] = [], completed: string[] = []
  const reply = socFixture(scenario)
  let failure: unknown
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/')
      assert.equal(request.headers.authorization, `Bearer ${callbackToken}`)
      let body = ''
      for await (const chunk of request) body += chunk
      const event = JSON.parse(body)
      let value = null
      if (event.action === 'progress') {
        if (event.status === 'completed') completed.push(event.node_id)
      } else {
        assert.equal(event.action, 'invoke')
        assert.equal(event.connection, source)
        assert.equal(event.structured_errors, true)
        calls.push(event.operation)
        value = reply(event.operation)
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value }))
    } catch (error) {
      failure ??= error
      response.writeHead(400).end()
    }
  }).listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, calls, completed, assertValid: () => assert.ifError(failure) }
}

test('资产发现原生图的两个输出端口分别连接各自的首个节点', () => {
  const route = flow.data.nodes.find(node => node.id === 'route')?.data.node
  assert.ok(route)
  assert.deepEqual(route.outputs.map(port => port.name).sort(), ['range', 'single'])
  assert.ok(route.outputs.every(port => port.group_outputs))
  const edges = flow.data.edges.filter(edge => edge.source === 'route')
    .map(edge => [edge.data.sourceHandle.name, edge.target]).sort()
  assert.deepEqual(edges, [['range', 'plan'], ['single', 'probe']])
})

async function assertScenario(t: TestContext, url: string, id: string, scenario: Scenario) {
  const fixture = await callbackFixture(t, scenario)
  const input = { ranges: scenario.ranges }
  const run = await lfxFixtureRequest(`${url}/api/v2/workflows`, 'POST', { ...apiHeaders, 'x-hep-run': '1' }, JSON.stringify({
    flow_id: id, mode: 'stream', stream_protocol: 'langflow', expose_graph_state: true,
    hep_context: { bundle, input, config, callback: fixture.url, token: callbackToken, run_id: randomUUID(),
      shared: { scope: { requested: { ...input, excluded_ranges: '' } }, connection_fingerprints: { [source]: 'mock-soc' } } },
  }))
  fixture.assertValid()
  assert.equal(run.status, 200, run.text)
  const events = run.text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  assert.equal(events.filter(event => event.event === 'end').length, 1)
  assert.ok(!events.some(event => event.event === 'error'), run.text)
  const terminal = `${scenario.branch}-result`
  assert.deepEqual(fixture.completed.filter(node => terminals.includes(node.split('/').at(-1) ?? '')), [`root/${terminal}`])
  assert.deepEqual(fixture.calls, scenario.operations)
  const results = events.filter(event => event.event === 'end_vertex').map(event => event.data.build_data)
    .filter(vertex => terminals.includes(vertex?.id)).map(vertex => vertex.data.artifacts.result.raw)
  assert.equal(results.length, 1)
  const [result] = results
  const failed = 'code' in scenario
  assert.equal(result.status, failed ? 'failed' : 'completed')
  assert.equal(result.complete, !failed)
  assert.equal(result.ranges, scenario.ranges)
  assert.equal(result.summary.code, failed ? scenario.code : undefined)
  assert.ok(result.facts)
}

test('锁定 LFX 在成功和失败时都只构建所选分支的 Python 终点', { timeout: 45_000 }, async t => {
  const python = process.env.HEP_LFX_PYTHON
  assert.ok(python, '请先通过统一入口加载锁定的 LFX Runtime')
  assert.deepEqual(flow.data.nodes.filter(node => node.data.node.is_output).map(node => node.id).sort(), [...terminals].sort())
  const url = await startLfxFixture(t, { python, entry: join(lfxRuntimeDirectory(program), 'server.py'), protocol: '1' })
  const id = randomUUID()
  const upload = await lfxFixtureRequest(`${url}/flows/upload/`, 'POST', apiHeaders,
    JSON.stringify({ id, name: '资产发现离线图样例', data: flow.data }))
  assert.ok(upload.status >= 200 && upload.status < 300, upload.text)
  try {
    for (const scenario of cases) await t.test(scenario.title, subtest => assertScenario(subtest, url, id, scenario))
  } finally {
    const removed = await lfxFixtureRequest(`${url}/flows/${id}`, 'DELETE', apiHeaders)
    assert.ok(removed.status >= 200 && removed.status < 300, removed.text)
  }
})
