import test from 'node:test'
import assert from 'node:assert/strict'
import { create } from '../src/index.ts'

globalThis.fetch = () => { throw new Error('离线证据回归禁止网络') }
const asset = { assetId: 7, ip: '192.0.2.7' }
const observer = { assetId: 1, ip: '192.0.2.1' }
const binding = { assetId: 7, deviceId: 'dev-7' }
const config = { connections: { master: 'ai-soc-master', graph: 'graph', detect: 'detect', ingest: 'ingest', event: 'ai-soc-event' } }
const now = new Date(Date.now() - 5_000).toISOString()
const observed = (predicate, value, more = {}) => ({
  predicate, value, objectId: 'asset:7', sourceId: 'test-inventory', validity: 'VALID', applicability: 'applicable', observedAt: now, ...more,
})
const signal = { source: 'soc-heartbeat', validity: 'VALID', observedAt: now, supportsOnline: false }
const task = (...items) => ({ ...binding, evidence: { items } })
async function run({ status = [], signals = [signal], runState = task(), input = {}, devices = [binding], change = {}, matches = [asset] } = {}) {
  const calls = [], progress = []
  const workflow = create(async (server, operation, args) => {
    calls.push({ operation, args, server })
    if (change[operation]) return change[operation](args)
    if (operation === 'list_soc_asset') {
      const rows = args.ip === asset.ip ? matches : [observer]
      return { code: 200, rows, total: rows.length }
    }
    const replies = {
      get_soc_asset_by_asset_id: { ...asset, online: false, stateEvidence: { signals }, evidence: { items: status } },
      get_soc_asset_source_records: [],
      get_soc_asset_collection_capability: { assetId: asset.assetId, groups: [] },
      get_ingest_devices_by_asset_by_asset_id: devices,
      get_admin_ingest_devices_run_state: runState,
      get_admin_ingest_devices_plugin_configs: { ...binding, password: 'not-a-secret-test-value' },
      list_detect_alert: { snapshotId: 's', truncated: false, totalGroups: 0, totalAlerts: 0, groups: [] },
      search_event_evidence: { observations: [], complete: true },
      get_graph_path_query: { verdict: 'UNKNOWN' },
    }
    if (!(operation in replies)) throw new Error('不支持的操作 ' + operation)
    return { code: 200, data: replies[operation] }
  })
  const shared = workflow.prepare({ asset: { ip: asset.ip }, ...input }, config)
  const ctx = { runId: 'run-offline', nodeId: 'root/execute', signal: new AbortController().signal, shared, progress(value) { progress.push(value) }, call: fn => fn() }
  const c = workflow.components
  let value = c.loopFirst({}, config, ctx)
  for (let n = 0; n <= 24; n++) {
    await c.loopExecute(value, config, ctx)
    c.loopAppend({}, config, ctx)
    c.loopCandidates({}, config, ctx)
    value = c.loopDecision({}, config, ctx)
    if (value.route !== 'rule') break
    c.loopRule(value, config, ctx)
  }
  const result = c.loopReport({}, config, ctx)
  return { result, calls, progress, fact: check => result.items.find(item => item.check === check),
    cause: id => result.causes.find(row => row.id === id), ops: calls.map(row => row.operation) }
}

test('01 关机须有同设备电源记录，移除、过期、错设备和反证都不能确认关机', async () => {
  const off = observed('target-power-state', 'off')
  const management = observed('management-state', 'unreachable')
  const yes = await run({ status: [off, management] })
  assert.equal(yes.cause('device-offline').status, 'confirmed')
  assert.match(yes.result.root_causes[0].message, /关机|关闭电源/)
  assert.ok(yes.result.root_causes[0].evidence_ids.includes(yes.fact('soc-state').id))
  assert.ok(yes.ops.includes('list_detect_alert'), '确认一个点仍应查其他独立问题')
  for (const items of [[], [{ ...off, objectId: 'asset:8' }], [{ ...off, observedAt: '2020-01-01T00:00:00Z' }],
    [{ ...off, validity: 'UNKNOWN' }], [off, observed('target-power-state', 'on')]]) {
    const { result, cause } = await run({ status: [management, ...items] })
    assert.notEqual(cause('device-offline').status, 'confirmed')
    assert.equal(result.conclusion, 'inconclusive')
  }
})

test('02 当前诊断保留复验资格，独立回查 10 分钟告警、流量和日志，管理无响应仍核对采集任务', async () => {
  const { result, fact, ops, calls } = await run({ input: { observer } })
  assert.equal(result.scope.time.query_window, null)
  const { from, to } = result.scope.history_window
  assert.equal(Date.parse(to) - Date.parse(from), 600_000)
  assert.equal(calls.find(row => row.operation === 'list_detect_alert').args.req.from, from)
  for (const operation of ['get_soc_asset_collection_capability','get_ingest_devices_by_asset_by_asset_id','get_admin_ingest_devices_run_state',
    'get_admin_ingest_devices_plugin_configs','get_graph_path_query']) assert.ok(ops.includes(operation), operation)
  assert.equal(fact('collection-binding').response_verified, false)
  assert.equal(fact('raw-heartbeat').observed_at, now)
  assert.equal(fact('state-synchronization'), undefined)
  assert.equal(fact('configuration-path').analysis_scope, 'IP_PAIR_ONLY')
  const history = calls.filter(row => row.operation === 'search_event_evidence')
  assert.equal(history.length, 2)
  for (const { args: { body } } of history) {
    assert.equal(body.from, Date.parse(from))
    assert.equal(body.to, Date.parse(to))
    assert.equal(body.classUid, 4001)
    assert.deepEqual(Object.values(body.filters), [[asset.ip]])
  }
  assert.deepEqual(history.map(row => Object.keys(row.args.body.filters)[0]).sort(), ['ocsf.device.ip', 'ocsf.src_endpoint.ip'])
  assert.equal(result.root_causes.length, 0)
  assert.doesNotMatch(JSON.stringify(result), /not-a-secret-test-value/)
})

