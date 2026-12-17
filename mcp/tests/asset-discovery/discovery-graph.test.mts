import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { lfxRuntimeDirectory } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { lfxFixtureApiKey, lfxFixtureRequest, startLfxFixture } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/tests/lfx/native-http.mts'

const program = fileURLToPath(new URL('../../../../../harness-engineering-platform/', import.meta.url))
const apiHeaders = { 'content-type': 'application/json', 'x-api-key': lfxFixtureApiKey }
const callbackToken = 'asset-discovery-graph-fixture'
const binding = 'a'.repeat(64)
const terminals = ['single-result', 'range-result']
const singleSteps = ['probe', 'identify']
const rangeSteps = ['plan', 'verify', 'start', 'observe']
const cases = [
  { title: '单地址成功', branch: 'single', ranges: '192.0.2.7', steps: singleSteps },
  { title: '范围成功', branch: 'range', ranges: '192.0.2.0/30', steps: rangeSteps },
  { title: '单地址步骤失败', branch: 'single', ranges: '192.0.2.7', steps: singleSteps, failure: 'probe' },
  { title: '范围步骤失败', branch: 'range', ranges: '192.0.2.0/30', steps: rangeSteps, failure: 'verify' },
] as const

type Scenario = (typeof cases)[number]
type RouteInput = { ranges: string }
type ComponentInput = { branch: string; facts: { target: string; steps: string[] }; outcome?: string; error?: string }

const composition = JSON.parse(await readFile(new URL('../../compositions/asset-discovery/composition.json', import.meta.url), 'utf8'))
const bundleFile = new URL(`../../compositions/asset-discovery/versions/${composition.published.flowDigest}/bundle.json`, import.meta.url)
const flow = JSON.parse(await readFile(bundleFile, 'utf8')).flow as { data: {
  nodes: { id: string; data: { node: { is_output?: boolean; outputs: { name: string; group_outputs?: boolean }[] } } }[]
  edges: { source: string; target: string; data: { sourceHandle: { name: string } } }[]
} }

function componentValue(scenario: Scenario, name: string, input: RouteInput | ComponentInput) {
  if (name === 'route') return { branch: scenario.branch, facts: { target: (input as RouteInput).ranges, steps: [] } }
  const value = input as ComponentInput
  if (name === 'result') return { status: value.outcome ? 'failed' : 'completed', complete: !value.outcome, ...value }
  if (value.outcome) return value
  if ('failure' in scenario && name === scenario.failure) return { ...value, outcome: 'failed', error: name }
  return { ...value, facts: { ...value.facts, steps: [...value.facts.steps, name] } }
}

async function callbackFixture(t: TestContext, scenario: Scenario) {
  const calls: [string, string, RouteInput | ComponentInput][] = []
  const completed: string[] = []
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
        assert.equal(event.action, 'component')
        assert.equal(event.component_binding, binding)
        assert.ok(!Object.hasOwn(event, 'module_digest'))
        calls.push([event.name, event.node_id, event.input])
        value = componentValue(scenario, event.name, event.input)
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
    hep_context: { bundle: {}, input, callback: fixture.url, token: callbackToken,
      component_bindings: { binding, children: {} } },
  }))
  fixture.assertValid()
  assert.equal(run.status, 200, run.text)
  const events = run.text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  assert.equal(events.filter(event => event.event === 'end').length, 1)
  assert.ok(!events.some(event => event.event === 'error'), run.text)
  const terminal = `${scenario.branch}-result`
  assert.deepEqual(fixture.completed.filter(node => terminals.includes(node.split('/').at(-1) ?? '')), [`root/${terminal}`])
  assert.deepEqual(fixture.calls.map(([name, node]) => [name, node]), [
    ['route', 'root/route'], ...scenario.steps.map(step => [step, `root/${step}`]), ['result', `root/${terminal}`],
  ])
  assert.deepEqual(fixture.calls[0][2], input)
  assert.deepEqual(fixture.calls[1][2], { branch: scenario.branch, facts: { target: scenario.ranges, steps: [] } })
  const failed = 'failure' in scenario
  const steps = failed ? scenario.steps.slice(0, scenario.steps.findIndex(step => step === scenario.failure)) : scenario.steps
  const results = events.filter(event => event.event === 'end_vertex').map(event => event.data.build_data)
    .filter(vertex => terminals.includes(vertex?.id)).map(vertex => [vertex.id, vertex.data.artifacts.result.raw])
  assert.deepEqual(results, [[terminal, { status: failed ? 'failed' : 'completed', complete: !failed,
    branch: scenario.branch, facts: { target: scenario.ranges, steps },
    ...(failed ? { outcome: 'failed', error: scenario.failure } : {}),
  }]])
}

test('锁定 LFX 在成功和失败时都只构建所选分支的终点', { timeout: 45_000 }, async t => {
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
