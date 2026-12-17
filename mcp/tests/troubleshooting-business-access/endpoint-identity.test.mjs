import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const programRoot = process.env.HARNESS_PROGRAM_ROOT
assert.ok(programRoot && isAbsolute(programRoot), 'HARNESS_PROGRAM_ROOT 必须是已安装程序根的绝对路径')
const require = createRequire(join(programRoot, 'platform/plugin/package.json'))
const { build } = require('esbuild')
const packageRoot = fileURLToPath(new URL('../../compositions/troubleshooting-business-access/', import.meta.url))
const { workflowImports } = await import(join(programRoot, 'platform/plugin/src/mcp/workflow-imports.ts'))
const { assertReportModuleImports, reportModuleBindings } = await import(join(programRoot, 'platform/extensions/business-module.mts'))
const { aliases: pinned, unresolved } = reportModuleBindings(resolve(packageRoot, '../../..'))
const compiled = await build({ absWorkingDir: packageRoot, entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false,
  metafile: true, sourcemap: 'inline', alias: { ...workflowImports(programRoot).aliases, ...pinned }, external: [...unresolved.keys()] })
assertReportModuleImports(compiled.metafile, unresolved)
const { create } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`)
globalThis.fetch = () => { throw new Error('身份回归禁止上游网络与主动探测') }

const source = { ip: '172.16.1.100', assetId: 3617351, hostname: 'WAF-Server-虚拟机', assetType: 'server', hostAssetId: 3617426, online: 'online' }
const waf = { ...source, assetId: 3617446, assetType: 'waf', hostAssetId: source.assetId }
const target = { ip: '172.16.2.99', assetId: 3617504, hostname: 'web PC', assetType: 'host', hostAssetId: 3617426, online: 'offline' }
const other = { ...source, assetId: 3617505 }
const config = { connections: { master: 'fixture', detect: 'fixture', graph: 'fixture' }, options: { fixedDependencies: [{ compositionId: 'troubleshooting-device-offline', versionId: 'fixture' }] } }
const input = { source: { ip: source.ip }, target: { ip: target.ip }, protocol: 'tcp', port: 8080 }
const mockList = (_args, matches) => ({ code: 200, total: matches.length, rows: matches })
function fixture({ assets = [waf, source, target], request = input, list = mockList } = {}) {
  const requests = [], childRequests = []
  const workflow = create(async (_server, operation, args) => {
    requests.push({ operation, args: structuredClone(args) })
    if (operation === 'list_soc_asset') {
      assert.equal(args.includeUnits, true)
      return list(args, assets.filter(asset => asset.ip === args.ip))
    }
    if (operation === 'get_soc_asset_by_asset_id') return { code: 200, data: assets.find(asset => args.assetId === asset.assetId) }
    if (operation === 'get_reachability_path_by_ip' || operation === 'get_graph_path_query') return { code: 200, data: { verdict: 'UNKNOWN' } }
    assert.fail(`身份回归不应调用其余接口：${operation}`)
  })
  const shared = workflow.prepare(request, config)
  const context = nodeId => ({ runId: 'fixture', nodeId, signal: new AbortController().signal, shared, progress() {}, call: fn => fn(),
    composition: async (dependency, childInput) => { childRequests.push({ dependency, childInput }); return { items: [], gaps: [] } },
  })
  return { shared, requests, childRequests, invoke(name, value = {}) { return workflow.components[name](value, config, context(name)) } }
}
async function advance(f, choice) {
  if (choice) assert.equal((await f.invoke('loopRule', choice)).validated, true)
  await f.invoke('loopExecute')
  await f.invoke('loopAppend')
  await f.invoke('loopCandidates')
  return f.invoke('loopDecision')
}

test('移交证据的源资产与 WAF 归属跨页核实后归一，目标仍是独立资产', async () => {
  const f = fixture({ list(args, matches) {
    if (args.ip === target.ip) return mockList(args, matches)
    return { code: 200, total: matches.length, rows: matches.slice(args.pageNum - 1, args.pageNum) }
  } })
  assert.equal((await f.invoke('loopFirst')).check, 'identity')
  let choice = await advance(f)
  assert.deepEqual(f.shared.scope.source, { ip: source.ip, assetId: source.assetId })
  assert.deepEqual(f.shared.scope.target, { ip: target.ip, assetId: target.assetId })
  assert.deepEqual(f.shared.scope.requested, input)
  const identity = Object.values(f.shared.facts)[0]
  assert.equal(identity.status, 'observed')
  assert.deepEqual(identity.endpoint_identities.source.candidates.map(item => item.assetId), [source.assetId])
  assert.deepEqual(identity.endpoint_identities.source.ownership, [{ componentAssetId: waf.assetId, hostAssetId: source.assetId }])
  assert.equal(identity.raw_receipt_refs.length, 3)
  assert.equal(choice.check, 'path')
  choice = await advance(f, choice)
  assert.equal(choice.check, 'sourceState')
  choice = await advance(f, choice)
  assert.equal(choice.check, 'targetState')
  choice = await advance(f, choice)
  assert.deepEqual(f.requests.filter(({ operation }) => operation === 'get_soc_asset_by_asset_id').map(({ args }) => args.assetId), [source.assetId, target.assetId])
  assert.ok(['availability', 'collectionCapability', 'portEvidence'].includes(choice.check), '身份消歧后允许进入下一项实际只读取证')
  f.shared.causes = [{ id: 'source-abnormal', status: 'supported' }]
  await f.invoke('availability')
  assert.deepEqual(f.childRequests[0].childInput.asset, { ip: source.ip, assetId: source.assetId }, '固定子诊断只接已核实的资产选择')
})

test('同 IP、同名、同超管但无直接组件归属的两台主机保持歧义；只保留对侧独立状态', async () => {
  const f = fixture({ assets: [other, waf, source, target] })
  assert.equal((await f.invoke('loopFirst')).check, 'identity')
  const choice = await advance(f)
  assert.equal(choice.check, 'targetState')
  const stop = await advance(f, choice)
  assert.equal(stop.route, 'stop')
  assert.match(stop.reason, /先从候选清单/)
  const result = await f.invoke('loopStop')
  assert.equal(result.status, 'incomplete')
  assert.deepEqual(result.identity_blocker.sides, ['source'])
  assert.equal(result.endpoint_identities.source.status, 'ambiguous')
  assert.deepEqual(result.endpoint_identities.source.candidates.map(item => item.selector), [{ ip: source.ip, assetId: source.assetId }, { ip: other.ip, assetId: other.assetId }])
  assert.equal(result.endpoint_identities.source.selected, undefined)
  assert.equal(f.shared.assets.source, undefined)
  assert.deepEqual(result.items.map(item => item.check).sort(), ['target-soc-state', 'unique-endpoints'])
  assert.equal(result.items.find(item => item.check === 'target-soc-state').online, 'offline')
  assert.deepEqual(f.requests.map(({ operation }) => operation), ['list_soc_asset', 'list_soc_asset', 'get_soc_asset_by_asset_id'])
  const blocked = ['source-soc-state', 'pathEvidence', 'policyEvidence', 'portEvidence', 'authentication']
  assert.deepEqual(result.unexecuted_checks.map(item => item.check), blocked)
  assert.ok(result.unexecuted_checks.every(item => item.execution_status === 'not_executed' && item.executed === false && item.blocking_sides.join() === 'source'))
  assert.deepEqual(result.unified_conclusion.partialFailures.notExecuted, blocked)
  assert.ok(!result.unified_conclusion.partialFailures.failed.some(item => item.check === 'unique-endpoints'))
  assert.equal(result.unified_conclusion.escalation.required, false)
  assert.equal(result.unified_conclusion.primaryRecommendation.recommendationId, 'endpoint-identity')
  assert.equal(result.unified_conclusion.primaryRecommendation.title, '先确认源端资产身份')
  assert.equal(result.recommendations[0].title, result.unified_conclusion.primaryRecommendation.title)
})

test('两端歧义保留各自候选、停止依赖取证且下一步确认两端', async () => {
  const f = fixture({ assets: [waf, source, other, target, { ...target, assetId: 3617506 }] })
  assert.equal((await f.invoke('loopFirst')).check, 'identity')
  assert.equal((await advance(f)).route, 'stop')
  const result = await f.invoke('loopStop')
  assert.equal(f.requests.length, 2)
  assert.deepEqual(result.identity_blocker.sides, ['source', 'target'])
  assert.equal(result.endpoint_identities.target.candidates.length, 2)
  assert.equal(result.unexecuted_checks.find(item => item.check === 'portEvidence').blocking_sides.join(), 'source,target')
  assert.equal(result.unified_conclusion.primaryRecommendation.title, '先确认源端和目标端资产身份')
})

test('明确 ID 精确核验并保留原选对象，错误 ID、跨 IP 归属、未知组件类型和不完整分页不猜对象', async () => {
  const f = fixture({ request: { ...input, source: { ip: source.ip, assetId: waf.assetId } } })
  const resolved = await f.invoke('resolve')
  assert.equal(resolved.endpoint_identities.source.selected.assetId, waf.assetId)
  assert.equal(f.shared.assets.source.assetId, waf.assetId)
  const mismatch = fixture({ request: { ...input, source: { ip: source.ip, assetId: target.assetId } } })
  assert.equal((await mismatch.invoke('resolve')).endpoint_identities.source.status, 'not_found')
  assert.equal(mismatch.shared.assets.source, undefined)
  for (const asset of [{ ...waf, hostAssetId: target.assetId }, { ...waf, assetType: 'unverified-type' }]) {
    const unverified = fixture({ assets: [asset, source, target] })
    assert.equal((await unverified.invoke('resolve')).endpoint_identities.source.status, 'ambiguous')
  }
  const incomplete = fixture({ list(args, matches) {
    return args.ip === source.ip ? { code: 200, total: 2, rows: args.pageNum === 1 ? [source] : [] } : mockList(args, matches)
  } })
  const rejected = (await incomplete.invoke('resolve')).endpoint_identities.source
  assert.equal(rejected.status, 'failed')
  assert.deepEqual(rejected.candidates, [])
  assert.equal(incomplete.shared.assets.source, undefined)
})
