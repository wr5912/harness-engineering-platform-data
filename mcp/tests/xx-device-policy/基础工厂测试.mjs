import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import policySchema from '../../compositions/xx-device-policy/src/assets/policy-schema.json' with { type: 'json' }
import contract from '../../compositions/xx-device-policy/src/assets/real-tool-contract.json' with { type: 'json' }
import flow from '../../compositions/xx-device-policy/flow.json' with { type: 'json' }
import composition from '../../compositions/xx-device-policy/composition.json' with { type: 'json' }

const data = fileURLToPath(new URL('../../..', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT ?? fileURLToPath(new URL('../../../../../harness-engineering-platform', import.meta.url))
const platform = path => import(pathToFileURL(join(program, 'packages/host/hep-mcp', path)))
const source = 'mcp/compositions/xx-device-policy'
const { draft } = composition
const hostip = '192.0.2.17'
const maps = Object.keys(policySchema.maps)
const choices = values => Array.isArray(values) ? values : Object.keys(values ?? {})

test('真实策略骨架保留三个 Map 字段、取值与原拼写', () => {
  assert.deepEqual(maps, ['设备控制', 'login', 'net'])
  assert.ok(Object.hasOwn(policySchema.maps.login.fields, 'osuer'))
  assert.ok(Object.hasOwn(policySchema.maps.net.fields, 'proctocol'))
  const inputMaps = flow.metadata.hep.contract.inputSchema.properties.delta.properties
  for (const [name, { fields }] of Object.entries(policySchema.maps)) {
    assert.deepEqual(Object.keys(inputMaps[name].properties), Object.keys(fields))
    for (const [field, rule] of Object.entries(fields)) {
      const declared = inputMaps[name].properties[field]
      assert.equal(declared.type, 'string')
      assert.equal(declared.type, rule.type)
      assert.deepEqual(declared.enum ?? [], choices(rule.values))
    }
  }
})

test('当前草稿未登记真实连接和工具，保留完整的 Python 原生流程', () => {
  assert.equal(contract.status, 'not-configured')
  assert.equal(contract.connectionAlias, 'xxDevice')
  assert.equal(contract.serverId, null)
  assert.deepEqual(contract.operations, { readPolicyTemplate: null, writePolicyTemplate: null })
  assert.deepEqual(draft.connections, {})
  assert.equal(flow.metadata.hep.typescript, undefined)
  assert.equal(flow.metadata.hep.contract.responseMode, 'complete')
  assert.deepEqual(flow.data.nodes.map(node => node.id), ['input', 'read-template', 'assemble-delta', 'stop', 'preview-result', 'apply', 'apply-result'])
  assert.deepEqual(flow.data.nodes.filter(node => node.data.node.is_output).map(node => node.id), ['preview-result', 'apply-result'])
  assert.deepEqual(flow.data.edges.map(edge => [edge.source, edge.data.sourceHandle.name, edge.target]), [
    ['input', 'result', 'read-template'], ['read-template', 'result', 'assemble-delta'], ['assemble-delta', 'result', 'stop'],
    ['stop', 'preview', 'preview-result'], ['stop', 'apply', 'apply'], ['apply', 'result', 'apply-result'],
  ])
})

async function runtime(t, { toolContract, adapter, connections = {}, events = [] } = {}) {
  const [{ resolveComposition }, { validateCompositionValue }, { workspaceScratchDirectory }] = await Promise.all([
    platform('src/composition-version.ts'),
    platform('contracts/composition-contract.ts'),
    import(pathToFileURL(join(program, 'packages/host/hep-context/contracts/paths.ts'))),
  ])
  const root = mkdtempSync(join(workspaceScratchDirectory(data, 'work'), 'test-xx-device-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { modules, resources } = flow.metadata.hep
  const files = ['flow.json', ...Object.values(modules), ...Object.values(resources)]
  for (const file of files) {
    const path = file.startsWith('@mcp/shared/') ? file.slice(1) : join(source, file)
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(join(data, path), target)
  }
  if (toolContract) writeFileSync(join(root, source, resources.tool_contract), JSON.stringify(toolContract))
  const candidate = { ...draft, connections }
  const catalog = { schema_version: '1.0', compositions: [] }
  const resolved = await resolveComposition(root, candidate, catalog, { lfxAdapter: adapter }, { candidate: true, publishing: true })
  const controller = AbortSignal.timeout(35_000)
  const call = async action => action()
  return async input => {
    const checked = validateCompositionValue(resolved.contract, 'input', input)
    const selected = resolved.config
    const workflow = resolved.workflow
    const shared = await workflow.prepare(checked, selected, controller, { call })
    const context = { runId: 'run-xx-policy-fixture', nodeId: 'root', signal: controller, shared, call,
      progress(value) { events.push({ ...value, nodeId: this.nodeId }) },
      map(items, action) { return Promise.all(items.map(action)) } }
    const result = await workflow.execute(checked, selected, context)
    return validateCompositionValue(resolved.contract, 'output', result)
  }
}

const native = { timeout: 60_000, skip: !process.env.HEP_LFX_PYTHON }
test('preview 和 apply 在缺少真实工具配置时都在派发前停止', native, async t => {
  const events = []
  let upstreamCalls = 0
  const execute = await runtime(t, { events, adapter: async () => { upstreamCalls++; assert.fail('未配置的草稿不得发出上游请求') } })
  const delta = { login: { osuer: choices(policySchema.maps.login.fields.osuer.values)[0] } }
  for (const stop of ['preview', 'apply']) {
    events.length = 0
    await assert.rejects(execute({ hostip, delta, stop }), /LFX 流程执行失败/)
    assert.ok(events.some(event => event.nodeId === 'root/read-template' && event.status === 'failed'
      && /真实XX工具未配置.*readPolicyTemplate/.test(event.error)), JSON.stringify(events))
  }
  assert.equal(upstreamCalls, 0)
})

test('预览只读取已核对的模板并返回本次差异', native, async t => {
  const readOperation = 'read_fixture_template'
  const connection = 'policy-fixture'
  const fingerprint = 'fixture-policy-connection'
  const template = { hostid: 'fixture-host', hostip }
  for (const [name, { fields }] of Object.entries(policySchema.maps)) {
    template[name] = Object.fromEntries(Object.entries(fields).map(([field, rule]) => [field, choices(rule.values)[0] ?? '']))
  }
  const selected = choices(policySchema.maps.login.fields.osuer.values)[1]
  assert.notEqual(selected, template.login.osuer)
  const observed = []
  const adapter = Object.assign(async (server, operation, args, signal, expected) => {
    signal.throwIfAborted()
    assert.deepEqual([server, operation, args, expected], [connection, readOperation, { hostip }, fingerprint])
    observed.push(operation)
    return { code: 200, data: template }
  }, {
    fingerprint: () => fingerprint,
    async describe(server, operation) {
      assert.deepEqual([server, operation], [connection, readOperation])
      return { connection, operation, fingerprint, readonly: true, inputSchema: { type: 'object' } }
    },
  })
  const execute = await runtime(t, {
    toolContract: { ...contract, operations: { readPolicyTemplate: readOperation, writePolicyTemplate: null } },
    adapter, connections: { xxDevice: connection },
  })
  const result = await execute({ hostip, delta: { login: { osuer: selected } }, stop: 'preview' })
  assert.deepEqual(observed, [readOperation])
  assert.equal(result.stage, 'preview')
  assert.equal(result.realWriteAttempted, false)
  assert.deepEqual(result.target, { hostid: template.hostid, hostip })
  assert.deepEqual(result.differences, [{ map: 'login', field: 'osuer', before: template.login.osuer, after: selected }])
  assert.deepEqual(result.body, { hostid: template.hostid, hostip, 设备控制: {}, login: { osuer: selected }, net: {} })
})
