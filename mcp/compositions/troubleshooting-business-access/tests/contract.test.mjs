import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const programRoot = process.env.HARNESS_PROGRAM_ROOT
assert.ok(programRoot && isAbsolute(programRoot), '请将 HARNESS_PROGRAM_ROOT 设为实际已安装程序根的绝对路径')
const require = createRequire(join(programRoot, 'platform/plugin/package.json'))
const { build } = require('esbuild')
const { workflowImports } = await import(join(programRoot, 'platform/plugin/src/mcp/workflow-imports.ts'))
const { assertReportModuleImports, reportModuleBindings } = await import(join(programRoot, 'platform/extensions/business-module.mts'))
const dataRoot = resolve(packageRoot, '../../..')
const { aliases: pinned, unresolved } = reportModuleBindings(dataRoot)
const aliases = { ...workflowImports(programRoot).aliases, ...pinned }
const compiled = await build({ absWorkingDir: packageRoot, entryPoints: [join(packageRoot, 'src/index.ts')], bundle: true, format: 'esm', platform: 'node', write: false, metafile: true, logLevel: 'silent', alias: aliases, external: [...unresolved.keys()] })
assertReportModuleImports(compiled.metafile, unresolved)
const { branchItems, create } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`)
const flow = JSON.parse(await readFile(join(packageRoot, 'flow.json'), 'utf8'))
const expectedBranches = ['source', 'target', 'path']
const config = { connections: { master: 'mock-master', detect: 'mock-detect', graph: 'mock-graph' } }
const hostname = `<img src=x onerror="alert('host')">&'host`
const message = `</td><script>alert("message")</script>&'message`
const input = (window = true) => ({ source: { ip: '192.0.2.10', assetId: 10 }, target: { ip: '192.0.2.20', assetId: 20 }, protocol: 'tcp', port: 443, ...(window ? { from: '2026-11-01T00:00:00Z', to: '2026-11-01T01:00:00Z' } : {}) })

function fixture({ failOperation, ambiguous = false, request = input(), assetPage, assetState, portEvidence, options } = {}) {
  const configured = options ? { ...config, options } : config
  const events = [], requests = [], signal = new AbortController().signal
  const assets = [
    { assetId: 10, ip: '192.0.2.10', hostname, online: false, stateEvidence: { signals: [{ source: 'heartbeat', observedAt: '2026-11-01T00:30:00Z', validity: 'VALID', supportsOnline: false }] } },
    { assetId: 20, ip: '192.0.2.20', hostname: 'target', online: true, stateEvidence: { signals: [{ source: 'heartbeat', observedAt: '2026-11-01T00:30:00Z', validity: 'VALID', supportsOnline: true }] } },
  ]
  let callDepth = 0
  const soc = async (connection, operation, args, requestSignal) => {
    assert.ok(callDepth > 0, '每个SOC请求必须经过context.call')
    assert.ok(requestSignal instanceof AbortSignal)
    assert.notEqual(requestSignal, signal, '请求必须另有单次timeout边界')
    requests.push({ connection, operation, args: structuredClone(args) })
    if (operation === failOperation) throw new Error(message + ' HTTP 502')
    switch (operation) {
      case 'list_soc_asset': {
        const matches = assets.filter(asset => asset.ip === args.ip)
        if (ambiguous && matches.length) matches.unshift({ ...matches[0], assetId: matches[0].assetId + 1 })
        return assetPage ? assetPage(args, matches) : { code: 200, rows: matches, total: matches.length }
      }
      case 'get_reachability_path_by_ip': return { code: 200, data: { routeOnlyPath: [], status: 'UNKNOWN' } }
      case 'get_soc_asset_by_asset_id': {
        const asset = assets.find(asset => asset.assetId === args.assetId)
        return { code: 200, data: assetState?.(asset) ?? asset }
      }
      case 'list_detect_alert': return { code: 200, data: { groups: [], totalGroups: 0, totalAlerts: 0, truncated: false, snapshotId: `mock-${args.req.assetId}`, asOf: '2026-11-01T01:00:00Z' } }
      case 'get_graph_path_query': return { code: 200, data: { diagnosis: { sourceIp: args.srcIp, targetIp: args.dstIp, port: args.port, protocol: args.protocol, portEvaluated: true, verdict: 'UNKNOWN' } } }
      case 'get_soc_asset_port_evidence':
        assert.ok(portEvidence, '监听取证需要声明固定响应')
        return { code: 200, data: { evidence: { items: portEvidence } } }
      case 'get_graph_path_evidence': return { code: 200, data: { sourceIp: args.srcIp, targetIp: args.dstIp, port: args.port, protocol: args.protocol,
        trafficEvidence: { status: 'AVAILABLE', windowStartMs: args.probeStartMs, windowEndMs: args.probeEndMs, unassigned: [], truncated: false } } }
      default: assert.fail(`Mock禁止未声明的接口（包括任何主动接口）：${operation}`)
    }
  }
  soc.fingerprint = connection => `mock-fingerprint:${connection}`
  const workflow = create(soc)
  const shared = workflow.prepare(request, configured)
  const context = nodeId => ({ runId: 'mock-contract-run', nodeId, signal, shared,
    progress(value) { events.push({ type: 'progress', nodeId, value: structuredClone(value) }) },
    async call(call) { callDepth++; try { return await call() } finally { callDepth-- } },
  })
  const invoke = async (name, value, nodeId) => { const result = await workflow.components[name](value, configured, context(nodeId)); events.push({ type: 'return', nodeId }); return result }
  return { workflow, shared, context, invoke, requests, events }
}

