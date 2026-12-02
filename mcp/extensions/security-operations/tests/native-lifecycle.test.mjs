import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { build } from 'esbuild'
import { ASSET_ALERTS_IMPORT, COMPOSITION_TEMPLATES_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, REPORT_DOCUMENT_IMPORT, THREAT_REPLAY_IMPORT, THREAT_SOURCE_IMPORT, THREAT_STAGE_PROGRAM_IMPORT, THREAT_TOOL_RECEIPT_IMPORT, businessModule } from '../../../extensions/business-module.mts'
import { useFileMcpRegistries, writeMcpFixture } from '../../../testkit/mcp.mts'
import { publishCompositionVersion, readCompositions, writeCompositions } from '../../../plugin/src/mcp/compositions.ts'
import { lfxDigest } from '../../../plugin/src/mcp/lfx-assets.ts'

async function installFrozenFixture(root) {
  const id = 'asset-sample', entry = { id }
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

test('真实 Cordis 生命周期保持已发布服务身份，扩展前后原生分组只发现当前可执行工具', async t => {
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
      [ASSET_ALERTS_IMPORT, REPORT_DOCUMENT_IMPORT, COMPOSITION_TEMPLATES_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, THREAT_REPLAY_IMPORT, THREAT_SOURCE_IMPORT, THREAT_STAGE_PROGRAM_IMPORT, THREAT_TOOL_RECEIPT_IMPORT, '@hep-extension/threat-frozen-inference'].map(name => [name, imports[name]]),
    ) }],
  }))
  await mkdir(join(temporary, 'mcp'))
  const catalog = join(temporary, 'mcp/compositions.json')
  await writeFile(catalog, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  const assetSample = await installFrozenFixture(temporary)
  writeCompositions(catalog, { schema_version: '1.0', compositions: [assetSample] }, readCompositions(catalog).revision)
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const runs = join(temporary, 'mcp/.local/runs')
  await mkdir(runs, { recursive: true })
  await writeFile(join(runs, `${runId}.json`), JSON.stringify({ engine: 'workflow', run_id: runId, status: 'completed',
    composition_id: 'asset-sample', nodes: {}, artifacts: [], result: { summary: '固定台账已读' } }))
  const { managerSources } = await import(pathToFileURL(join(program, 'platform/plugin/build.mjs')).href)
  await symlink(join(program, 'platform/plugin/node_modules'), join(temporary, 'node_modules'), 'dir')
  const module = join(temporary, 'lib', 'manager.mjs')
  await build({ entryPoints: [join(program, 'platform/plugin/src/mcp/platform-manager.ts')], outfile: module, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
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
  context.provide('agents', {})
  context.provide('tools', {})
  context.provide('webServer', { port: server.address().port, register: route => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } } })
  context.provide('connection', { requestRejection: () => undefined })
  context.provide('llm', {})
  context.provide('settingsController', { describe: () => ({ namespaces: [] }) })
  const token = '0'.repeat(64)
  const config = { servers: [], groups: [{ id: 'saved-group', members: [{ serverId: 'platform-compositions', names: ['asset_sample', 'get_composition_run'] }] }], sharedToken: token }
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
  assert.deepEqual(await toolNames(), ['get_composition_run'])
  const fixed = await client.callTool({ name: 'get_composition_run', arguments: { run_id: runId } })
  assert.equal(fixed.isError, false)
  assert.equal(JSON.parse(fixed.content[0].text).result.result.summary, '固定台账已读')
  const extensionFiber = await context.plugin(extension)
  assert.equal(context.platformMcp.compositionExtension.id, 'security-operations-compositions')
  const available = (await client.listTools()).tools
  assert.deepEqual(available.map(tool => tool.name), ['asset_sample', 'get_composition_run'])
  assert.equal(available[0]._meta['io.deepseek.dsh/mcp-group-tool'].serverId, 'platform-compositions')
  await extensionFiber.dispose()
  assert.deepEqual(await toolNames(), ['get_composition_run'])
  // 普通未知服务引用仍应被原有 snapshot 校验拒绝。
  const saved = await readFile(configuration, 'utf8')
  writeMcpFixture(configuration, { ...config, groups: [{ id: 'invalid-group', members: [{ serverId: 'missing-server', names: ['basic'] }] }] })
  assert.throws(() => context.platformMcp.groups.get(), /invalid-group: 分组成员 .*不存在的 MCP 服务器/)
  await writeFile(configuration, saved)
  assert.deepEqual(await toolNames(), ['get_composition_run'])
})