test('02 通信事件校验设备、时段和观察来源，SOC 离线与通信并存不直接归咎采集', async () => {
  const event = { id: 'one', index: 'events', source: { source_asset_id: 7, time: Date.parse(now),
    ocsf: { time: Date.parse(now), class_uid: 4001, device: { ip: asset.ip }, src_endpoint: { ip: asset.ip }, dst_endpoint: { ip: observer.ip }, raw_data: 'sensitive-payload' } } }
  const observations = [event, { ...event, id: 'two', source: { ...event.source, source_asset_id: 9 } },
    { ...event, id: 'three', source: { ...event.source, time: 1, ocsf: { ...event.source.ocsf, time: 1 } } }]
  const { result, fact } = await run({ change: { search_event_evidence: () => ({ code: 200, data: { complete: true, observations } }) } })
  assert.equal(fact('device-logs').matched, 1)
  assert.equal(fact('device-logs').rejected, 2)
  assert.equal(result.root_causes.length, 0)
  assert.doesNotMatch(JSON.stringify(result), /sensitive-payload/)
})

test('03 采集认证失败须由已绑定任务直接证明，查询超时、错误绑定和未核对的任务不算', async () => {
  const interrupted = observed('collection-state', 'interrupted')
  const authentication = observed('collection-authentication', 'failed')
  const yes = await run({ runState: task(interrupted, authentication) })
  assert.match(yes.cause('collection-interrupted').message, /认证失败/)
  assert.equal(yes.cause('collection-interrupted').status, 'confirmed')
  for (const options of [{ runState: task(authentication) }, { runState: { ...task(interrupted, authentication), deviceId: 'wrong' } },
    { runState: task(interrupted, { ...authentication, sourceId: 'other' }) },
    { runState: task(interrupted, authentication), devices: [binding, { ...binding, deviceId: 'second' }] },
    { change: { get_admin_ingest_devices_run_state: () => { throw new Error('timeout') } } }]) {
    const attempt = await run(options)
    assert.notEqual(attempt.cause('collection-interrupted').status, 'confirmed')
    if (options.devices) assert.ok(!attempt.ops.includes('get_admin_ingest_devices_run_state'))
  }
})

test('04 明确采集服务停止与同一任务中断关联，仅能归因该设备，不能由离线状态推广到其他设备', async () => {
  const stopped = observed('collection-service-state', 'stopped')
  const interrupted = observed('collection-state', 'interrupted')
  const { cause, result } = await run({ runState: task(interrupted, stopped) })
  assert.equal(cause('collection-interrupted').status, 'confirmed')
  assert.match(cause('collection-interrupted').message, /采集服务.*停止/)
  assert.notEqual(cause('device-offline').status, 'confirmed')
  assert.equal(result.root_causes.length, 1)
  const stale = await run({ runState: task(interrupted, { ...stopped, observedAt: '2020-01-01T00:00:00Z' }) })
  assert.equal(stale.result.root_causes.length, 0)
})

test('05 网卡停用需要同一接口的变更和当前状态，不可把另一块网卡的记录或掉线当停用', async () => {
  const admin = observed('interface-admin-state', 'disabled', { ip: asset.ip, interfaceName: 'eth0' })
  const change = observed('interface-change', 'disabled', { ip: asset.ip, interfaceName: 'eth0', eventId: 'event-1' })
  const confirmed = await run({ status: [admin, change] })
  assert.match(confirmed.result.root_causes[0].message, /eth0.*停用/)
  for (const status of [[admin], [admin, { ...change, interfaceName: 'eth1' }], [admin, { ...change, eventId: '' }],
    [observed('network-state', 'unreachable')]]) assert.equal((await run({ status })).result.root_causes.length, 0)
})

test('历史仅认可窗内原始证据，当前状态不能解释历史故障，采集状态和页面更新时间不冒充同步记录', async () => {
  const input = { from: '2020-01-01T00:00:00Z', to: '2020-01-01T00:30:00Z' }
  const status = [observed('target-power-state', 'off'), observed('management-state', 'unreachable')]
  const { result, fact } = await run({ input, status, runState: { ...binding, lastSeenAt: now, updateTime: now } })
  assert.deepEqual(result.scope.history_window, input)
  assert.equal(fact('raw-heartbeat'), undefined)
  assert.equal(fact('state-synchronization'), undefined)
  assert.equal(result.root_causes.length, 0)
  const sync = await run({ status: [observed('synchronization-state', 'stale')] })
  assert.equal(sync.fact('state-synchronization').observed_at, now)
  assert.notEqual(sync.cause('soc-data-not-updated').status, 'confirmed')
})

test('20 查询 400 或单一来源拒绝时保留原错误，其余独立来源能继续，拒绝同一来源不重试', async () => {
  const { result, fact, ops } = await run({ change: { get_soc_asset_by_asset_id: () => ({ code: 400, message: '参数错误' }),
    get_ingest_devices_by_asset_by_asset_id: () => ({ code: 403, message: '权限拒绝' }) } })
  assert.equal(fact('soc-state').execution_status, 'failed')
  assert.match(fact('soc-state').message, /400 参数错误/)
  assert.equal(fact('collection-binding').execution_status, 'failed')
  assert.ok(ops.includes('list_detect_alert'))
  assert.ok(ops.includes('search_event_evidence'))
  assert.ok(!ops.includes('get_admin_ingest_devices_run_state'))
  assert.equal(result.root_causes.length, 0)
})

test('身份歧义仅确认台账有多条匹配，不能标为设备离线；观察点不唯一不影响已核设备', async () => {
  const duplicates = await run({ matches: [asset, { ...asset, assetId: 8 }] })
  assert.equal(duplicates.cause('identity-gap').status, 'confirmed')
  assert.equal(duplicates.result.conclusion, 'inconclusive')
  assert.deepEqual(duplicates.ops, ['list_soc_asset'])
  const independent = await run({ input: { observer: { ip: observer.ip } }, change: { list_soc_asset: args => args.ip === observer.ip
    ? { code: 200, rows: [observer, { ...observer, assetId: 9 }], total: 2 } : { code: 200, rows: [asset], total: 1 } } })
  assert.ok(independent.ops.includes('get_soc_asset_by_asset_id'))
  assert.ok(!independent.ops.includes('get_graph_path_query'))
})