async function runKnown(options = {}) {
  const state = fixture(options)
  const resolved = await state.invoke('resolve', input(), 'resolve')
  assert.equal(resolved.ready, true)
  const source = await state.invoke('sourceState', {}, 'source-state')
  const target = await state.invoke('targetState', {}, 'target-state')
  const path = await state.invoke('path', {}, 'path')
  const results = []
  for (const [branch, value] of [['source', source], ['target', target], ['path', path]]) results.push(await state.invoke('branchResult', { branch, value }, `${branch}-terminal`))
  const report = await state.invoke('summary', { items: results }, 'summary')
  return { ...state, results, report }
}

test('冻结三路身份、对象和时间；历史窗口可省略', async () => {
  assert.deepEqual([...branchItems], expectedBranches)
  assert.equal(Object.isFrozen(branchItems), true)
  const state = fixture({ request: input(false) })
  const result = await state.invoke('resolve', input(false), 'resolve')
  assert.equal(result.ready, true)
  assert.equal(state.shared.scope.time.fault_started_at, null)
  assert.equal(state.shared.scope.time.query_window, null)
  assert.deepEqual(state.shared.scope.source, input(false).source)
  assert.throws(() => state.workflow.prepare({ ...input(false), from: '2026-11-01T00:00:00Z' }, config))
  assert.throws(() => state.workflow.prepare({ ...input(false), protocol: 'http' }, config))
})

test('当前 TCP 报障初查近期路径日志，同时保留当前设备状态口径', async () => {
  const request = input(false)
  const options = { lookupRecent: true }
  const state = fixture({ request, options })
  await state.invoke('resolve', request, 'resolve')
  const { time } = state.shared.scope
  assert.equal(time.query_window, null)
  assert.equal(time.fault_started_at, null)
  assert.equal(time.initial_log_window.to, time.observation_requested_at)
  assert.equal(Date.parse(time.initial_log_window.to) - Date.parse(time.initial_log_window.from), 600_000)
  const path = await state.invoke('readonlyEvidence', { check: 'pathEvidence' }, 'recent-logs')
  assert.deepEqual(state.requests.find(item => item.operation === 'get_graph_path_evidence')?.args, {
    srcIp: request.source.ip, dstIp: request.target.ip, port: request.port, protocol: request.protocol,
    probeStartMs: Date.parse(time.initial_log_window.from), probeEndMs: Date.parse(time.initial_log_window.to),
  })
  assert.equal(path.path_traffic.flowSummary.exact, 0)
  assert.equal(state.requests.filter(item => item.operation === 'get_event_by_id').length, 0)
  for (const side of ['source', 'target']) {
    const plan = await state.invoke('loopRule', { check: side + 'Alerts' }, side + '-alerts-plan')
    assert.equal(plan.validated, true, '真实诊断轮次应允许近期告警查询')
    await state.invoke(side + 'Alerts', {}, side + '-alerts')
  }
  const alertReads = state.requests.filter(item => item.operation === 'list_detect_alert')
  assert.deepEqual([...new Set(alertReads.map(item => item.args.req.assetId))].sort(),
    [state.shared.assets.source.assetId, state.shared.assets.target.assetId].map(String).sort())
  assert.ok(alertReads.every(item => item.args.req.from === time.initial_log_window.from
    && item.args.req.to === time.initial_log_window.to))
  assert.equal(fixture({ request: input(), options }).shared.scope.time.initial_log_window, undefined)
  assert.equal(fixture({ request }).shared.scope.time.initial_log_window, undefined)
})

test('完整分页、明确ID和候选冲突保留；同IP多资产不取首条', async () => {
  const state = fixture({ ambiguous: true, assetPage(args, matches) {
    const padding = Array.from({ length: 99 }, (_, index) => ({ ...matches[0], assetId: 1000 + index }))
    const candidates = [...padding, ...matches]
    return { code: 200, rows: candidates.slice((args.pageNum - 1) * args.pageSize, args.pageNum * args.pageSize), total: candidates.length }
  } })
  const result = await state.invoke('resolve', input(), 'resolve')
  assert.equal(result.ready, true)
  assert.deepEqual(state.shared.assets.source.assetId, 10)
  assert.deepEqual(state.shared.assets.target.assetId, 20)
  const resolveFact = Object.values(state.shared.facts).find(item => item.check === 'unique-endpoints')
  assert.equal(resolveFact.raw_receipt_refs.length, 4)
  const source = await state.invoke('sourceState', {}, 'source-state')
  assert.equal(state.shared.causes.find(item => item.id === 'source-abnormal').status, 'supported')
  assert.equal(source.status, 'unknown')
})

