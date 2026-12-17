import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ASSET_ALERTS_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, REPORT_DOCUMENT_IMPORT, businessModule } from '@harness-engineering-platform/hep-assets/business-module'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { build } from 'esbuild'
const { useFileMcpRegistries, writeMcpFixture } = await import(pathToFileURL(join(process.env.HARNESS_PROGRAM_ROOT, 'tests/support/mcp.mts')).href)
const { publishCompositionVersion, readCompositions, writeCompositions } = await import('@harness-engineering-platform/hep-mcp/composition-catalog')
const { compositionContractDigest } = await import('@harness-engineering-platform/hep-mcp/composition-contract')
const { lfxDigest } = await import('@harness-engineering-platform/hep-mcp/lfx-bundle-digest')

async function installFrozenFixture(root) {
  const id = 'asset-discovery', entry = { id }
  const flow = { data: { nodes: [{ id: 'result', position: { x: 0, y: 0 }, data: { id: 'result', type: 'Fixture', node: {
    is_output: true, outputs: [{ name: 'result' }], template: { code: { value: 'raise RuntimeError("仅验证发现，不得执行")' } },
  } } }], edges: [] } }
  const contract = { schemaVersion: 1, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, responseMode: 'accepted' }
  const bundle = { schemaVersion: 2, engine: 'lfx==1.13.1', flow, modules: {}, children: {}, contract }
  const flowDigest = lfxDigest(bundle)
  const folder = join(root, 'mcp/compositions', id, 'versions', flowDigest)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'bundle.json'), JSON.stringify(bundle))
  publishCompositionVersion(entry, { toolName: 'asset_sample', title: '固定台账样例', description: '',
    kind: 'workflow', workflow: id, engine: 'lfx', flowDigest })
  return entry
}