test('02 真实 SOC DATABASE_LOCAL 格式中仅采信有效期内的当前信号，过期的心跳原值可查', async () => {
  const local = ms => new Date(Date.now() + ms).toISOString().slice(0, -1)
  const current = { source: 'PROBE_OR_COLLECTION_CONFIRMATION', outcome: 'reachable', observedAt: local(-60_000),
    validity: 'CURRENT', supportsOnline: true, validUntil: local(60_000) }
  const expired = { source: 'AGENT_HEARTBEAT', outcome: 'OBSERVED', observedAt: local(-7200_000),
    validity: 'EXPIRED', supportsOnline: false, validUntil: local(-7000_000) }
  const response = (more = {}) => ({ ...asset, online: 'online', stateEvidence: { online: 'online', timeBasis: 'DATABASE_LOCAL',
    evaluatedAt: local(-1000), signals: [{ ...current, ...more }, expired] } })
  for (const more of [{}, { validUntil: local(-10_000) }]) {
    const { fact, result } = await run({ change: { get_soc_asset_by_asset_id: () => ({ code: 200, data: response(more) }) } })
    assert.equal(fact('soc-state').current_observation?.observedAt, more.validUntil ? undefined : current.observedAt)
    assert.equal(fact('raw-heartbeat').observed_at, expired.observedAt)
    assert.match(fact('raw-heartbeat').message, /过期|失效/)
    assert.equal(fact('raw-heartbeat').atoms.length, 0)
    assert.equal(result.root_causes.length, 0)
  }
})

test('中断的查询、缓存或错时证据不能确认根因，其他独立问题各自保留引用', async () => {
  const power = observed('target-power-state', 'off')
  const mgmt = observed('management-state', 'unreachable')
  for (const extra of [{ complete: false }, { success: false }, { cached: true }, { truncated: true }]) {
    const { result } = await run({ change: { get_soc_asset_by_asset_id: () => ({ code: 200, data: { ...asset, ...extra, evidence: { items: [power, mgmt] } } }) } })
    assert.equal(result.root_causes.length, 0)
  }
  const { result, fact } = await run({ status: [power, mgmt],
    runState: task(observed('collection-state', 'interrupted'), observed('collection-authentication', 'failed')) })
  assert.deepEqual(result.root_causes.map(row => row.id), ['device-offline', 'collection-interrupted'])
  assert.ok(result.root_causes[1].evidence_ids.includes(fact('collection-run-state').id))
})

test('采集和同步的有效记录同源同时才确认更新异常，单一接口掉线不算整机故障', async () => {
  const sync = observed('synchronization-state', 'stale')
  const healthy = observed('collection-state', 'healthy')
  const confirmed = await run({ runState: task(sync, healthy) })
  assert.equal(confirmed.cause('soc-data-not-updated').status, 'confirmed')
  for (const status of [[sync], [sync, { ...healthy, sourceId: 'other' }], [sync, { ...healthy, observedAt: new Date(Date.parse(now)-1000).toISOString() }]]) {
    assert.notEqual((await run({status})).cause('soc-data-not-updated').status, 'confirmed')
  }
  const carrier = observed('interface-carrier','down',{ip:asset.ip,interfaceName:'eth0'})
  const adjacent = observed('adjacent-link-state','down',{ip:asset.ip,interfaceName:'eth0'})
  assert.match((await run({status:[carrier,adjacent]})).cause('network-link-abnormal').message, /eth0.*断开/)
  assert.equal((await run({status:[carrier,{...adjacent,interfaceName:'eth1'}]})).result.root_causes.length,0)
})

test('离线路径仅使用核实的观察点和设备，保留每个候选片段，不把接入关系当作已定位的故障段', async () => {
  const candidate = { complete: false, sections: [{ steps: [
    { from: 'asset:1', to: 'asset:4', fromPort: 'eth0', toPort: 'GE1/0/2', evidence: 'MAC_LEARNING' },
    { from: 'asset:4', to: 'asset:7', fromPort: 'GE1/0/7', evidence: 'MAC_LEARNING' },
  ] }] }
  const path = { diagnosis: { sourceIp: observer.ip, targetIp: asset.ip, portEvaluated: false },
    networkPath: { deviceLabels: { 'asset:4': '交换机 B' }, candidates: [candidate, candidate] } }
  const query = data => ({ input: { observer }, change: { get_graph_path_query: () => ({ code: 200, data }) } })
  const { calls, fact, result } = await run(query(path))
  const item = fact('configuration-path')
  assert.deepEqual(calls.find(row => row.operation === 'get_graph_path_query').args,
    { srcIp: observer.ip, dstIp: asset.ip, includeNetworkPath: true, includeTrafficEvidence: false })
  assert.equal(item.candidate_path.candidates.length, 2)
  const steps = item.candidate_path.candidates[0].sections[0].steps
  assert.equal(steps[0].from.ip, observer.ip)
  assert.equal(steps[0].to.name, '交换机 B')
  assert.equal(steps[1].to.ip, asset.ip)
  assert.equal(steps[1].fromPort, 'GE1/0/7')
  assert.equal(result.root_causes.length, 0)
  for (const bad of [{ ...path, diagnosis: { sourceIp: asset.ip, targetIp: observer.ip } }, { ...path, natApplied: true }]) {
    assert.ok(!(await run(query(bad))).fact('configuration-path').candidate_path)
  }
})

test('独立排查不会把备用口或另一块网卡的异常归到目标地址', async () => {
  const status = [observed('interface-admin-state', 'disabled', { ip: observer.ip, interfaceName: 'eth1' }),
    observed('interface-change', 'disabled', { ip: observer.ip, interfaceName: 'eth1', eventId: 'a' })]
  assert.equal((await run({status})).result.root_causes.length, 0)
})

