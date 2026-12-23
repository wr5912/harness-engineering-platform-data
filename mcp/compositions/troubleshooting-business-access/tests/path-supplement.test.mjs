import assert from 'node:assert/strict'
import test from 'node:test'
import { create } from '../src/index.ts'
import { pathFacts, policyFacts } from '../src/business-evidence.ts'

const input = { source: { assetId: 1, ip: '192.0.2.10' }, target: { assetId: 4, ip: '192.0.2.20' },
  protocol: 'tcp', port: 443, sourcePort: 43501, from: '2026-12-17T13:09:00Z', to: '2026-12-17T13:11:00Z' }
const nodes = [{ id: 2, name: 'B', ip: '192.0.2.11' }, { id: 3, name: 'C', ip: '192.0.2.12' }]
const edge = (source, target, fromPort, toPort, ifIndex, peerIfIndex, status) =>
  ({ source, target, fromPort, toPort, ifIndex, peerIfIndex, vlan: 100, direction: 'forward', status })
const route = { routeOnlyPath: nodes, edges: [edge('asset:1', '2', 'eth0', 'GE1/0/1', 1, 1, 'UP'),
  edge('2', '3', 'GE1/0/12', 'GE1/0/2', 12, 2, 'UNKNOWN'), edge('3', 'asset:4', 'GE1/0/3', 'eth0', 3, 1, 'UP')] }
const controls = (asset, ifIndex) => ['interface-carrier', 'interface-admin-state'].map((predicate, i) => ({
  objectId: 'asset:' + asset, interfaceName: 'GE1/0/' + ifIndex, ifIndex, vlan: 100, observedAt: '2026-12-17T13:10:00Z',
  sourceId: 'sensor-' + asset, predicate, value: ['down', 'disabled'][i], applicability: 'applicable', validity: 'VALID',
}))
const full = { ...route, diagnosis: { sourceIp: input.source.ip, targetIp: input.target.ip, protocol: 'TCP', port: 443 },
  evidence: { items: [...controls(2, 12), ...controls(3, 2)] } }

async function replay(change = () => {}) {
  const first = structuredClone(route), second = structuredClone(full), ops = []
  second.edges[1].status = 'DOWN'
  change(first, second)
  const wf = create(async (_server, operation) => {
    ops.push(operation)
    if (operation === 'get_reachability_path_by_ip') return { code: 200, data: first }
    if (operation === 'get_graph_path_query') return { code: 200, data: second }
    if (operation === 'get_reachability_acl_hit') return { code: 200, data: { hops: [] } }
    throw Error(operation)
  })
  const config = { connections: { graph: 'ai-soc-graph' } }
  const shared = wf.prepare(structuredClone(input), config)
  shared.assets = { source: input.source, target: input.target }
  const context = { runId: 'evidence-test', nodeId: 'path', shared, signal: new AbortController().signal,
    progress() {}, call: fn => fn() }
  const result = await wf.components.path({}, config, context)
  assert.deepEqual(ops, ['get_reachability_path_by_ip', 'get_graph_path_query', ...(second.diagnosis?.natApplied ? [] : ['get_reachability_acl_hit'])])
  const report = wf.components.loopFinalReport({ terminal: 'fixture' }, config, context)
  return { result, local: report.localized_findings, link: result.link_checks[1] }
}

test('08 同一请求第二次路径补齐 B-C 两端停用，保留两侧记录来源，其他段不变', async () => {
  const { result, local, link } = await replay()
  assert.deepEqual(result.link_checks.map(row => row.status), ['normal', 'abnormal', 'normal'])
  assert.deepEqual(local.map(f => [f.ip, f.interface, f.direction]), [
    ['192.0.2.11', 'GE1/0/12', 'out'], ['192.0.2.12', 'GE1/0/2', 'in']])
  for (const end of [link.from, link.to]) {
    assert.equal(end.observations.length, 2)
    assert.ok(end.observations.every(row => row.evidence_id.startsWith(result.request_attempts[1].id + ':atom:')))
  }
  assert.ok(!result.gaps.some(gap => gap.reason.includes('部分链路未核实')))
})