test('对象不唯一或上游读取失败只产生未知事实，不继续假造后继', async () => {
  const ambiguous = fixture({ ambiguous: true, request: { ...input(), source: { ip: '192.0.2.10' } } })
  const blocked = await ambiguous.invoke('resolve', ambiguous.shared.input, 'resolve')
  // 单端歧义不阻断另一端已唯一对象：ready 为部分就绪，歧义侧保留 unknown。
  assert.equal(blocked.ready, true)
  assert.equal(blocked.identity.source, false)
  const ambiguousFact = Object.values(ambiguous.shared.facts).find(item => item.check === 'unique-endpoints')
  assert.equal(ambiguousFact.status, 'partial')
  assert.equal(ambiguous.shared.assets.source, undefined)
  const failed = fixture({ failOperation: 'list_soc_asset' })
  const result = await failed.invoke('resolve', input(), 'resolve')
  const fact = Object.values(failed.shared.facts).find(item => item.check === 'unique-endpoints')
  assert.equal(result.ready, false)
  assert.equal(fact.executed, null)
  assert.equal(fact.execution_status, 'failed')
  assert.equal(fact.raw_receipt_refs.length, 2)
  assert.ok(fact.request_attempts.every(attempt => attempt.status === 'failed' && attempt.response_received === false))
  assert.ok(fact.gaps.some(gap => /HTTP 502|502/.test(String(gap.reason ?? gap))))
})

test('独立状态与路径查询经context.call；不提供窗口时告警不发请求', async t => {
  let timeouts = 0
  t.mock.method(AbortSignal, 'timeout', milliseconds => { assert.equal(milliseconds, 30_000); timeouts++; return new AbortController().signal })
  const state = fixture({ request: input(false) })
  await state.invoke('resolve', input(false), 'resolve')
  await state.invoke('sourceState', {}, 'source-state')
  const alerts = await state.invoke('sourceAlerts', {}, 'source-alerts')
  assert.equal(alerts.status, 'not_checked')
  assert.equal(timeouts, 3)
  assert.equal(state.requests.filter(item => item.operation.includes('alert')).length, 0)
  const tcp = await state.invoke('sourceTcp', {}, 'source-tcp')
  assert.equal(tcp.route, 'UNKNOWN')
  assert.equal(tcp.fact.executed, false)
  assert.equal(state.requests.some(item => /tcp|probe/i.test(item.operation)), false)
})

test('候选六态和轮次报告来自原子评估，不把状态标签当根因确认', async () => {
  const state = await runKnown()
  const sourceCause = state.report.causes.find(item => item.id === 'source-abnormal')
  const targetCause = state.report.causes.find(item => item.id === 'target-offline')
  assert.equal(sourceCause.status, 'supported')
  assert.equal(targetCause.status, 'refuted')
  assert.notEqual(sourceCause.status, 'confirmed')
  assert.ok(state.report.rounds.length >= 3)
  assert.equal(state.report.conclusion, 'inconclusive')
  assert.equal(state.report.active_probes_executed, false)
})

test('只读监听证据匹配冻结目标并保留原始回执，与原连接归因分开', async () => {
  const observation = { ip: input().target.ip, port: 443, protocol: 'tcp', sourceId: 'mock-collector',
    observedAt: '2026-11-01T00:30:00Z', validity: 'VALID', applicability: 'applicable' }
  const listener = { ...observation, predicate: 'listener-state', value: 'not-listening' }
  const service = { ...observation, predicate: 'service-state', value: 'stopped' }
  const foreign = { ...service, ip: '192.0.2.30' }
  for (const [status, items, accepted] of [
    ['supported', [foreign, listener], [1]],
    ['supported', [foreign, listener, service], [1, 2]],
  ]) {
    const state = fixture({ portEvidence: items })
    const fact = await state.invoke('readonlyEvidence', { check: 'portEvidence' }, 'port-evidence')
    const receipt = fact.raw_receipt_refs[0].receipt_id
    assert.deepEqual(state.requests, [{ connection: 'mock-master', operation: 'get_soc_asset_port_evidence',
      args: { ip: observation.ip, port: 443, protocol: 'tcp' } }])
    assert.deepEqual(fact.atoms.map(atom => atom.id), accepted.map(index => `${receipt}:atom:${index}`))
    assert.ok(fact.atoms.every(atom => atom.source_id === 'mock-collector' && atom.transport_source_id === 'mock-master'
      && atom.receipt_id === receipt && atom.object_id === 'pair:192.0.2.10->192.0.2.20'))
    const candidate = state.shared.causes.find(cause => cause.id === 'service-not-listening')
    assert.equal(candidate.status, status)
    assert.deepEqual(candidate.confirmation_evidence_ids, [])
  }
})