test('采集配置包装在 MCP 文本回执中时，所有进度与结果均不得含口令', async () => {
  const secret = 'masked-config-regression'
  const { result, progress } = await run({ change: { get_admin_ingest_devices_plugin_configs: () => ({
    content: [{ type: 'text', text: JSON.stringify({ code: 200, data: { deviceId: 'dev-7', password: secret } }) }],
  }) } })
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.equal(JSON.stringify(progress).includes(secret), false)
})

test('业务返回明确失败的采集任务可定位认证失败，传输失败与任务失败分开', async () => {
  const details = task(observed('collection-state', 'interrupted'), observed('collection-authentication', 'failed'))
  const allowed = await run({ runState: { ...details, status: 'FAILED' } })
  assert.equal(allowed.cause('collection-interrupted').status, 'confirmed')
  const rejected = await run({ change: { get_admin_ingest_devices_run_state: () => ({ code: 403, ...details }) } })
  assert.equal(rejected.result.root_causes.length, 0)
})

test('同一资源查询被拒绝后不重复查询，历史异向请求和访问错误不能伪装成查无记录', async () => {
  let n = 0
  const { fact, ops } = await run({ change: { search_event_evidence: () => {
    n++
    return { code: 403, message: '权限拒绝' }
  } } })
  assert.equal(n, 1)
  assert.equal(fact('device-traffic').execution_status, 'failed')
  assert.ok(ops.includes('list_detect_alert'))
  assert.equal(fact('device-logs'), undefined)
})

test('未登记的单一 IP 只核对该地址的流量和设备日志，不能升级为设备身份或根因', async () => {
  const ip = asset.ip
  const t = Date.parse(now)
  const event = (id, sourceIp, deviceIp, time = t) => ({ id, index: 'network', source: {
    time, source_asset_id: 99, ocsf: { time, class_uid: 4001, src_endpoint: { ip: sourceIp },
      dst_endpoint: { ip: '192.0.2.200' }, device: { ip: deviceIp }, raw_data: 'private-value' } } })
  const observations = [event('traffic', ip, observer.ip), event('log', observer.ip, ip),
    event('outside', ip, ip, t - 3_600_000), event('foreign', observer.ip, observer.ip)]
  const { ops, calls, fact, result } = await run({ change: {
    list_soc_asset: () => ({ content: [{ type: 'text', text: JSON.stringify({ total: 0, rows: [], code: 200, msg: '查询成功' }) }] }),
    search_event_evidence: () => ({ code: 200, data: { complete: true, observations } }),
  } })
  assert.deepEqual(ops, ['list_soc_asset','search_event_evidence','search_event_evidence'])
  assert.equal(result.scope.asset, undefined)
  assert.equal(fact('resolve').ready, false)
  assert.deepEqual(fact('resolve').exact_matches, {asset:0,observer:0})
  assert.equal(result.conclusion, 'inconclusive')
  assert.deepEqual(result.root_causes, [])
  assert.ok(result.causes.every(row => row.status !== 'confirmed'))
  assert.doesNotMatch(JSON.stringify(result), /private-value/)
  for (const [i, check, key, id] of [[1,'device-traffic','ocsf.src_endpoint.ip','traffic'],[2,'device-logs','ocsf.device.ip','log']]) {
    const { server, args: { body } } = calls[i]
    assert.equal(server, 'ai-soc-event')
    assert.deepEqual(body.filters, { [key]: [ip] })
    assert.equal(body.from, Date.parse(result.scope.history_window.from))
    assert.equal(body.to, Date.parse(result.scope.history_window.to))
    const evidence = fact(check)
    assert.equal(evidence.analysis_scope, 'IP_ONLY')
    assert.equal(evidence.ip, ip)
    assert.deepEqual(evidence.atoms, [])
    assert.deepEqual(evidence.observations.map(row => row.id), [id])
    assert.equal(evidence.rejected, 3)
    assert.match(evidence.message, /192\.0\.2\.7/)
    assert.doesNotMatch(evidence.message, /该设备上报|设备在线|设备离线/)
  }
})

test('未登记地址按用户给定时段查空结果，事件来源拒绝后不换条件重试', async () => {
  const from = '2026-01-02T05:00:00Z', to = '2026-01-02T05:02:00Z'
  const absent = await run({ matches: [], input: { from, to } })
  assert.deepEqual(absent.ops, ['list_soc_asset','search_event_evidence','search_event_evidence'])
  for (const call of absent.calls.slice(1)) {
    assert.equal(call.args.body.from, Date.parse(from))
    assert.equal(call.args.body.to, Date.parse(to))
  }
  assert.equal(absent.fact('device-logs').matched, 0)
  assert.equal(absent.fact('device-logs').complete, true)
  assert.equal(absent.fact('device-traffic').analysis_scope, 'IP_ONLY')
  const denied = await run({ matches: [], change: { search_event_evidence: () => ({ code:403, message:'权限拒绝' }) } })
  assert.deepEqual(denied.ops, ['list_soc_asset','search_event_evidence'])
  assert.equal(denied.fact('device-traffic').execution_status, 'failed')
  assert.equal(denied.fact('device-logs'), undefined)
})

test('地址有限定、观察点、歧义、台账拒绝或不完整时不降级到 IP 取证', async () => {
  for (const input of [{ observer }, ...[{assetId:7},{assetType:'switch'},{managementObject:'router'},{physicalVirtual:'virtual'}]
    .map(extra => ({asset:{ip:asset.ip,...extra}}))]) {
    assert.deepEqual((await run({ matches: [], input })).ops, ['list_soc_asset'])
  }
  for (const reply of [{code:403}, {code:200, rows:[], total:1}, {code:200, rows:[]}, {code:200,total:0},
    ...[{complete:false},{truncated:true},{cached:true},{success:false},{status:'DENIED'}].map(extra => ({code:200,rows:[],total:0,...extra})),
    {code:200,rows:[asset,{...asset,assetId:8}],total:2}]) {
    assert.deepEqual((await run({change:{list_soc_asset:()=>reply}})).ops,['list_soc_asset'],JSON.stringify(reply))
  }
})