test('路径补充不跨请求、资产、设备序列、接口、方向、VLAN、冲突或不完整回执', async () => {
  for (const change of [
    (_, b) => { delete b.diagnosis }, (_, b) => { b.diagnosis.port = 80 }, (_, b) => { b.diagnosis.protocol = 'udp' },
    (_, b) => { b.diagnosis.sourceIp = '192.0.2.47' }, (_, b) => { b.diagnosis.sourcePort = 43502 },
    (_, b) => { b.routeOnlyPath[0].id = 9 }, (_, b) => { b.routeOnlyPath[1].ip = b.routeOnlyPath[0].ip },
    (_, b) => { b.routeOnlyPath.reverse() }, (_, b) => { b.routeOnlyPath[0].ip = '192.0.2.97' },
    (_, b) => { delete b.routeOnlyPath[1].ip }, (_, b) => { b.edges[1].direction = 'return' },
    (_, b) => { b.edges[1].vlan = 105 }, (_, b) => { b.edges[1].peerIfIndex = 4 },
    (a, _) => { a.edges[1].fromPort = 'GE1/0/3' }, (a, _) => { a.edges.push(a.edges[1]) },
    (_, b) => { b.edges.push(b.edges[1]) }, (_, b) => { b.truncated = true },
    (_, b) => { delete b.routeOnlyPath; b.networkPath = { candidates: [{ complete: true, sections: [] }] } },
  ]) {
    const { result, local, link } = await replay(change)
    assert.equal(result.business_path.complete, true, String(change))
    assert.equal(link.status, 'unknown', String(change))
    assert.deepEqual(local, [], String(change))
    assert.equal(link.from.observations, undefined, String(change))
  }
  const nat = await replay((_, b) => { b.diagnosis.natApplied = true })
  assert.equal(nat.result.business_path.complete, false)
  assert.deepEqual(nat.local, [])
})

test('不把两次读取各自只见一端的载波拼成同一时刻的双端断开', async () => {
  const { link, local } = await replay((a, b) => {
    a.evidence = { items: [controls(2, 12)[0]] }
    b.edges[1].status = 'UNKNOWN'
    b.evidence.items = [controls(3, 2)[0]]
  })
  assert.equal(link.status, 'unknown')
  assert.equal(link.from.observations[0].value, 'down')
  assert.equal(link.to.observations, undefined)
  assert.deepEqual(local, [])
})

test('两份有效记录对同一段给出不同状态，标出冲突，不用其中之一断言端口停用', async () => {
  const { link, result, local } = await replay(a => { a.edges[0].status = 'UNKNOWN'; a.edges[1].status = 'UP' })
  assert.equal(link.status, 'unknown')
  assert.equal(link.observation_conflict, true)
  assert.equal(result.business_path.status, 'unknown')
  assert.deepEqual(local, [])
})

const entry = { deviceId: 2, verdict: 'DENY', acl: '3001', ruleId: '22', interface: 'GE1/0/1',
  direction: 'in', vlan: 100, applied: true, usage: 'packet-filter' }