test('目标有效离线在取证轮内触发同目标的设备可用性诊断', async () => {
  const request = input(false)
  const f = fixture({ request, assetState: asset => asset.assetId === request.target.assetId ? { ...asset, online: 'offline',
    stateEvidence: { online: 'offline', timeBasis: 'DATABASE_LOCAL', evaluatedAt: '2026-11-30T14:32:47', signals: [
      { source: 'PROBE_OR_COLLECTION_CONFIRMATION', validity: 'CURRENT', outcome: 'unreachable', supportsOnline: false,
        observedAt: '2026-11-30T14:30:18', validUntil: '2026-11-30T14:45:18' },
    ] } } : asset })
  await f.invoke('resolve', request, 'resolve')
  await f.invoke('targetState', {}, 'target-state')
  const decision = await f.invoke('loopDecision', {}, 'decision')
  assert.equal(decision.route, 'rule')
  assert.equal(decision.check, 'availability')
  const childConfig = { ...config, options: { fixedDependencies: [{ compositionId: 'troubleshooting-device-offline', versionId: 'fixture-version' }] } }
  const childCalls = []
  const context = Object.assign(f.context('availability'), { async composition(_selection, args) {
    childCalls.push(args)
    throw new Error('固定设备诊断执行回执超时')
  } })
  const components = f.workflow.components
  components.loopRule(decision, childConfig, context)
  await components.loopExecute({}, childConfig, context)
  components.loopAppend({}, childConfig, context)
  components.loopCandidates({}, childConfig, context)
  assert.deepEqual(childCalls, [{ asset: { ip: request.target.ip, assetId: request.target.assetId } }])
  const saved = Object.values(f.shared.facts).find(item => item.check === 'fixed-availability')
  assert.ok(saved.gaps.some(gap => gap.reason.includes('执行回执超时')))
  assert.equal(saved.execution_status, 'unknown')
  const next = components.loopDecision({}, childConfig, context)
  assert.equal(next.route, 'rule')
  assert.notEqual(next.check, 'availability')
  const done = await components.availability({}, childConfig, {
    ...f.context('availability-result'), async composition() { return { run_id: 'fixture-child', items: [], gaps: [] } },
  })
  assert.equal(done.execution_status, 'completed')
  assert.equal(done.executed, true)
  assert.equal(done.status, 'unknown')
})

test('汇总只接受三条唯一分支；progress失败不释放事实', async () => {
  const state = await runKnown()
  await assert.rejects(async () => state.workflow.components.summary({ items: state.results.slice(0, 2) }, config, state.context('bad-summary')))
  await assert.rejects(async () => state.workflow.components.summary({ items: [state.results[0], state.results[0], state.results[2]] }, config, state.context('bad-summary-2')))
  const broken = fixture(), context = broken.context('source-tcp')
  context.progress = () => { throw new Error('mock-persist-failed') }
  await assert.rejects(async () => broken.workflow.components.sourceTcp({}, config, context), /mock-persist-failed/)
  assert.equal(Object.hasOwn(broken.shared.facts, context.nodeId), false)
})

test('原生画布显式循环、四条件、独立终态与原子步骤接线', () => {
  const graph = flow.data, nodes = new Map(graph.nodes.map(node => [node.id, node]))
  assert.equal(nodes.size, 13)
  assert.equal(graph.edges.length, 14)
  assert.equal(nodes.has('summary'), false)
  assert.equal(nodes.has('source-gate'), false)
  assert.deepEqual(nodes.get('gate').data.node.outputs.map(output => output.name), ['sufficient', 'rule', 'proposal', 'stop'])
  for (const id of ['rule', 'proposal']) assert.ok(graph.edges.some(edge => edge.source === id && edge.target === 'execute'))
  for (const [source,target] of [['execute','append'],['append','candidates'],['candidates','decision']]) assert.ok(graph.edges.some(edge => edge.source === source && edge.target === target))
  for (const edge of graph.edges) {
    assert.ok(nodes.has(edge.source) && nodes.has(edge.target))
    assert.ok(nodes.get(edge.source).data.node.outputs.some(output => output.name === edge.data.sourceHandle.name))
    assert.ok(nodes.get(edge.target).data.node.template[edge.data.targetHandle.fieldName])
  }
  for (const id of ['execute','append','candidates','decision','gate','rule','proposal']) assert.ok(nodes.get(id).data.node.outputs.every(output => output.allows_loop === true))
})

test('入口依赖只使用包内源码和声明的公共模块', async () => {
  const canonicalRoot = await realpath(packageRoot)
  const shared = new Set([await realpath(join(programRoot, 'platform/plugin/src/mcp/controlled-diagnostic-proposal.ts'))])
  shared.add(await realpath(join(programRoot, 'platform/plugin/src/mcp/json-canonical.ts')))
  shared.add(await realpath(join(packageRoot, 'src/diagnostic-context.ts')))
  shared.add(await realpath(join(programRoot, 'platform/plugin/src/mcp/action-api.ts')))
  const businessSources = new Set(await Promise.all(Object.values(pinned).map(path => realpath(path))))
  const reportDeps = Object.keys(compiled.metafile.inputs).filter(path => path.startsWith('src/generated/fault-report/')).sort()
  assert.deepEqual(reportDeps, ['business-html.mjs', 'fault-report-artifacts.mjs', 'index.mjs'].map(name => `src/generated/fault-report/${name}`))
  const inside = path => { const part = relative(canonicalRoot, path); return part === '' || part !== '..' && !part.startsWith('../') && !isAbsolute(part) }
  assert.equal(flow.metadata.hep.typescript, 'src/index.ts')
  for (const dependency of Object.keys(compiled.metafile.inputs)) {
    const path = await realpath(resolve(packageRoot, dependency))
    assert.ok(inside(path) || shared.has(path) || businessSources.has(path), `不允许未声明的包外编译依赖：${dependency}`)
  }
  async function checkLinks(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === 'versions' || entry.name === '.local' || entry.name === 'node_modules') continue
      const path = join(directory, entry.name)
      assert.ok(inside(await realpath(path)), `包内资源不能软链到包外：${entry.name}`)
      if (entry.isDirectory()) await checkLinks(path)
    }
  }
  await checkLinks(packageRoot)
})