test('同一查询必须有本次台账空记录原回执，不能凭传入的 IP 直接读取事件', async () => {
  const calls = []
  const workflow = create(async (_, op) => { calls.push(op); return {code:200,total:0,rows:[]} })
  const shared = workflow.prepare({asset:{ip:asset.ip}},config)
  const c = {runId:'r',nodeId:'resolve',shared,signal:new AbortController().signal,progress(){},call:fn=>fn()}
  await workflow.components.resolve({},config,c)
  const receipt = Object.values(shared.receipts)[0]
  for (const ctx of [{...c,runId:'another'}, {...c,shared:{...shared,receipts:{}}},
    {...c,shared:{...shared,receipts:{[receipt.id]:{...receipt,arguments:{ip:observer.ip}}}}}]) {
    await workflow.components.deviceLogs({},config,{...ctx,nodeId:'events'})
  }
  assert.deepEqual(calls,['list_soc_asset'])
})

test('04 采集暂停和停用是配置事实，仍查运行历史，不能把它解释成设备关机或整个采集服务停止', async () => {
  const affected = task(observed('collection-state', 'interrupted'), observed('collection-service-state', 'stopped'))
  for (const [flags, expected] of [[{ enabled: true, paused: true }, /暂停/], [{ enabled: false, paused: false }, /停用/]]) {
    const { fact, ops, result } = await run({ devices: [{ ...binding, ...flags }], runState: affected })
    assert.match(fact('collection-binding').message, expected)
    assert.ok(ops.includes('get_admin_ingest_devices_run_state'))
    assert.ok(ops.includes('get_admin_ingest_devices_plugin_configs'))
    assert.ok(ops.includes('list_detect_alert'))
    assert.match(fact('collection-run-state').message, /本次|当前/)
    assert.deepEqual(result.root_causes, [])
  }
  const historical = await run({ devices: [{ ...binding, paused: true }], runState: affected,
    input: { from: new Date(Date.parse(now) - 30_000).toISOString(), to: new Date(Date.parse(now) + 1_000).toISOString() } })
  assert.equal(historical.cause('collection-interrupted').status, 'confirmed', '当前配置不会改写过去有独立时间证据的事件')
})

test('04 台账已登记与采集实际启用是两回事，插件名和宿主机均不能用来确定采集方向', async () => {
  const plugins = ['generic-ssh', 'huawei-switch-snmp-trap', 'huawei-switch-syslog', 'snmp-metric']
    .map(pluginId => ({ pluginId, enabled: 0, lastStatus: 'error' }))
  const query = collectionConfig => run({ devices: [{ ...binding, enabled: true, paused: false, sourceIp: asset.ip, pluginIds: [] }],
    change: { get_soc_asset_by_asset_id: () => ({code: 200, data: { ...asset, hostIp: observer.ip, hostAssetId: observer.assetId,
      hasCollectionBinding: 0, collectionConfig, stateEvidence: { automaticProbe: { executionConfirmed: false },
        collectionHeartbeat: { reason: 'NO_VERIFIED_HEARTBEAT_SOURCE' } } } }) } })
  const disabled = await query(plugins)
  assert.match(disabled.fact('soc-state').message, /4.*采集.*(未启用|停用)/)
  assert.equal(disabled.result.root_causes.length, 0)
  assert.equal(disabled.result.scope.observer, null)
  assert.ok(!disabled.ops.includes('get_graph_path_query'))
  for (const config of [[], [...plugins, { pluginId: 'another', enabled: 1 }], [...plugins, {pluginId: 'unknown'}]]) {
    const mixed = await query(config)
    assert.doesNotMatch(mixed.fact('soc-state').message ?? '', /全部停用|均未启用/)
  }
})

test('04 绑定列表不完整不释放设备查询，运行回执缺少任务归属不得提升为本次根因', async () => {
  const interrupted = observed('collection-state', 'interrupted'), stopped = observed('collection-service-state', 'stopped')
  for (const flags of [{truncated:true},{cached:true},{complete:false},{total:2}]) {
    const { ops, result } = await run({ change: { get_ingest_devices_by_asset_by_asset_id: () => ({ code:200, data:[binding], ...flags }) },
      runState: task(interrupted, stopped) })
    assert.ok(!ops.includes('get_admin_ingest_devices_run_state'))
    assert.ok(ops.includes('search_event_evidence'))
    assert.deepEqual(result.root_causes, [])
  }
  const other = { ...stopped, objectId: 'asset:8' }
  for (const runState of [{ evidence: { items: [interrupted, stopped] } }, task(interrupted, other),
    task(interrupted, { ...stopped, sourceId: 'another' }), task(interrupted, { ...stopped, observedAt: new Date(Date.parse(now)-1000).toISOString() })]) {
    const record = await run({ runState })
    assert.deepEqual(record.result.root_causes, [])
  }
})

test('04 观察点必须由原请求及本次回执核实，不能查询自身或把反方向片段当成正向', async () => {
  const same = await run({ input: { observer: asset } })
  assert.ok(!same.ops.includes('get_graph_path_query'))
  assert.ok(same.ops.includes('search_event_evidence'))
  for (const flags of [{truncated:true}, {cached:true}, {complete:false}]) {
    const incomplete = await run({ input:{observer}, change:{list_soc_asset:args => args.ip === observer.ip
      ? {code:200,total:1,rows:[observer],...flags} : {code:200,total:1,rows:[asset]}} })
    assert.ok(!incomplete.ops.includes('get_graph_path_query'))
    assert.ok(incomplete.ops.includes('get_ingest_devices_by_asset_by_asset_id'))
  }
  const wrongDirection = await run({ input:{observer}, change:{get_graph_path_query:()=>({code:200,data:{
    diagnosis:{sourceIp:observer.ip,targetIp:asset.ip},networkPath:{candidates:[{sections:[{steps:[
      {from:'asset:7',to:'asset:1',evidence:'MAC_LEARNING'}]}]}]}}})} })
  assert.equal(wrongDirection.fact('configuration-path').candidate_path, undefined)
  assert.ok(wrongDirection.ops.includes('get_graph_path_query'))
  assert.ok(!wrongDirection.result.root_causes.length)
})