const exit = { ...entry, acl: '3002', interface: 'GE1/0/12', direction: 'out', verdict: 'PERMIT' }
const c = { ...entry, deviceId: 3, acl: '3009', ruleId: '98', interface: 'GE1/0/2' }
const path = pathFacts(route, input)
const policy = hops => policyFacts({ hops }, path.devices, input, path.link_checks)
test('16 B 的入口、出口规则分别有明确适用位置，同号规则互不覆盖，C 的策略仍可核对', () => {
  const p = policy([entry, exit, c])
  assert.deepEqual(p.policy_checks.map(x => [x.deviceId, x.direction, x.acl, x.ruleId, x.status]), [
    ['2','in','3001','22','abnormal'], ['2','out','3002','22','normal'], ['3','in','3009','98','abnormal']])
  assert.notEqual(p.policy_checks[0].object, p.policy_checks[1].object)
})
test('16 同设备同位置多条策略不猜顺序，B 冲突不能抹去 C，部分放行也不算全程放行', () => {
  for (const repeated of [entry, { ...entry, ruleId: '42', verdict: 'PERMIT' }, { ...exit, usage: 'classification' }]) {
    const p = policy([c, entry, repeated])
    assert.deepEqual(p.policy_checks.map(x => [x.deviceId, x.status, x.ruleId]), [['2', 'unknown', null],['3','abnormal','98']])
    assert.equal(p.atoms[0].value, 'DENY')
    assert.deepEqual(policy([{ ...c, verdict: 'PERMIT' }, entry, repeated]).atoms, [])
  }
  assert.deepEqual(policy([entry, c, { ...exit, deviceId: 99 }]).atoms, [])
})

test('同一轮路径查询成功以后，策略查询失败不能抹去可核实的路径及两端身份',async()=>{
  const wf=create(async (_server,op)=>{
    if(op==='get_reachability_path_by_ip')return {code:200,data:route}
    if(op==='get_graph_path_query')return {code:200,data:full}
    throw Error('策略查询超时')
  })
  const config={connections:{graph:'ai-soc-graph'}}
  const shared=wf.prepare(input,config)
  shared.assets={source:input.source,target:input.target}
  const ctx={runId:'r',nodeId:'path',shared,signal:new AbortController().signal,progress(){},call:fn=>fn()}
  const r=await wf.components.path({},config,ctx)
  assert.equal(r.status,'partial')
  assert.equal(r.request_attempts.at(-1).status,'failed')
  assert.deepEqual(r.path_scope,{source:input.source,target:input.target,receipt_ids:r.request_attempts.slice(0,2).map(x=>x.id)})
})

test('B7 拓扑边自身标为候选、备用或观察冲突时不得当作正式接口状态',()=>{
  for (const marker of [{candidate:true},{scope:'candidate'},{observation_conflict:true},{role:'standby'},{non_forwarding:true},{active:false}]){
    const copy=structuredClone(route)
    Object.assign(copy.edges[0],marker)
    const link=pathFacts(copy,input).link_checks[0]
    assert.equal(link.status,'unknown')
    assert.ok(link.binding_conflict||link.observation_conflict)
  }
})

test('08/20 后续 ACL 查询超时不丢失精确路径已核的两个停用接口，保留独立失败结果', async () => {
  const wf = create(async (_server, op) => {
    if (op === 'get_reachability_path_by_ip') return { code: 200, data: route }
    if (op === 'get_graph_path_query') return { code: 200, data: full }
    throw Error('策略查询超时')
  })
  const config = { connections: { graph: 'ai-soc-graph' } }
  const shared = wf.prepare(input, config)
  shared.assets = { source: input.source, target: input.target }
  const ctx = { runId: 'r', nodeId: 'path', shared, signal: new AbortController().signal, progress() {}, call: fn => fn() }
  const fact = await wf.components.path({}, config, ctx)
  const report = () => wf.components.loopFinalReport({ terminal: 'fixture' }, config, ctx)
  assert.equal(fact.status, 'partial')
  assert.equal(fact.execution_status, 'failed')
  assert.deepEqual(report().localized_findings.map(row => [row.deviceId, row.interface]), [['2', 'GE1/0/12'], ['3', 'GE1/0/2']])
  const ref = fact.raw_receipt_refs[1]
  ref.run_id = 'other-run'
  assert.deepEqual(report().localized_findings, [], '其他运行的回执不能补齐当前接口')
  ref.run_id = 'r'
  fact.path_scope.receipt_ids = [fact.request_attempts[0].id]
  assert.deepEqual(report().localized_findings, [], '路径原子必须来自当前运行中成功且已保存的那次读取')
})