const artifactScript = (html, name) => html.match(new RegExp(`<script data-fault-${name}>([\\s\\S]*?)<\\/script>`, 'u'))?.[1]
const artifactPayload = html => JSON.parse(html.match(/<script id="fault-presentation-data" type="application\/json">([\s\S]*?)<\/script>/u)[1])

// Execute the frozen renderer against the actual artifact payload and template parts (not a browser test).
function projectHtml(html) {
  const parts = [...html.matchAll(/<template data-fault-part="([^"]+)">([\s\S]*?)<\/template>/gu)]
    .map(([, faultPart, innerHTML]) => ({ dataset: { faultPart }, innerHTML }))
  const rendered = { innerHTML: '' }
  const payload = { textContent: JSON.stringify(artifactPayload(html)) }
  const mount = { closest: () => null, replaceWith() {} }
  const document = {
    querySelectorAll: () => parts,
    getElementById: id => id === 'fault-presentation-data' ? payload : id === 'fault-mount' ? mount : null,
    createElement: () => rendered,
  }
  runInNewContext(artifactScript(html, 'renderer'), { document })
  return rendered.innerHTML
}

test('两个 HTML 同 Run、同 v3 文档，不附加重复缺口或旧打印壳', async () => {
  const { workflow, report } = await runKnown({ failOperation: 'get_soc_asset_by_asset_id' })
  const [html, details, chat] = workflow.artifacts(report)
  assert.match(html.contentType, /^text\/html/)
  const parsed = JSON.parse(details.body)
  assert.equal(parsed.run_id, report.run_id)
  assert.deepEqual(parsed.items, report.items)
  assert.deepEqual(parsed.causes, report.causes)
  assert.deepEqual(parsed.rounds, report.rounds)
  assert.deepEqual(parsed.unified_conclusion, report.unified_conclusion)
  assert.equal(chat.filename, 'business-access-report-chat.html')
  assert.ok(Buffer.byteLength(chat.body) <= 256 * 1024)
  assert.deepEqual(artifactPayload(html.body), artifactPayload(chat.body))
  for (const artifact of [html, chat]) {
    assert.match(artifact.body, /data-fault-template="fault-diagnosis\/v3"/u)
    assert.doesNotMatch(artifact.body, /fault-diagnosis\/v2|id="report-print-payload"|id="open-print"/u)
    assert.doesNotMatch(artifact.body, /id="fault-gaps"|data-fault-gaps|具体缺口与未执行检查/u)
    for (const name of ['renderer', 'runtime']) {
      const script = artifactScript(artifact.body, name)
      assert.equal(script, artifactScript(html.body, name))
      assert.ok(html.body.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`))
    }
    assert.equal(createHash('sha256').update(artifactScript(artifact.body, 'renderer')).digest('hex'), parsed.report_template.rendererSha256)
    const rendered = projectHtml(artifact.body)
    assert.match(rendered, new RegExp(`data-fault-run="${report.run_id}"`, 'u'))
    const checks = rendered.match(/<section[^>]*id="checks-section"[^>]*>([\s\S]*?)<\/section>/u)?.[1]
    assert.ok(checks)
    assert.deepEqual([...checks.matchAll(/class="item-number">(2\.\d+)</gu)].map(match => match[1]),
      ['2.1', '2.2', '2.3', '2.4', '2.5', '2.6'])
    assert.match(checks, /data-evidence-ref="F\d+"/u)
    assert.match(checks, /本轮没有对应的应用认证检查记录/u)
    assert.match(rendered, /id="next-section"[\s\S]*复验/u)
    assert.equal((rendered.match(/>预览报告<\/button>/gu) ?? []).length, 1)
    assert.match(rendered, /data-fault-resource="download"[^>]*>下载<\/button>[\s\S]*data-fault-resource="print"/u)
    assert.match(rendered, /<input type="checkbox" data-print-raw>含原始证据/u)
    assert.match(rendered, /data-evidence-ref="F\d+"[\s\S]*class="print-reference"/u)
    assert.doesNotMatch(artifact.body + rendered, /<img\b|<script>alert/i)
  }
  assert.doesNotMatch(chat.body, /http-equiv="Content-Security-Policy"/u)
  assert.equal(projectHtml(html.body), projectHtml(chat.body))
})

test('目录随建议切换；聊天仅裁剪原始回执并拒绝跨 Run 的证据引用', async () => {
  const { workflow, report } = await runKnown()
  const raw = '测试回执'.repeat(70_000)
  const run_id = report.run_id
  const input = { ...report, unified_conclusion: { rootCause: { statusCode: 'UNKNOWN' } },
    items: [{ id: 'port', check: 'portEvidence', run_id, execution_status: 'completed', raw_receipt_refs: [
      { run_id, receipt_id: 'same' }, { run_id: 'other-run', receipt_id: 'other' },
    ] }],
    raw_receipts: [{ id: 'same', raw }, { id: 'other', raw: '其他 Run 回执' }],
  }
  const [html, , chat] = workflow.artifacts(input)
  const full = artifactPayload(html.body), bounded = artifactPayload(chat.body)
  assert.deepEqual(full.report, bounded.report)
  assert.deepEqual(full.receipts, [{ id: 'same', content: raw, truncated: false }])
  assert.equal(bounded.receipts[0].id, 'same')
  assert.equal(bounded.receipts[0].truncated, true)
  assert.ok(Buffer.byteLength(chat.body) <= 256 * 1024)
  const withoutNext = projectHtml(chat.body)
  assert.match(withoutNext, /href="#overview-section"[\s\S]*href="#checks-section"/u)
  assert.doesNotMatch(withoutNext, /(?:href="#|id=")next-section/u)
  const [withRecommendation] = workflow.artifacts({ ...input, unified_conclusion: { primaryRecommendation:
    { title: '核对目标服务', prerequisites: ['目标主机可管理时'], evidenceRefs: ['port'] } } })
  const withNext = projectHtml(withRecommendation.body)
  assert.match(withNext, /href="#next-section">3 核查与复验/u)
  assert.match(withNext, /id="next-section"[\s\S]*核对目标服务[\s\S]*目标主机可管理时/u)
})

const firewallSamples = [
  { object: 'OPNsense 边界防火墙（198.51.100.31）', count: 2 },
  { object: 'OPNsense 园区防火墙（198.51.100.32）', count: 1 },
].map(({ object, count }) => ({ object, count, status: 'unknown',
  message: `已采集配置包含放行规则；${count}项规则未能解析，待确认该设备的路径关联及规则适用性` }))
const otherFirewall = { object: '台账防火墙（198.51.100.31）', status: 'unknown', count: 0, message: '策略数据待核查' }
const pathGaps = [
  { reason: '源主机接口与归属证据不足，无法确认实际首跳' },
  { reason: '缺少 192.0.2.20:443 的回程记录；对照 route.iface == "wan.20"; 保留原值' },
  { reason: '各跳记录尚未关联为同一会话' },
]
const pathCompletion = '核对 192.0.2.10 → 192.0.2.20 的接口、路径与回程；将 route.iface 原值写入记录。'

async function recommendationExample() {
  const { workflow, report } = await runKnown()
  const run_id = report.run_id
  const fact = (id, check, fields) => ({ id, check, run_id, status: 'unknown', execution_status: 'completed', ...fields })
  const port = fact('port-record', 'portEvidence', {
    status_detail: 'NO_RECORD', observation_mode: 'SOC_LATEST',
    message: 'SOC暂无 192.0.2.20:443/TCP 端口记录，待核查监听状态',
    raw_receipt_refs: [{ run_id, receipt_id: 'port-receipt' }],
  })
  const policies = fact('path-policy-record', 'pathEvidence', {
    observation_mode: 'SOC_LATEST', message: '已查询相关设备 3 台，经过顺序待路径确认',
    candidate_policy_checks: [...firewallSamples, otherFirewall],
    evidence: { status: 'AVAILABLE', sameSessionConfirmed: false, trafficEvidence: { hops: [] } },
  })
  const routes = fact('route-candidates', 'routeEvidence', {
    evidence: { status: 'CANDIDATES', candidates: [{}] },
    gaps: [{ reason: 'SOC路由候选 status=CANDIDATES，candidates=1项' }, pathGaps[0]],
  })
  const otherRun = fact('other-run-route', 'routeEvidence', { run_id: 'other-run', message: '其他 Run 的路径记录' })
  const existingPath = report.items.find(item => item.check === 'configuration-path')
  assert.ok(existingPath, '同 Run 样本必须包含配置路径事实')
  // 正式事实同时有结构化 gaps 和拼接摘要；不能把摘要按标点切回若干条。
  const path = { ...existingPath, observation_mode: 'SOC_LATEST', gaps: pathGaps,
    message: `SOC 路径判定缺少证据：${pathGaps.map(gap => gap.reason).join('；')}` }
  const items = [...report.items.map(item => item === existingPath ? path : item), port, policies, routes, otherRun]
  const recommendation = (title, refs, fields) => ({
    title, state: 'PENDING', evidenceRefs: refs.map(ref => ref.id), ...fields,
  })
  const artifacts = workflow.artifacts({ ...report, items,
    raw_receipts: [...report.raw_receipts, { id: 'port-receipt', raw: { status: 'NO_RECORD' } }],
    unified_conclusion: { ...report.unified_conclusion,
      primaryRecommendation: recommendation('核查目标服务的监听进程与服务状态', [port]),
      followupRecommendations: [
        recommendation(`核查未能解析的设备策略：${firewallSamples.map(row => row.object).join('、')}`, [policies], {
          evidenceObjects: firewallSamples.map(({ object }) => ({ factId: policies.id, kind: 'candidate_policy_checks', object })),
        }),
        recommendation('补齐实际首跳、设备与接口路径', [path, routes, otherRun], { completionCriteria: pathCompletion }),
      ],
    },
  })
  const reportHtml = artifacts.find(artifact => artifact.id === 'report').body
  const chatHtml = artifacts.find(artifact => artifact.id === 'chat').body
  const rendered = projectHtml(reportHtml)
  assert.equal(projectHtml(chatHtml), rendered, '正式 report 和 chat 应渲染出相同正文与证据')
  const model = artifactPayload(reportHtml).report
  assert.equal(model.run_id, run_id)
  const [policyStep, pathStep] = model.unified_conclusion.followupRecommendations
  assert.deepEqual(policyStep.evidenceObjects?.map(({ object }) => object), firewallSamples.map(({ object }) => object), '两台待核防火墙进入正式投影')
  assert.deepEqual(pathStep.evidenceRefs, [path.id, routes.id], '路径和路由候选是两个有效同 Run 引用')
  assert.match(rendered, new RegExp(`data-fault-run="${run_id}"`, 'u'))
  const aliases = new Map(model.items.map((item, index) => [item.id, `F${index + 1}`]))
  assert.equal(aliases.has(otherRun.id), false)
  const alias = item => {
    assert.ok(aliases.has(item?.id), `同 Run 投影必须保留证据：${item?.check}`)
    return aliases.get(item.id)
  }
  const byCheck = check => alias(items.find(item => item.check === check))
  return { rendered, reportHtml, chatHtml, byCheck, port: alias(port), policies: alias(policies), path: alias(path), routes: alias(routes) }
}

function numberedRows(html, sectionId, chapter) {
  const section = html.match(new RegExp(`<section[^>]*\\bid="${sectionId}"[^>]*>([\\s\\S]*?)<\\/section>`, 'u'))?.[1]
  assert.ok(section, `必须渲染第 ${chapter} 章`)
  const headings = [...section.matchAll(new RegExp(`>(${chapter}\\.\\d+)<`, 'gu'))]
  return { section, rows: new Map(headings.map((heading, index) =>
    [heading[1], section.slice(heading.index, headings[index + 1]?.index)])) }
}

// Observe block and explicit line breaks in the rendered markup, not CSS classes or source formatting.
const lineFragments = html => html.replace(/[\r\n]+/gu, ' ').split(/<br\b[^>]*>|<\/(?:p|li|div|dt|dd|tr|h[1-6])>/giu)
const lineText = html => html.replace(/<[^>]*>/gu, '').replace(/&(quot|lt|gt|amp|#39);/gu, (_entity, code) =>
  ({ quot: '"', lt: '<', gt: '>', amp: '&', '#39': "'" })[code]).trim()
const visibleLines = html => lineFragments(html).map(lineText).filter(Boolean)

function assertCitations(html, aliases, label) {
  const cited = pattern => new Set([...html.matchAll(pattern)].map(match => match[1]))
  const expected = new Set(aliases)
  assert.deepEqual(cited(/<button\b[^>]*\bdata-evidence-ref="(F\d+)"/gu), expected, `${label} 可点引用`)
  assert.deepEqual(cited(/<span\b[^>]*class="print-reference"[^>]*>\[(F\d+)\]<\/span>/gu), expected, `${label} 打印静态引用`)
}

function assertSeparateLines(html, phrases) {
  const lines = visibleLines(html)
  const matches = phrases.map(parts => ({ parts, line: lines.findIndex(line => parts.every(part => line.includes(part))) }))
  const present = matches.filter(match => match.line !== -1)
  const issues = matches.filter(match => match.line === -1).map(match => `缺少完整依据行：${match.parts.join(' / ')}`)
  if (new Set(present.map(match => match.line)).size !== present.length) issues.push('不同设备/缺口的依据不能挤在同一行')
  assert.equal(issues.join('\n'), '')
}

test('业务访问正式 report/chat：核查与复验逐项展示同 Run 依据', async t => {
  const view = await recommendationExample()
  const next = numberedRows(view.rendered, 'next-section', 3)
  assert.deepEqual([...next.rows.keys()], ['3.1', '3.2', '3.3'])
  assert.match(next.section, /(?:尚未|未)执行/u)
  await t.test('3.1 端口 NO_RECORD 是一句可见依据，不判为未监听', () => {
    const row = next.rows.get('3.1')
    assertCitations(row, [view.port], '3.1')
    const sentence = '还没查到这个端口的监听记录，先核对目标主机上的服务'
    const lines = visibleLines(row)
    const occurrences = lines.reduce((count, line) => count + line.split(sentence).length - 1, 0)
    assert.equal(occurrences, 1, `3.1 应完整且仅显示一句无记录说明；实际可见行：${lines.join(' / ')}`)
    assert.doesNotMatch(row, /<details\b|<summary\b|待核查监听状态|端口未监听/u)
  })
  await t.test('3.2 两台防火墙各自对应规则解析情况', () => {
    const row = next.rows.get('3.2')
    assertCitations(row, [view.policies], '3.2')
    assertSeparateLines(row, firewallSamples.map(({ object, count }) => [object, `${count}项规则未能解析`]))
    assert.ok(!row.includes(otherFirewall.object), '不能因 IP 相同而把未选对象混入 3.2')
    assert.doesNotMatch(row, /<details\b|<summary\b/u)
  })
  await t.test('3.3 显示两个同 Run 引用、路径缺口和中文候选状态，保留完整文本', () => {
    const row = next.rows.get('3.3')
    assertCitations(row, [view.path, view.routes], '3.3')
    assert.ok(visibleLines(row).some(line => line.includes(pathCompletion)), '完成标准中的 IP 和自由文本保留在同一段')
    assertSeparateLines(row, [
      ...pathGaps.map(({ reason }) => [reason]),
      ['查到候选路由，实际走哪一条还要核实'],
    ])
    const lines = visibleLines(row)
    for (const reason of [pathGaps[0].reason, '查到候选路由，实际走哪一条还要核实']) {
      assert.equal(lines.reduce((count, line) => count + line.split(reason).length - 1, 0), 1, `正文应仅显示一次：${reason}`)
    }
    assert.doesNotMatch(lines.join('\n'), /candidates=1项/u, '路由原字段留在证据入口，不能重复出现在建议正文')
    assert.doesNotMatch(row, /<details\b|<summary\b|其他 Run 的路径记录/u)
  })
  await t.test('第 2 章保留各排查项的分类及证据归属', () => {
    const checks = numberedRows(view.rendered, 'checks-section', 2)
    const expected = [
      ['查到离线记录', [view.byCheck('source-soc-state')]],
      ['设备在线', [view.byCheck('target-soc-state')]],
      ['端口状态待核查', [view.port]],
      ['本次未检查应用登录', []],
      ['原连接路径待核查', [view.path, view.policies, view.routes]],
      ['缺少实际策略命中证据', [view.path, view.policies]],
    ]
    assert.deepEqual([...checks.rows.keys()], expected.map((_, index) => `2.${index + 1}`))
    for (const [index, [state, refs]] of expected.entries()) {
      const number = `2.${index + 1}`, row = checks.rows.get(number)
      assert.equal(row.match(/\bdata-state="[^"]+"[^>]*>([^<]+)/u)?.[1], state, `${number} 分类`)
      assertCitations(row, refs, number)
    }
  })
  await t.test('2.5 路径与候选路由是各带同次引用的独立观测行', () => {
    const row = numberedRows(view.rendered, 'checks-section', 2).rows.get('2.5')
    const lines = lineFragments(row)
    const path = lines.find(line => line.includes(`data-evidence-ref="${view.path}"`))
    const route = lines.find(line => line.includes(`data-evidence-ref="${view.routes}"`))
    assert.ok(path && route, '应保留配置路径和候选路由观测')
    assert.notEqual(path, route, '配置路径和候选路由不可连成一行')
    assert.match(lineText(path), /路径|首跳/u)
    assert.match(lineText(route), /查到候选路由，实际走哪一条还要核实/u)
    assertCitations(path, [view.path], '2.5 配置路径')
    assertCitations(route, [view.routes], '2.5 候选路由')
  })
  await t.test('打印原件和聊天打印版不隐藏第 3 章的可读依据与静态编号', () => {
    for (const html of [view.reportHtml, view.chatHtml]) {
      const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gu)].map(([, style]) => style).join('\n')
      assert.doesNotMatch(styles, /[^{}]*\.next-evidence\b[^{}]*\{[^{}]*\bdisplay\s*:\s*none\b/iu,
        '不可隐藏整块 .next-evidence，否则其子元素 .print-reference 即使设为 display:inline 也不可见')
    }
  })
  await t.test('完整证据目录、原始回执入口和默认打印选项沿用', () => {
    for (const alias of [view.port, view.policies, view.path, view.routes]) {
      assert.ok(view.rendered.includes(`data-evidence-record="${alias}"`), `${alias} 应在本次证据目录中可回读`)
    }
    assert.match(view.rendered, /<button\b[^>]*\bdata-evidence-index\b[^>]*>完整证据目录/u)
    assert.match(view.rendered, /<button\b[^>]*\bdata-evidence-expand\b[^>]*>展开原始证据/u)
    const portRecord = [...view.rendered.matchAll(/<article\b[^>]*\bdata-evidence-record="(F\d+)"[^>]*>([\s\S]*?)<\/article>/gu)]
      .find(([, alias]) => alias === view.port)?.[2]
    assert.ok(portRecord, '端口引用应对应同 Run 证据记录')
    assert.match(portRecord, /<div\b(?=[^>]*\bdata-evidence-raw\b)(?=[^>]*\shidden(?:\s|>))[^>]*>[\s\S]*<pre\b[^>]*>[\s\S]*NO_RECORD/u)
    const checkbox = view.rendered.match(/<input\b[^>]*\bdata-print-raw\b[^>]*>/u)?.[0]
    assert.ok(checkbox, '保留含原始证据复选框')
    assert.match(checkbox, /\btype="checkbox"/u)
    assert.doesNotMatch(checkbox, /\schecked(?:\s|=|\/?>)/iu, '默认不打印原始证据')
  })
})