test('04 不能手工填入观察点绕过本次解析，也不能复用上次解析的采集绑定', async () => {
  const calls = []
  const workflow = create(async (_, op, args) => {
    calls.push(op)
    if (op === 'list_soc_asset') return {code:200,total:1,rows:[args.ip === observer.ip ? observer : asset]}
    if (op === 'get_ingest_devices_by_asset_by_asset_id') return {code:200,data:[binding]}
    return {code:200,data:{}}
  })
  const shared = workflow.prepare({asset,observer},config)
  const c = {runId:'r',nodeId:'resolve',shared,signal:new AbortController().signal,progress(){},call:fn=>fn()}
  await workflow.components.resolve({},config,c)
  const bound = await workflow.components.bindings({},config,{...c,nodeId:'binding'})
  await workflow.components.unknownPath({},config,{...c,runId:'other',nodeId:'wrong-run'})
  shared.scope.observer.ip = '192.0.2.250'
  await workflow.components.unknownPath({},config,{...c,nodeId:'wrong-ip'})
  for(const ref of bound.raw_receipt_refs) delete shared.receipts[ref.receipt_id]
  await workflow.components.runState(bound,config,{...c,nodeId:'wrong-binding'})
  assert.deepEqual(calls,['list_soc_asset','list_soc_asset','get_ingest_devices_by_asset_by_asset_id'])
})

test('04 告警提到另一设备、记录含采集设备编号，不会把这些对象当作采集点或共同故障', async () => {
  const { fact, result, ops } = await run({ devices: [{ ...binding, sourceIp: observer.ip }],
    change: {
      list_detect_alert: () => ({code:200,data:{snapshotId:'s',truncated:false,totalGroups:1,totalAlerts:1,groups:[{groupKey:'g'}]}}),
      get_detect_alert_group_members: () => ({code:200,data:{snapshotId:'s',groupKey:'g',members:[
        {alertId:'another',assetId:observer.assetId,ip:observer.ip,title:'采集服务停止'}],total:1,nextCursor:null}}),
    } })
  assert.equal(fact('alerts').complete, true)
  assert.ok(!ops.includes('get_graph_path_query'))
  assert.equal(result.scope.observer, null)
  assert.deepEqual(result.root_causes, [])
})

test('04 回执外层标记过期或不完整，内层的停服记录不能确认故障', async () => {
  const record = task(observed('collection-state','interrupted'), observed('collection-service-state','stopped'))
  for (const flags of [{cached:true},{truncated:true},{complete:false}]) {
    const {result, ops} = await run({ change: { get_admin_ingest_devices_run_state: () => ({code:200,data:record,...flags}) } })
    assert.ok(ops.includes('get_admin_ingest_devices_plugin_configs'))
    assert.deepEqual(result.root_causes, [])
  }
})

test('告警准备中只跟进原查询，保留过程，最终空快照按完成计', async () => {
  const reqs = []
  const {fact} = await run({change:{list_detect_alert: ({req}) => {
    reqs.push(req)
    return reqs.length===1 ? {code:500,errorCode:'ALERT_QUERY_PREPARING',data:{retryAfterMs:1}}
      : {code:200,data:{snapshotId:'ready',totalGroups:0,totalAlerts:0,truncated:false,groups:[]}}
  }}})
  assert.equal(reqs.length,2)
  assert.deepEqual(reqs[0],reqs[1])
  assert.equal(fact('alerts').execution_status,'completed')
  assert.equal(fact('alerts').raw_receipt_refs.length,2)
})

test('告警准备有次数上限，明确被拒不重试，其他诊断继续', async () => {
  for (const code of [500,403]) {
    const {ops,fact} = await run({change:{list_detect_alert:()=>({code,errorCode:'ALERT_QUERY_PREPARING',data:{retryAfterMs:1}})}})
    assert.equal(ops.filter(t=>t==='list_detect_alert').length,code===500?3:1)
    assert.equal(fact('alerts').execution_status,'failed')
    assert.ok(ops.includes('search_event_evidence'))
  }
})

test('采集能力为空时继续按已核资产查来源，保留同一设备的可公开信息', async () => {
  const {fact,ops}=await run({change:{get_soc_asset_source_records:()=>({code:200,data:[
    {assetId:7,source:'edr_agent',sourceRef:'hidden',lastSyncAt:now},{assetId:8,source:'other'}]})}})
  assert.ok(ops.includes('get_soc_asset_source_records'))
  assert.deepEqual(fact('collection-capability').asset_sources.map(s=>s.source),['edr_agent'])
  assert.ok(!JSON.stringify(fact('collection-capability').asset_sources).includes('hidden'))
})

test('SOC 用自身评估时刻判断当前信号，不能把相同信号移给历史时段',async()=>{
  const observation={source:'PROBE_OR_COLLECTION_CONFIRMATION',outcome:'unreachable',validity:'CURRENT',supportsOnline:false,
    observedAt:'2026-01-01T09:58:00',validUntil:'2026-01-01T10:02:00'}
  const {statusSignals}=await import('../src/device-evidence.ts')
  const snapshot={stateEvidence:{timeBasis:'DATABASE_LOCAL',evaluatedAt:'2026-01-01T10:00:00',signals:[observation]}}
  const receipt={id:'e1',received_at:'2026-01-01T02:00:00Z'}
  const scope={asset,time:{},history_window:{from:'2026-01-01T01:50:00Z',to:receipt.received_at}}
  assert.equal(statusSignals(snapshot,scope,receipt).current_observation?.observedAt,observation.observedAt)
  assert.equal(statusSignals(snapshot,{...scope,time:{query_window:scope.history_window}},receipt).atoms.length,0)
  snapshot.stateEvidence.evaluatedAt='2026-01-01T10:03:00'
  assert.equal(statusSignals(snapshot,scope,receipt).atoms.length,0)
})