test('当前业务只接纳本轮观察或近期窗口内的接口和停服证据，外层缓存不能放行旧数据', async () => {
  const endpoint = { ip: input.target.ip, protocol: input.protocol, port: input.port }
  const recent = new Date(Date.now() - 2_000).toISOString()
  const current = { source: input.source, target: input.target, port: input.port, protocol: input.protocol }
  for (const [observedAt, cached, expected] of [[recent, false, 3], ['2020-01-01T00:00:00Z', false, 0],
    [new Date(Date.now() + 86_400_000).toISOString(), false, 0], [recent, true, 0]]) {
    const first = structuredClone(full)
    first.evidence.items.forEach(row => { row.observedAt = observedAt })
    const service = [['listener-state', 'not-listening'], ['service-state', 'stopped']].map(([predicate, value]) =>
      ({ ...endpoint, predicate, value, observedAt, sourceId: 'read-4', applicability: 'applicable', validity: 'VALID' }))
    const wf = create(async (_server, op) => {
      if (op === 'get_reachability_path_by_ip') return { code: 200, cached, data: first }
      if (op === 'get_graph_path_query') return { code: 200, data: {} }
      if (op === 'get_reachability_acl_hit') return { code: 200, data: { hops: [] } }
      if (op === 'get_soc_asset_port_evidence') return { code: 200, cached, data: { ...endpoint, status: 'AVAILABLE', evidence: { items: service } } }
      throw Error(op)
    })
    const config = { connections: { graph: 'ai-soc-graph', master: 'ai-soc-master' }, options: { lookupRecent: true } }
    const shared = wf.prepare(current, config)
    shared.assets = { source: input.source, target: input.target }
    const ctx = { runId: 'r', nodeId: 'path', shared, signal: new AbortController().signal, progress() {}, call: fn => fn() }
    await wf.components.path({}, config, ctx)
    await wf.components.readonlyEvidence({ check: 'portEvidence' }, config, { ...ctx, nodeId: 'port' })
    const result = wf.components.loopFinalReport({ terminal: 'fixture' }, config, ctx)
    assert.equal(result.localized_findings.length, expected, observedAt + ' cached=' + cached)
    assert.equal(result.scope.time.query_window, null)
  }
})

test('13/15/19 候选路由和采集能力响应不能通过附加原子确认业务故障', async () => {
  const items = (objectId, criteria) => criteria.map(([predicate, value]) => ({
    objectId, predicate, value, sourceId: 'candidate-only', applicability: 'applicable', validity: 'VALID',
    observedAt: '2026-12-17T13:10:00Z',
  }))
  const wf = create(async (_server, op) => ({ code: 200, data: { evidence: { items: op === 'get_reachability_route_candidates'
    ? items('pair:192.0.2.10->192.0.2.20', [['policy-match', 'deny'], ['policy-enforcement', 'drop'], ['interface-carrier', 'down'], ['adjacent-link-state', 'down']])
    : items('asset:4', [['target-power-state', 'off'], ['target-management-state', 'unreachable']]) } } }))
  const config = { connections: { graph: 'ai-soc-graph', master: 'ai-soc-master' } }
  const shared = wf.prepare(input, config)
  shared.assets = { source: input.source, target: input.target }
  const ctx = { runId: 'r', nodeId: 'read', shared, signal: new AbortController().signal, progress() {}, call: fn => fn() }
  for (const check of ['routeEvidence', 'collectionCapability']) await wf.components.readonlyEvidence({ check }, config, { ...ctx, nodeId: check })
  const report = wf.components.loopFinalReport({ terminal: 'fixture' }, config, ctx)
  assert.deepEqual(report.causes.filter(row => row.status === 'confirmed').map(row => row.id), [])
  assert.equal(report.conclusion, 'inconclusive')
  assert.equal(report.raw_receipts.length, 2)
})