test('真实 Cordis 和 MCP 原生 HTTP 分组支持不同领域并存及卸载后的固定运行', async t => {
  const program = process.env.HARNESS_PROGRAM_ROOT
  assert.ok(program, '生命周期测试需要 HARNESS_PROGRAM_ROOT')
  const temporary = await mkdtemp(join(tmpdir(), 'composition-plugin-lifecycle-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  assert.ok(previousRoot, '生命周期测试需要真实数据根')
  const assetModule = businessModule(previousRoot, ASSET_ALERTS_IMPORT)
  const workspace = JSON.parse(await readFile(join(previousRoot, 'workspace.json'), 'utf8'))
  const { id, path, imports } = workspace.extensions.find(entry => entry.imports?.[ASSET_ALERTS_IMPORT])
  process.env.HARNESS_ASSET_ROOT = temporary
  t.after(() => {
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previousRoot
  })
  await writeFile(join(temporary, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-native-lifecycle',
    extensions: [{ id, path, imports: Object.fromEntries(
      [ASSET_ALERTS_IMPORT, REPORT_DOCUMENT_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT].map(name => [name, imports[name]]),
    ) }],
  }))
  await mkdir(join(temporary, 'config'))
  await writeFile(join(temporary, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [] }))
  await mkdir(join(temporary, 'mcp'))
  const catalog = join(temporary, 'mcp/compositions.json')
  await writeFile(catalog, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  const assetSample = await installFrozenFixture(temporary)
  assetSample.draft = { toolName: 'asset_draft', title: '台账源码样例', description: '',
    kind: 'workflow', workflow: assetSample.id, readonly: true }
  const draftSource = join(temporary, 'mcp/compositions', assetSample.id, 'src')
  await mkdir(draftSource)
  await writeFile(join(draftSource, 'index.ts'), `export const create = () => ({
    inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
    connections: () => [], execute: async () => ({ summary: '源码台账样例' })
  })`)
  const provider = { namespace: 'facilities', id: 'facilities-directory', version: '1.0.0', sourceDigest: 'c'.repeat(64) }
  const contract = { schemaVersion: 1, inputSchema: { type: 'object', properties: { site: { type: 'string' } }, required: ['site'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { address: { type: 'string' } }, required: ['address'], additionalProperties: false }, responseMode: 'accepted' }
  const sample = { id: 'directory-sample' }
  publishCompositionVersion(sample, { toolName: 'directory_sample', title: '地点台账样例', description: '',
    kind: 'workflow', workflow: sample.id, provider }, undefined, { contract, contractDigest: compositionContractDigest(contract), sourceDigest: provider.sourceDigest })
  writeCompositions(catalog, { schema_version: '1.0', compositions: [assetSample, sample] }, readCompositions(catalog).revision)
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const runs = join(temporary, '.hep/state/mcp/runs')
  await mkdir(runs, { recursive: true })
  await writeFile(join(runs, `${runId}.json`), JSON.stringify({ engine: 'workflow', run_id: runId, status: 'completed',
    composition_id: assetSample.id, nodes: {}, artifacts: [], result: { summary: '固定台账已读' } }))
  const { managerSources } = await import(pathToFileURL(join(program, 'packages/tooling/hep-deploy/build/runtime-bundles.mts')).href)
  const { platformPluginTypeSources } = await import(pathToFileURL(join(program, 'packages/host/hep-context/contracts/plugin-catalog.ts')).href)
  const managedRpc = '@harness-engineering-platform/hep-business-control/managed-rpc'
  const managedRpcSource = platformPluginTypeSources(program)[managedRpc]?.[0]
  assert.ok(managedRpcSource, '生命周期回归需要 H04 管理 RPC 的登记源码')
  await symlink(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(temporary, 'node_modules'), 'dir')
  const module = join(temporary, 'lib', 'manager.mjs')
  await build({ stdin: { contents: [
    "export * from './packages/host/hep-mcp/src/index.ts'",
    "export { createPlatformContext } from './packages/host/hep-context/src/index.ts'",
    "export { managementDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'",
  ].join('\n'),
    resolveDir: program, loader: 'ts' },
    outfile: module, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    alias: { [managedRpc]: managedRpcSource }, plugins: [managerSources] })
  const manager = await import(pathToFileURL(module).href)
  const extensionOutput = execFileSync(process.execPath, [new URL('../build.mjs', import.meta.url).pathname],
    { encoding: 'utf8', env: { ...process.env, HARNESS_BUSINESS_AGENTS_ROOT: assetModule.repository } }).trim()
  const extension = await import(pathToFileURL(join(extensionOutput, 'plugin.js')).href)
  const routes = []
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(value => value.kind === 'exact' ? path === value.path : path.startsWith(value.path))
    if (!route) return response.writeHead(404).end()
    Promise.resolve(route.handler(request, response)).catch(() => response.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const context = new Context()
  context.provide('platformContext', manager.createPlatformContext(temporary))
  context.provide('platformPersistence', { mcpContracts: () => undefined })
  context.provide('agents', {})
  context.provide('tools', {})
  context.provide('webServer', { port: server.address().port, register: route => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } } })
  context.provide('connection', { requestRejection: () => undefined })
  context.provide('llm', {})
  context.provide('settingsController', { describe: () => ({ namespaces: [] }) })
  const token = '0'.repeat(64)
  const platformQueries = [
    'get_composition_run', 'get_composition_artifact', 'get_composition_details',
    'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource',
  ]
  const config = { servers: [], groups: [{ id: 'saved-group', members: [{ serverId: 'platform-compositions', names: ['asset_sample', 'directory_sample', ...platformQueries] }] }], sharedToken: token }
  const configuration = join(temporary, 'mcp/manager.json')
  writeMcpFixture(configuration, config)
  useFileMcpRegistries(t)
  const managerFiber = await context.plugin(manager, config)
  t.after(() => managerFiber.dispose())
  assert.ok(context.platformMcp, '平台必须先成功提供服务，扩展才可通过原生注入装载')
  const client = new Client({ name: 'basic-lifecycle-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp/groups/saved-group/v2`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  t.after(() => client.close())
  const toolNames = async () => (await client.listTools()).tools.map(tool => tool.name)
  assert.deepEqual(await toolNames(), [])
  assert.equal(client.getServerCapabilities().resources, undefined)
  const readFixed = () => context.platformMcp.compositionHandler('compositionRun', { run_id: runId }, AbortSignal.timeout(5000))
  const untrusted = await readFixed()
  assert.equal(untrusted.ok, false)
  assert.match(untrusted.error.message, /缺少受信业务上下文/)
  const fixed = await manager.managementDispatch(temporary, readFixed)
  assert.equal(fixed.ok, true)
  assert.equal(fixed.value.result.summary, '固定台账已读')
  const extensionFiber = await context.plugin(extension)
  const { registerCompositionProvider, compositionExtension } = context.platformMcp
  const registered = () => compositionExtension.providerSnapshot().list()
  assert.deepEqual(registered().map(item => item.id), ['security-operations-compositions'])
  const compiledDraft = compositionExtension.providerSnapshot().select(assetSample.draft)
  assert.match(compiledDraft?.runtime.workflows?.[assetSample.id]?.sourceDigest ?? '', /^[a-f0-9]{64}$/)
  const { promise: pending, resolve: finish } = Promise.withResolvers()
  t.after(finish)
  const workflow = {
    inputSchema: contract.inputSchema, outputSchema: contract.outputSchema, sourceDigest: provider.sourceDigest, connections: () => [],
    execute: async ({ site }) => { await pending; return { address: `访客服务台 ${site}` } },
  }
  const execute = workflow.execute
  const directory = { ...provider, contractVersion: 1, ownerId: 'directory-fixture', runtime: { workflows: { [sample.id]: workflow } } }
  const unloadDirectory = registerCompositionProvider(directory)
  t.after(unloadDirectory)
  assert.throws(() => registerCompositionProvider({ ...directory, ownerId: 'unrelated-fixture' }), /已在当前工作区登记/)
  const competing = registerCompositionProvider({ ...directory, version: '2.0.0', sourceDigest: 'd'.repeat(64) })
  t.after(competing)
  assert.throws(() => compositionExtension.providerSnapshot().select({ ...sample.published, provider: undefined }), /组合提供方冲突/)
  const available = (await client.listTools()).tools
  assert.deepEqual(available.map(tool => tool.name), ['asset_sample', 'directory_sample'])
  assert.equal(available[0]._meta['io.deepseek.dsh/mcp-group-tool'].serverId, 'platform-compositions')
  for (const name of platformQueries) {
    await assert.rejects(client.callTool({ name, arguments: { run_id: runId } }), /不属于当前 MCP 范围/)
  }
  const accepted = await client.callTool({ name: 'directory_sample', arguments: { site: 'A' } })
  assert.equal(accepted.isError, false, JSON.stringify(accepted))
  const receipt = JSON.parse(accepted.content[0].text)
  const directoryRun = receipt.result.run_id
  assert.match(directoryRun, /^run-/)
  assert.deepEqual(receipt.version.provider, provider)
  workflow.execute = async () => ({ address: '替换后的错误结果' })
  unloadDirectory()
  assert.deepEqual(await toolNames(), ['asset_sample'])
  assert.throws(() => registerCompositionProvider({ ...directory, sourceDigest: 'e'.repeat(64) }), /固定版本摘要不能替换/)
  workflow.execute = execute
  const reloadDirectory = registerCompositionProvider(directory)
  t.after(reloadDirectory)
  unloadDirectory()
  assert.ok(registered().some(item => item.id === provider.id && item.version === provider.version && item.ownerGeneration === 3))
  assert.deepEqual(await toolNames(), ['asset_sample', 'directory_sample'])
  await extensionFiber.dispose()
  assert.deepEqual(await toolNames(), ['directory_sample'])
  reloadDirectory()
  competing()
  assert.deepEqual(await toolNames(), [])
  finish()
  const readDirectory = groupId => manager.managementDispatch(temporary, () => context.platformMcp.readBusinessCompositionResult(
    { groupId, kind: 'run', runId: directoryRun }, AbortSignal.timeout(5000)))
  await assert.rejects(readDirectory('unrelated-group'), /组合运行不属于当前分组/)
  let finished
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await readDirectory('saved-group')
    assert.equal(response.structuredContent.ok, true)
    finished = response.structuredContent.result
    if (finished.status === 'completed') break
    await delay(25)
  }
  assert.equal(finished.status, 'completed')
  const stored = JSON.parse(await readFile(join(runs, `${directoryRun}.json`), 'utf8'))
  assert.deepEqual(stored.result, { address: '访客服务台 A', run_id: directoryRun })
  assert.deepEqual(finished.version.provider, provider)
  // 普通未知服务引用仍应被原有 snapshot 校验拒绝。
  const saved = await readFile(configuration, 'utf8')
  writeMcpFixture(configuration, { ...config, groups: [{ id: 'invalid-group', members: [{ serverId: 'missing-server', names: ['basic'] }] }] })
  assert.throws(() => context.platformMcp.groups.get(), /invalid-group: 分组成员 .*不存在的 MCP 服务器/)
  await writeFile(configuration, saved)
  assert.deepEqual(await toolNames(), [])
})
