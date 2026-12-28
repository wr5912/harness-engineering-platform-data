import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import commands from '../../compositions/xx-device-command/src/assets/command-map.json' with { type: 'json' }
import contract from '../../compositions/xx-device-command/src/assets/real-tool-contract.json' with { type: 'json' }

const sourceText = await readFile(new URL('../../compositions/xx-device-command/src/device_command.py', import.meta.url), 'utf8')
const flow = JSON.parse(await readFile(new URL('../../compositions/xx-device-command/flow.json', import.meta.url), 'utf8'))

test('真实指令骨架保留十一项映射并要求字符串ID', () => {
  const names = ['网络连通', '网络隔离', '重启', '关机', '快速查杀', '解锁', '锁屏', '全盘查杀', '取消实名登录', '恢复实名登录', '一键关闭']
  assert.equal(Object.keys(commands).length, 11)
  for (const [index, name] of names.entries()) assert.equal(commands[`87654321-3333-2222-1111-9876543210a${index + 1}`], name)
  assert.equal(new Set(Object.values(commands)).size, 11)
})

test('真实工具合同未配置时只保留严格停点，不存在Mock回退', () => {
  assert.equal(contract.status, 'not-configured')
  assert.equal(contract.connectionAlias, 'xxDevice')
  assert.equal(contract.serverId, null)
  assert.equal(contract.operations.lookupHost, null)
  assert.equal(contract.operations.sendCommand, null)
  assert.doesNotMatch(sourceText, /fixtures|mockCalls|mock\s*:\s*true|模拟下发/)
  assert.match(sourceText, /真实XX连接未配置/)
  assert.match(sourceText, /真实XX工具未配置/)
  assert.match(sourceText, /async def lookup_host\(/)
})

test('原生图保留真实读取、装配、分支、真实写入和独立终态', () => {
  assert.deepEqual(flow.metadata.hep.modules, { device_command: 'src/device_command.py' })
  assert.equal(Object.hasOwn(flow.metadata.hep, 'typescript'), false)
  assert.deepEqual(flow.data.nodes.map(node => node.id), ['input', 'lookup-host', 'assemble-command', 'stop', 'preview-result', 'submit-command', 'apply-result'])
  assert.deepEqual(flow.data.nodes.filter(node => node.data.node.is_output).map(node => node.id), ['preview-result', 'apply-result'])
  assert.doesNotMatch(JSON.stringify(flow.data.nodes), /Mock|模拟/)
  assert.deepEqual(flow.data.edges.map(edge => [edge.source, edge.data.sourceHandle.name, edge.target]), [
    ['input', 'result', 'lookup-host'], ['lookup-host', 'result', 'assemble-command'], ['assemble-command', 'result', 'stop'],
    ['stop', 'preview', 'preview-result'], ['stop', 'apply', 'submit-command'], ['submit-command', 'result', 'apply-result'],
  ])
})

test('隔离 LFX 核对当前未配置合同，预览和执行均停在查主机入口', {
  skip: !process.env.HARNESS_PROGRAM_ROOT || !process.env.HARNESS_ASSET_ROOT || !process.env.HEP_LFX_PYTHON,
  timeout: 40_000,
}, async () => {
  const program = join(process.env.HARNESS_PROGRAM_ROOT, 'packages/host/hep-mcp')
  const load = path => import(pathToFileURL(join(program, path)).href)
  const { resolveComposition } = await load('src/composition-version.ts')
  const { createCompositionProviderRegistry } = await load('src/composition-providers.ts')
  const { readCompositions } = await load('contracts/composition-catalog.ts')
  const root = process.env.HARNESS_ASSET_ROOT
  const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
  const entry = catalog.compositions.find(item => item.id === 'xx-device-command')
  const providers = createCompositionProviderRegistry('unconfigured-device-offline-fixture')
  providers.register({
    ...entry.published.provider,
    contractVersion: 1,
    ownerId: 'unconfigured-device-offline-fixture',
    lfxWorkflows: [entry.published.workflow],
    runtime: { lfxAdapter: () => assert.fail('未配置的设备指令不访问上游') },
  })
  const { config, workflow } = await resolveComposition(root, entry.published, catalog,
    { providerSnapshot: providers.snapshot }, { published: true })
  for (const stop of ['preview', 'apply']) {
    const input = { stop, hostIp: '192.0.2.8', commandid: Object.keys(commands)[0] }
    const signal = AbortSignal.timeout(20_000), call = fn => fn(), seen = []
    const shared = await workflow.prepare(input, config, signal, { call })
    await assert.rejects(workflow.execute(input, config, { runId: `xx-fixture-${stop}`, nodeId: 'root', signal, shared, call,
      progress(event) { seen.push([this.nodeId, event]) } }), /LFX 流程执行失败/)
    assert.ok(seen.some(([path, event]) => path === 'root/lookup-host' && event.status === 'failed' && /operations\.lookupHost/.test(event.error)))
  }
});