test('从唯一采集任务核实观察点，按实际轮询和心跳方向查路径，拒绝身份不符的采集点',async()=>{
  for(const [direction,id,expected] of [['pull',1,1],['push',1,1],['pull',8,0],['',1,0]]){
    const {calls}=await run({devices:[{...binding,collectorIp:observer.ip,collectorAssetId:id,collectionDirection:direction}]})
    const queries=calls.filter(q=>q.operation==='get_graph_path_query')
    assert.equal(queries.length,expected)
    if(expected)assert.deepEqual([queries[0].args.srcIp,queries[0].args.dstIp],direction==='push'?[asset.ip,observer.ip]:[observer.ip,asset.ip])
  }
})

test('04 同一回执、同一采集进程和同一时刻的多个任务同时中断，才说明共同影响', async () => {
  const process = {collectorId:'c-1', processId:'p-7', taskId:'t-7'}
  const own = observed('collection-state','interrupted',process)
  const stop = observed('collection-service-state','stopped',process)
  const peer = {...own, objectId:'asset:8', taskId:'t-8'}
  const message = async (...rows) => (await run({runState:task(own,stop,...rows)})).cause('collection-interrupted').message
  assert.match(await message(peer), /同一采集进程.*2 台设备/)
  for (const changes of [{processId:'p-8'},{collectorId:'c-2'},{taskId:'t-7'},{taskId:null},
    {sourceId:'other'},{validity:'EXPIRED'},{observedAt:new Date(Date.parse(now)-1000).toISOString()}]) {
    assert.doesNotMatch(await message({...peer,...changes}), /同一采集进程/)
  }
  assert.doesNotMatch(await message(peer,{...peer,value:'healthy'}), /同一采集进程/)
  const mixed = await run({runState:task(own,{...stop,processId:'p-8'})})
  assert.notEqual(mixed.cause('collection-interrupted').status, 'confirmed')
})

test('采集与上报保留请求方向，中间设备仅提供候选身份，不推断端口故障',async()=>{
  for(const direction of ['pull','push']){
    const [src,dst]=direction==='push'?[asset,observer]:[observer,asset]
    const {fact}=await run({devices:[{...binding,collectorIp:observer.ip,collectorAssetId:1,collectionDirection:direction}],
      change:{get_graph_path_query:()=>({code:200,data:{diagnosis:{sourceIp:src.ip,targetIp:dst.ip},
        networkPath:{candidates:[{sections:[{steps:[
          {from:'asset:'+src.assetId,to:'asset:4',evidence:'MAC_LEARNING'},
          {from:'asset:4',to:'asset:'+dst.assetId,evidence:'MAC_LEARNING'},
        ]}]}]}}})}})
    const path=fact('configuration-path')
    assert.equal(path.collection_direction,direction)
    assert.equal(path.source.ip,src.ip)
    assert.equal(path.target.ip,dst.ip)
    assert.equal(path.candidate_path.candidates[0].sections[0].steps[0].from.ip,src.ip)
    assert.deepEqual(path.candidate_path.devices.map(x=>x.id),['4'])
    assert.equal(path.candidate_path.candidates[0].complete,false)
    assert.deepEqual(path.atoms,[])
  }
})

test('离线采集有有序路径时核对每一对接口，不用 IP 对判定某次心跳在其中丢失',async()=>{
  const route={diagnosis:{sourceIp:observer.ip,targetIp:asset.ip},
    routeOnlyPath:[{id:2,name:'B',ip:'192.0.2.2'},{id:3,name:'C',ip:'192.0.2.3'}],
    edges:[{source:'asset:1',target:'2'},{source:'2',target:'3',fromPort:'GE2',toPort:'GE3',ifIndex:2,peerIfIndex:3},
      {source:'3',target:'asset:7'}]}
  const get=async data=>(await run({input:{observer},change:{get_graph_path_query:()=>({code:200,data})}})).fact('configuration-path')
  const path=await get(route)
  assert.equal(path.business_path?.complete,true)
  assert.equal(path.link_checks.length,3)
  assert.equal(path.link_checks[1].from.interface,'GE2')
  assert.equal(path.link_checks[1].to.ifIndex,3)
  assert.ok(path.link_checks.every(link=>link.status==='unknown'))
  for(const bad of [{natApplied:true},{edges:route.edges.slice(1)},{edges:[...route.edges,route.edges[1]]},
      {diagnosis:{sourceIp:asset.ip,targetIp:observer.ip}},{routeOnlyPath:[route.routeOnlyPath[0],route.routeOnlyPath[0]]}]){
    assert.ok(!(await get({...route,...bad})).business_path)
  }
})

test('B7 候选边、冲突端口、备用链路与未解析地址转换均不能升级为采集路径',async()=>{
  const {collectionRoute,observerPath}=await import('../src/device-evidence.ts')
  const route={diagnosis:{sourceIp:observer.ip,targetIp:asset.ip},routeOnlyPath:[{id:2,ip:'192.0.2.2'}],
    edges:[{source:'asset:1',target:'2'},{source:'2',target:'asset:7'}]}
  for(const flags of [{candidate:true},{scope:'candidate'},{role:'standby'},{non_forwarding:true},{observation_conflict:true},{active:false}]){
    assert.equal(collectionRoute({...route,edges:[{...route.edges[0],...flags},route.edges[1]]},observer,asset),undefined)
  }
  const step={from:'asset:1',to:'asset:2',evidence:'MAC_LEARNING'}
  const graph=x=>({diagnosis:route.diagnosis,networkPath:{candidates:[{sections:[{steps:[{...step,...x}]}]}]}})
  assert.equal(observerPath({...graph({}),natCandidates:[{}]},{observer,asset}),undefined)
  assert.equal(observerPath(graph({binding_conflict:true}),{observer,asset}),undefined)
})

