import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import replay, { pathReply } from './target-connection-fixture.mjs'

// 与本包端点回归相同：内存构建真实入口，只替换 SOC 边界，不运行线上 MCP 或 LFX。
globalThis.fetch = () => { throw new Error('目标侧证据回归禁止网络') }
const programRoot = process.env.HARNESS_PROGRAM_ROOT
assert.ok(programRoot && isAbsolute(programRoot), 'HARNESS_PROGRAM_ROOT 必须是已安装程序根的绝对路径')
const { build } = createRequire(join(programRoot, 'platform/plugin/package.json'))('esbuild')
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const compiled = await build({ absWorkingDir: packageRoot, entryPoints: ['src/index.ts'], bundle: true, format: 'esm',
  platform: 'node', write: false, sourcemap: 'inline', alias: { '@harness-platform/security-operations': join(programRoot, 'platform/mcp/security-operations/src') } })
process.setSourceMapsEnabled(true)
const { create } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`)

const config = { connections: { master: 'ai-soc-master', event: 'ai-soc-event', graph: 'ai-soc-graph', detect: 'ai-soc-detect' } }
const sourcesOp = 'get_soc_asset_source_records'
const searchOp = 'search_event_evidence'
const resolveOp = 'get_soc_asset_source_identities_resolve'
const targetOps = [sourcesOp, searchOp, resolveOp]
const targetRows = replay.targetAssetReply.rows
const targetAsset = targetRows.find(asset => asset.ip === replay.request.target.ip && asset.assetType === 'host')
const replayObservations = replay.searchReply.data.observations
const sample = replayObservations.find(row => row.source.ocsf.src_endpoint.port === 57628)
const sourceIds = { sourceAssetId: sample.source.source_asset_id, externalId: sample.source.ocsf.unmapped.wazuh.agent_id }
const original = row => JSON.parse(row.source.ocsf.raw_data)
const eventTime = row => `${original(row).data.win.eventdata.utcTime.replace(' ', 'T')}Z`
const replyWith = (observations, complete = true) => ({ ...replay.searchReply,
  data: { ...replay.searchReply.data, observations, complete, cursor: complete ? null : '[omitted]' } })

function incompletePath() {
  const reply = structuredClone(replay.natPendingReply)
  reply.data.reason = 'l2_path_incomplete'
  delete reply.data.missingEvidence
  return reply
}
function changeEvent(row, mutate) {
  const copy = structuredClone(row), raw = original(copy)
  mutate(copy.source.ocsf, raw.data.win, copy.source, raw.agent)
  copy.source.ocsf.raw_data = JSON.stringify(raw)
  return copy
}
function mcpFailure(status, code, message) {
  return { isError: true, _meta: { 'io.deepseek.dsh/openapi-response': { status } },
    content: [{ type: 'text', text: JSON.stringify({ message, error: { code } }) }] }
}
function fixture({ request = replay.request, sourceAssetReply = replay.sourceAssetReply, targetAssetReply = replay.targetAssetReply,
  route = incompletePath(), exact = replay.exactPathReply, sourceRecordsReply = replay.sourceRecordsReply, identityReply = replay.identityReply,
  searchReply = replay.searchReply, portReply = replay.portReply, historicalPath = pathReply, onAlert, config: runConfig = config } = {}) {
  const calls = [], unexpected = [], signal = new AbortController().signal
  let callDepth = 0
  const rejectCall = (...args) => { unexpected.push(args); throw new Error('替身拒绝未声明的入口或参数') }
  const upstream = (connection, operation, args) => {
    switch (`${connection}/${operation}`) {
      case `ai-soc-master/${sourcesOp}`: return sourceRecordsReply
      case `ai-soc-master/${resolveOp}`: return identityReply
      case `ai-soc-event/${searchOp}`: return searchReply
      case 'ai-soc-master/list_soc_asset':
        if (args.ip === request.source.ip) return sourceAssetReply
        if (args.ip === request.target.ip) return targetAssetReply
        return rejectCall(connection, operation, args)
      case 'ai-soc-master/get_soc_asset_by_asset_id': {
        const asset = [...sourceAssetReply.rows, ...targetAssetReply.rows].find(asset => asset.assetId === args.assetId)
        if (!asset) return rejectCall(connection, operation, args)
        return { code: 200, data: { assetId: asset.assetId, ip: asset.ip, assetType: asset.assetType, hostname: asset.hostname } }
      }
      case 'ai-soc-master/get_soc_asset_port_evidence': return portReply
      case 'ai-soc-graph/get_reachability_path_by_ip': return route
      case 'ai-soc-graph/get_graph_path_query': return exact
      case 'ai-soc-graph/get_graph_path_evidence': return historicalPath
      case 'ai-soc-graph/get_reachability_policy_flow_evidence': return { code: 200, data: { status: 'UNAVAILABLE' } }
      case 'ai-soc-graph/get_reachability_route_candidates': return { code: 200, data: { status: 'CANDIDATES', candidates: [] } }
      case 'ai-soc-detect/list_detect_alert': return onAlert?.(args) ?? { code: 200, data: { groups: [], totalGroups: 0, totalAlerts: 0, truncated: false,
        snapshotId: 'fixture-empty-alerts', asOf: request.to } }
      default: return rejectCall(connection, operation, args)
    }
  }
  const soc = async (connection, operation, args, requestSignal, fingerprint) => {
    calls.push({ connection, operation, args: structuredClone(args) })
    if (!callDepth || !(requestSignal instanceof AbortSignal) || fingerprint !== soc.fingerprint(connection))
      return rejectCall(connection, operation, '未经过本次冻结连接或 context.call')
    return structuredClone(upstream(connection, operation, args))
  }
  soc.fingerprint = connection => `fixture:${connection}`
  const workflow = create(soc), shared = workflow.prepare(structuredClone(request), runConfig)
  const invoke = (nodeId, value = {}) => workflow.components[nodeId](value, runConfig, { runId: 'target-connection-offline', nodeId,
    shared, signal, progress() {}, async call(fn) { callDepth++; try { return await fn() } finally { callDepth-- } } })
  return { request, shared, invoke, calls, unexpected }
}

async function run(options = {}) {
  const f = fixture(options), checks = []
  let choice = await f.invoke('loopFirst')
  assert.equal(choice.check, 'identity')
  for (;;) {
    assert.equal(choice.validated, true)
    assert.ok(!checks.includes(choice.check), `规则回边不得重复 ${choice.check}`)
    checks.push(choice.check)
    const executed = await f.invoke('loopExecute')
    assert.equal(executed.check, choice.check)
    await f.invoke('loopAppend')
    await f.invoke('loopCandidates')
    const next = await f.invoke('loopDecision')
    if (next.route !== 'rule') {
      assert.ok(['proposal', 'stop'].includes(next.route), `无失败客户端或应用证据，不应判因果充分：${next.route}`)
      // 只跑固定规则，不进受控模型提议。报告由真实终点生成。
      const report = await f.invoke(next.route === 'stop' ? 'loopStop' : 'loopReport')
      assert.deepEqual(f.unexpected, [], '替身拒绝任何意外操作、扫描、探测或连接')
      assert.deepEqual(report.scope.requested, f.request)
      assert.equal(report.scope.tool_pool_version, 'v1')
      assert.equal(report.active_probes_executed, false)
      assert.equal(report.conclusion, 'inconclusive')
      assert.notEqual(report.unified_conclusion.rootCause.statusCode, 'CONFIRMED')
      assert.ok(report.causes.every(cause => cause.status !== 'confirmed'))
      return { ...f, checks, report }
    }
    choice = await f.invoke('loopRule', next)
  }
}

function targetFact(state, status, count) {
  const matches = state.report.items.filter(item => item.check === 'targetConnection')
  assert.equal(matches.length, 1, `规则顺序：${state.checks.join(' → ')}`)
  const [fact] = matches
  assert.equal(fact.status_detail, status)
  assert.equal(fact.target_connection.observations.length, count)
  assert.ok(state.report.rounds.some(round => round.evidence_ids.includes(fact.id)))
  assert.deepEqual(fact.atoms, [], '端口、观察、身份、无记录或查询失败均不是应用访问失败的根因原子')
  assert.ok(!state.report.unified_conclusion.rootCause.supportingFacts?.includes(fact.id))
  return fact
}
function targetCalls(state, operations = targetOps) {
  const calls = state.calls.filter(call => targetOps.includes(call.operation))
  const { source, target, port, sourcePort, from, to } = state.request
  const expected = {
    [sourcesOp]: { connection: config.connections.master, operation: sourcesOp, args: { assetId: targetAsset.assetId } },
    [searchOp]: { connection: config.connections.event, operation: searchOp, args: { body: { from: Date.parse(from), to: Date.parse(to), classUid: 4001,
      filters: { 'ocsf.device.ip': [target.ip], 'ocsf.src_endpoint.ip': [source.ip], 'ocsf.dst_endpoint.ip': [target.ip],
        'ocsf.dst_endpoint.port': [String(port)], 'ocsf.connection_info.protocol_name': ['tcp'],
        ...(sourcePort === undefined ? {} : { 'ocsf.src_endpoint.port': [String(sourcePort)] }) }, size: 8 } } },
    [resolveOp]: { connection: config.connections.master, operation: resolveOp, args: sourceIds },
  }
  assert.deepEqual(calls, operations.map(operation => expected[operation]), '只读固定连接，按目标来源 → 单页搜索 → 唯一事件身份顺序执行')
}

function appRecommendation(state, process = sample.source.ocsf.actor.process.name) {
  const { message, unified_conclusion: { primaryRecommendation } } = state.report
  const recommendation = JSON.stringify(primaryRecommendation)
  for (const text of [message, recommendation]) {
    assert.ok(text.includes(state.request.target.ip) && text.includes(String(state.request.port)), '应用日志建议必须落到原目标服务')
    assert.ok(text.includes(eventTime(replayObservations.at(-1))), '报告应引用最近一条合成事件的观测时间')
    assert.match(text, /应用.*日志/u)
    assert.ok(text.includes(process), '必须说清哪个进程的日志需要核对')
  }
  assert.match(primaryRecommendation.title, /应用.*日志/u)
}

test('合成合同：V1 路径与端口检查后追加一次，NAT 尚待核对时五条主机入站只能作为候选', async () => {
  const state = await run({ route: replay.natPendingReply })
  targetCalls(state)
  const fact = targetFact(state, 'CANDIDATE', 5)
  assert.equal(fact.target_connection.association, 'CANDIDATE')
  assert.equal(fact.target_connection.complete, false, '单页的五条观察不是完整覆盖')
  // 删除只用于新分支的目标业务 MAC，作为原有规则顺序的对照；不直接改 shared 或模拟循环。
  const targetAssetReply = structuredClone(replay.targetAssetReply)
  const target = targetAssetReply.rows.find(asset => asset.assetId === targetAsset.assetId)
  delete target.ips.find(address => address.ip === replay.request.target.ip).mac
  const baseline = await run({ route: replay.natPendingReply, targetAssetReply })
  targetCalls(baseline, [])
  assert.deepEqual(state.checks.filter(check => check !== 'targetConnection'), baseline.checks, '原有规则的相对顺序不变')
  for (const check of ['path', 'pathEvidence', 'portEvidence'])
    assert.ok(state.checks.indexOf(check) >= 0 && state.checks.indexOf(check) < state.checks.indexOf('targetConnection'), `${check} 应先于目标观察`)
  assert.equal(state.report.items.find(item => item.check === 'portEvidence').status_detail, 'NO_RECORD')
  assert.equal(state.report.items.find(item => item.check === 'configuration-path').business_path.complete, false)
  assert.ok(fact.target_connection.observations.every(row => row.process.name === 'fixture-service.exe'))
  assert.ok(fact.target_connection.observations.some(row => row.sourcePort === 57628))
  assert.match(state.report.message, /NAT|地址转换/u)
  assert.ok(!JSON.stringify(state.report).includes(replay.searchReply.data.cursor), '不要发布或沿用回执游标')
})

test('正向与去重：相同 index+id 只保留一次、异 index 不合并；无失败客户端或应用日志不确认根因', async () => {
  const separateIndex = { ...sample, index: `${sample.index}-fixture` }
  const state = await run({ searchReply: replyWith([...replayObservations, structuredClone(sample), separateIndex], false) })
  targetCalls(state)
  const fact = targetFact(state, 'OBSERVED', 6)
  assert.equal(fact.target_connection.association, 'BOUND_OBSERVATION')
  const observations = fact.target_connection.observations
  assert.deepEqual(observations.map(row => [row.index, row.id]).sort(), [...replayObservations, separateIndex].map(row => [row.index, row.id]).sort())
  const observation = observations.find(row => row.id === sample.id && row.index === sample.index)
  assert.equal(observation.observedAt, eventTime(sample))
  assert.equal(observation.sourcePort, 57628)
  assert.deepEqual(observation.process, { name: 'fixture-service.exe', pid: sample.source.ocsf.actor.process.pid, uid: sample.source.ocsf.actor.process.uid })
  assert.equal(observation.observer.sourceAssetId, sourceIds.sourceAssetId)
  assert.equal(observation.observer.agentId, sourceIds.externalId)
  assert.equal(observation.reportedSourcePortMatched, false, '没有失败客户端源端口，不能认作同一失败会话')
  appRecommendation(state)
  assert.match(state.report.message, /未.{0,20}(失败|报障)|未.{0,20}(应用|会话)/u)
})

test('只有冻结显式源端口才加过滤，并单独核对每条返回的源端口', async () => {
  const state = await run({ request: { ...replay.request, sourcePort: 57628 }, searchReply: replyWith(replayObservations) })
  targetCalls(state)
  const fact = targetFact(state, 'OBSERVED', 1)
  const [observation] = fact.target_connection.observations
  assert.equal(observation.id, sample.id)
  assert.equal(observation.sourcePort, 57628)
  assert.equal(observation.reportedSourcePortMatched, true)
})

test('错窗、端口、方向及伪装链路不产生目标观察，也不当作已查明结果', async t => {
  const corrupt = [
    ['冻结窗口不含返回事件', { request: { ...replay.request, from: '2030-01-02T03:01:24.000Z', to: '2030-01-02T03:06:28.000Z' }, searchReply: replyWith([sample]) }],
    ['Sysmon 原文 UTC 越窗（OCSF 时间仍在窗内）', { searchReply: replyWith([changeEvent(sample, (_o, win) => { win.eventdata.utcTime = '2030-01-02 01:00:00.000' })]) }],
    ['目的端口不符', { searchReply: replyWith([changeEvent(sample, (o, win) => { o.dst_endpoint.port = 8081; win.eventdata.destinationPort = '8081' })]) }],
    ['OCSF 方向为出站', { searchReply: replyWith([changeEvent(sample, o => { o.connection_info.direction_id = 2 })]) }],
    ['Sysmon 原文为本机主动建立（OCSF 方向仍标入站）', { searchReply: replyWith([changeEvent(sample, (_o, win) => { win.eventdata.initiated = 'true' })]) }],
    ['Sysmon 原文进程不符', { searchReply: replyWith([changeEvent(sample, (_o, win) => { win.eventdata.image = 'C:\\fixture\\other.exe' })]) }],
  ]
  for (const [name, options] of corrupt) await t.test(name, async () => {
    const state = await run(options)
    targetCalls(state, [sourcesOp, searchOp])
    targetFact(state, 'OUT_OF_SCOPE', 0)
  })
})

test('相同 IP 不等于相同设备：资产、源引用、观测 IP 或 MAC 不一致均不得绑定', async t => {
  const mutations = [
    ['同 IP 异资产', data => { data.assetId = targetAsset.assetId + 1 }],
    ['异源引用', data => { data.observation.sourceRef = 'fixture-other-source' }],
    ['异 IP', data => { data.observation.ip = '192.0.2.3' }],
    ['同 IP 异 MAC', data => { data.observation.mac = '02:00:00:00:00:01' }],
  ]
  for (const [name, mutate] of mutations) await t.test(name, async () => {
    const identityReply = structuredClone(replay.identityReply)
    mutate(identityReply.data)
    const state = await run({ identityReply })
    targetCalls(state)
    targetFact(state, 'SOURCE_MISMATCH', 0)
  })
})

test('台账没有唯一 edr_agent 来源时不运行事件搜索或身份解析', async () => {
  const sourceRecordsReply = structuredClone(replay.sourceRecordsReply)
  const edr = sourceRecordsReply.data.find(record => record.source === 'edr_agent')
  sourceRecordsReply.data.push({ ...edr, sourceRef: 'fixture-another-edr' })
  const state = await run({ sourceRecordsReply })
  targetCalls(state, [sourcesOp])
  targetFact(state, 'BINDING_UNAVAILABLE', 0)
})

test('只有历史监听没有连接证据：监听不是收到应用请求，更不是恢复或失败', async () => {
  // 合成历史资产条目；仅在本用例投影为现有端口接口的响应形状。
  const { sourceAssetId: assetId, sourceDeviceId: source, fields } = replay.historicalListener
  assert.ok(Date.parse(fields.observed_at) < Date.parse(replay.request.from))
  const portReply = { ...replay.portReply, data: { ...replay.portReply.data, assetId, port: fields.local_port,
    protocol: fields.protocol, status: fields.state.toUpperCase(), recordedAt: fields.observed_at, source, service: fields.process } }
  const state = await run({ portReply, searchReply: replyWith([]) })
  targetCalls(state, [sourcesOp, searchOp])
  const port = state.report.items.find(item => item.check === 'portEvidence')
  assert.equal(port.status_detail, 'LISTENING')
  assert.equal(port.evidence.recordedAt, fields.observed_at)
  targetFact(state, 'NO_MATCH', 0)
  assert.ok(!state.report.path_traffic?.sameSessionConfirmed)
})

test('监听采集 HTTP 400 保留失败，不冒充未监听或应用失败，也不覆盖目标观察', async () => {
  // 模拟现有端口证据入口返回 HTTP 400，不接入新的采集查询。
  const portReply = mcpFailure(400, 'FIXTURE_COLLECTION_HTTP_400', replay.collectionFailure.error)
  const state = await run({ portReply })
  targetCalls(state)
  const port = state.report.items.find(item => item.check === 'portEvidence')
  assert.equal(port.execution_status, 'failed')
  assert.notEqual(port.status_detail, 'NO_RECORD')
  assert.match(port.message, /fixture listener collection rejected/u)
  assert.equal(port.request_attempts[0].http_status, 400)
  assert.equal(state.report.causes.find(cause => cause.id === 'service-not-listening').status, 'unknown')
  targetFact(state, 'OBSERVED', 5)
})

test('事件读取失败、未完整返回和明确空分页分开处理；都不是业务根因', async t => {
  const failed = mcpFailure(503, 'FIXTURE_SEARCH_UNAVAILABLE', 'fixture event evidence unavailable')
  for (const [status, searchReply] of [['READ_FAILED', failed], ['QUERY_INCOMPLETE', replyWith([], false)], ['NO_MATCH', replyWith([])]])
    await t.test(status, async () => {
      const state = await run({ searchReply })
      targetCalls(state, [sourcesOp, searchOp])
      const fact = targetFact(state, status, 0)
      if (status === 'READ_FAILED') {
        const attempt = fact.request_attempts.find(entry => entry.name === searchOp)
        assert.equal(attempt.http_status, 503)
        assert.equal(attempt.error_code, 'FIXTURE_SEARCH_UNAVAILABLE')
        assert.match(fact.message, /fixture event evidence unavailable/u)
      }
    })
})

test('缺失 event 绑定时不尝试目标侧取证，也不替换连接', async () => {
  const { event, ...connections } = config.connections
  const state = await run({ config: { connections } })
  targetCalls(state, [])
  assert.ok(!state.checks.includes('targetConnection'))
})

test('显式选择源主机且同 IP WAF 已归属于该主机：NO_RECORD 后仍查原窗口目标事件', async () => {
  const [source] = replay.sourceAssetReply.rows
  const component = { ...source, assetId: source.assetId + 1, assetType: 'waf', hostAssetId: source.assetId }
  const request = { ...replay.request, source: { ip: source.ip, assetId: source.assetId },
    target: { ip: targetAsset.ip, assetId: targetAsset.assetId } }
  const state = await run({ request, sourceAssetReply: { code: 200, rows: [source, component], total: 2 },
    route: replay.natPendingReply, historicalPath: { code: 500, msg: 'fixture: historical path window unavailable' } })
  assert.equal(state.report.items.find(fact => fact.check === 'pathEvidence').execution_status, 'failed')
  const identity = state.report.items.find(fact => fact.check === 'unique-endpoints').endpoint_identities.source
  assert.equal(identity.status, 'resolved')
  assert.equal(identity.selected.assetId, source.assetId)
  assert.deepEqual(identity.candidates.map(item => item.assetId), [source.assetId, component.assetId])
  assert.deepEqual(identity.ownership, [{ componentAssetId: component.assetId, hostAssetId: source.assetId }])
  assert.equal(state.report.items.find(fact => fact.check === 'portEvidence').status_detail, 'NO_RECORD')
  assert.ok(state.checks.indexOf('targetConnection') > state.checks.indexOf('portEvidence'))
  targetCalls(state)
  targetFact(state, 'CANDIDATE', 5)
})

test('显式选择源 ID 仍不能把不归属的同 IP 对象当成同一设备', async t => {
  const [source] = replay.sourceAssetReply.rows
  const other = { ...source, assetId: source.assetId + 1 }
  for (const [name, row, selected] of [
    ['第二台源主机', other, source],
    ['WAF 未归属该主机', { ...other, assetType: 'waf', hostAssetId: source.assetId + 2 }, source],
    ['明确选中 WAF 组件而非宿主', { ...other, assetType: 'waf', hostAssetId: source.assetId }, other],
  ]) await t.test(name, async () => {
    const request = { ...replay.request, source: { ip: source.ip, assetId: selected.assetId } }
    const state = await run({ request, sourceAssetReply: { code: 200, rows: [source, row], total: 2 } })
    assert.equal(state.report.items.find(fact => fact.check === 'unique-endpoints').endpoint_identities.source.selected.assetId, selected.assetId)
    targetCalls(state, [])
    assert.ok(!state.checks.includes('targetConnection'))
  })
})

test('无显式历史窗、非 TCP 或目标同 IP 多资产时不搜索，不猜目标', async t => {
  const { from, to, ...withoutWindow } = replay.request
  const candidates = [...targetRows, { ...targetAsset, assetId: targetAsset.assetId + 1 }]
  for (const [name, options] of [
    ['无历史窗', { request: withoutWindow }], ['非 TCP', { request: { ...replay.request, protocol: 'udp' } }],
    ['目标两台同 IP 主机', { targetAssetReply: { ...replay.targetAssetReply, rows: candidates, total: candidates.length } }],
  ]) await t.test(name, async () => {
    const state = await run(options)
    targetCalls(state, [])
    assert.ok(!state.checks.includes('targetConnection'))
    assert.ok(!state.report.items.some(item => item.check === 'targetConnection'))
  })
})

test('防火墙日志和目标进程日志独立去重，已查过相同目标仍不重发', async () => {
  const f = fixture({ searchReply: replyWith([]) })
  await f.invoke('resolve')
  await f.invoke('path')
  f.shared.receipts.fw = { operation: searchOp, attempted: true,
    arguments: { body: { filters: { 'ocsf.device.ip': ['203.0.113.17'], 'ocsf.dst_endpoint.ip': [f.request.target.ip] } } } }
  const check = () => f.invoke('readonlyEvidence', { check: 'targetConnection' })
  await check()
  assert.equal(f.calls.filter(row => row.operation === searchOp).length, 1)
  const second = await check()
  assert.equal(second.status_detail, 'ALREADY_ATTEMPTED')
  assert.equal(f.calls.filter(row => row.operation === searchOp).length, 1)
})

test('业务访问只重试明确准备中的只读告警快照，保持筛选条件不变', async () => {
  const queries = []
  const pending = {code:500,errorCode:'ALERT_QUERY_PREPARING',data:{retryAfterMs:1}}
  await run({onAlert:args => { queries.push(structuredClone(args)); if (queries.length === 1) return pending }})
  assert.ok(queries.length >= 2)
  assert.deepEqual(queries[0],queries[1])
  const {preparingAlert} = await import('../src/alert-ready.ts')
  assert.equal(preparingAlert('list_detect_alert',pending,2),undefined)
  assert.equal(preparingAlert('probe',pending,0),undefined)
  assert.equal(preparingAlert('list_detect_alert',{...pending,_meta:{'io.deepseek.dsh/openapi-response':{status:500}}},0),undefined)
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(preparingAlert('list_detect_alert',pending,0).wait(abort.signal), {name:'AbortError'})
})