test('01/05 设备离线不能引用故障开始前的电源、其他资产或已标为备用的网卡记录', async () => {
  const power = observed('target-power-state', 'off')
  const management = observed('management-state', 'unreachable')
  const port = { ip: asset.ip, interfaceName: 'eth0' }
  const disabled = [observed('interface-admin-state', 'disabled', port), observed('interface-change', 'disabled', { ...port, eventId: 'change-7' })]
  for (const options of [
    { status: [power, management], input: { faultStartedAt: new Date(Date.parse(now) + 1000).toISOString() } },
    { status: [{ ...power, assetId: 8 }, management] }, { status: [{ ...power, cached: true }, management] },
    { status: disabled.map(row => ({ ...row, role: 'standby' })) },
    { status: [...disabled, observed('aggregation-role', 'standby', port)] },
    { status: disabled.map((row, i) => ({ ...row, ifIndex: i + 1 })) },
  ]) {
    const sample = await run(options)
    assert.equal(sample.result.root_causes.length, 0, JSON.stringify(options))
  }
})

test('03/04 运行回执中另一设备的认证记录不得归给当前任务，独立的停服原因仍保留', async () => {
  const stopped = observed('collection-service-state', 'stopped')
  const broken = observed('collection-state', 'interrupted')
  const other = observed('collection-authentication', 'failed', { deviceId: 'dev-8' })
  const mixed = await run({ runState: task(broken, other, stopped) })
  assert.match(mixed.cause('collection-interrupted').message, /停止/)
  assert.doesNotMatch(mixed.cause('collection-interrupted').message, /认证/)
  const single = await run({ runState: task(broken, other) })
  assert.notEqual(single.cause('collection-interrupted').status, 'confirmed')
})

const orderedRoute = {
  diagnosis: { sourceIp: observer.ip, targetIp: asset.ip },
  routeOnlyPath: [{ id: 2, name: 'B', ip: '192.0.2.2' }, { id: 3, name: 'C', ip: '192.0.2.3' }],
  edges: [
    { source: 'asset:1', target: '2', fromPort: 'eth0', toPort: 'GE1', ifIndex: 1, peerIfIndex: 1, vlan: 100 },
    { source: '2', target: '3', fromPort: 'GE2', toPort: 'GE3', ifIndex: 2, peerIfIndex: 3, vlan: 100 },
    { source: '3', target: 'asset:7', fromPort: 'GE4', toPort: 'eth0', ifIndex: 4, peerIfIndex: 1, vlan: 100 },
  ],
}
async function withLink(segment, change = () => {}) {
  const route = structuredClone(orderedRoute)
  const edge = route.edges[segment]
  const items = ['source', 'target'].map((side, i) => {
    const id = edge[side].replace(/^asset:/u, '')
    return observed('interface-carrier', 'down', { objectId: 'asset:' + id, sourceId: 'read-' + id,
      ip: '192.0.2.' + id, interfaceName: i ? edge.toPort : edge.fromPort, ifIndex: i ? edge.peerIfIndex : edge.ifIndex, vlan: 100 })
  })
  const response = { code: 200, data: { ...route, evidence: { items } } }
  change(items, response)
  const sample = await run({ input: { observer }, change: { get_graph_path_query: () => response } })
  assert.equal(sample.result.root_causes.length, 0)
  return sample.fact('configuration-path')
}

test('07–09 离线采集配置路径可定位同时报告断开的两端，不宣称本次心跳在此丢失', async () => {
  for (const index of [0, 1, 2]) {
    const path = await withLink(index)
    const link = path.link_checks[index]
    assert.deepEqual(path.link_checks.filter(row => row.status === 'abnormal'), [link])
    assert.deepEqual(link.evidence_ids, [path.path_scope.receipt_ids[0] + ':atom:0', path.path_scope.receipt_ids[0] + ':atom:1'])
    assert.equal(link.observed_at, now)
    assert.equal(link.from.observations[0].interface_name, orderedRoute.edges[index].fromPort)
    assert.equal(link.to.observations[0].interface_name, orderedRoute.edges[index].toPort)
    assert.match(link.message, /断开/)
    assert.equal(path.analysis_scope, 'IP_PAIR_ONLY')
  }
})

test('07–09/B3 离线采集不拼接错端口、错时、候选、备用、单侧或冲突回执', async () => {
  for (const change of [
    rows => { rows.pop() }, rows => { rows[0].ip = asset.ip }, rows => { rows[0].objectId = 'asset:7' },
    rows => { rows[1].observedAt = new Date(Date.parse(now) - 1000).toISOString() },
    rows => { rows[0].ifIndex = 8 }, rows => { rows[0].interfaceName = 'GE9' }, rows => { rows[0].vlan = 90 },
    rows => { rows.push({ ...rows[0], predicate: 'aggregation-role', value: 'standby' }) },
    rows => { rows.push({ ...rows[1], predicate: 'stp-state', value: 'blocking' }) },
    rows => { rows.push({ ...rows[0], value: 'up' }) },
    (_, r) => { r.data.evidence.cached = true }, (_, r) => { r.cached = true },
    (_, r) => { r.data.edges[1].scope = 'candidate' }, (_, r) => { r.data.edges[1].status = 'UP' },
    (_, r) => { r.data.reason = 'nat_snapshot_pending' },
  ]) {
    const path = await withLink(1, change)
    assert.ok(!path.link_checks?.some(link => link.status === 'abnormal'), String(change))
  }
})

test('离线复核只从本次唯一资产读可比网络条件，保留观察点和设备两侧，排除附带敏感字段',async()=>{
  const network={vlan:10,gateway:'192.0.2.254',accessDeviceId:8,policyDomain:'office',egressId:'out',natDomain:'none'}
  const change={list_soc_asset:args=>({code:200,total:1,rows:[{...(args.ip===asset.ip?asset:observer),network:{...network,token:'omit-me'}}]})}
  const {result}=await run({input:{observer},change})
  assert.deepEqual(result.scope.observer.network,network)
  assert.deepEqual(result.scope.asset.network,network)
  const inferred=await run({devices:[{...binding,collectionDirection:'pull',collectorIp:observer.ip,collectorAssetId:observer.assetId}],change})
  assert.deepEqual(inferred.fact('configuration-path').observer.network,network)
})
