import test from 'node:test'
import assert from 'node:assert/strict'
import { candidateNetworkPath, pathFacts, policyFacts } from '../src/business-evidence.ts'

const input = { source: { ip: '192.0.2.10', assetId: 1 }, target: { ip: '192.0.2.20', assetId: 4 }, protocol: 'tcp', port: 443 }
const diagnosis = { sourceIp: input.source.ip, targetIp: input.target.ip, port: 443, protocol: 'TCP' }
const routeOnlyPath = [{ id: 2, name: 'B', ip: '192.0.2.11' }, { id: 3, name: 'C', ip: '192.0.2.12' }]
const edges = [
  { source: 'asset:1', target: '2', fromPort: 'eth0', toPort: 'GE1/0/1', vlan: 100, status: 'UP' },
  { source: '2', target: '3', fromPort: 'GE1/0/12', toPort: 'GE1/0/2', interface: 'GE1/0/12',
    ip: '192.0.2.11', ifIndex: 12, peerIfIndex: 2, vlan: 100, status: 'DOWN' },
  { source: '3', target: 'asset:4', fromPort: 'GE1/0/3', toPort: 'eth0', status: 'UP' },
]
const route = pathFacts({ routeOnlyPath, edges }, input)
const acl = { deviceId: 2, verdict: 'DENY', acl: '3001', ruleId: '22', interface: 'GE1/0/1', direction: 'in', vlan: 100, applied: true, usage: 'packet-filter' }
const project = (hop, links = route.link_checks, scope = 'ordered') => policyFacts({ ...diagnosis, hops: [hop] }, route.devices, input, links, scope)

test('保留两端接口、编号、设备身份与 VLAN，边状态不能变成端口停用或断电', () => {
  const link = route.link_checks[1]
  assert.deepEqual(link.from, { id: '2', ip: '192.0.2.11', name: 'B', interface: 'GE1/0/12', ifIndex: 12 })
  assert.deepEqual(link.to, { id: '3', ip: '192.0.2.12', name: 'C', interface: 'GE1/0/2', ifIndex: 2 })
  assert.equal(link.ip, link.from.ip)
  assert.equal(link.ifIndex, 12)
  assert.equal(link.direction, 'forward')
  assert.equal(link.vlan, 100)
  assert.equal(link.status, 'abnormal')
  assert.deepEqual(route.atoms, [])
  assert.deepEqual(JSON.parse(JSON.stringify(route)), route)
})
test('并行链路、相反方向或设备标识冲突时不能认领接口', () => {
  for (const variants of [[...edges, edges[1]], [{ ...edges[1], source: '3', target: '2' }], [{ ...edges[1], ip: '192.0.2.77' }]]) {
    const link = pathFacts({ routeOnlyPath, edges: variants }, input).link_checks[1]
    assert.equal(link.status, 'unknown')
    assert.equal(link.from?.ifIndex, undefined)
    assert.equal(link.to?.ifIndex, undefined)
    assert.equal(link.ip, undefined)
  }
})
test('交换机与防火墙都进入候选配置核查，端点、无关资产和未绑定的设备不进入', () => {
  const steps = edges.map(({ source, target, fromPort, toPort, vlan }) => ({
    from: source.startsWith('asset:') ? source : 'asset:' + source, to: target.startsWith('asset:') ? target : 'asset:' + target,
    fromPort, toPort, vlan, evidence: 'MAC_LEARNING',
  }))
  const graph = { diagnosis, networkPath: { deviceLabels: { 'asset:2': 'B', 'asset:3': 'C' },
    candidates: [{ complete: true, firewallVids: ['asset:3', 'asset:4', 'asset:55'], sections: [{ steps }] }] } }
  const candidate = candidateNetworkPath(graph, input)
  assert.deepEqual(candidate.devices.map(d => d.id), ['2', '3'])
  assert.equal(candidate.candidates[0].sections[0].steps[0].to.interface, 'GE1/0/1')
  assert.equal(candidate.candidates[0].sections[0].steps[0].vlan, 100)
  const checks = project(acl, [], 'candidate')
  assert.equal(checks.policy_checks[0].scope, 'candidate')
  assert.equal(checks.policy_checks[0].status, 'unknown')
  assert.deepEqual(checks.atoms, [])
})
test('ACL 应用位置、方向、用途与 VLAN 必须逐项一致，匹配配置也不证明命中', () => {
  const good = project(acl).policy_checks[0]
  for (const field of ['interface', 'direction', 'acl', 'vlan', 'usage', 'applied', 'ruleId']) assert.equal(good[field], acl[field])
  assert.equal(good.applicability, 'matched')
  assert.equal(good.scope, 'ordered')
  assert.equal(good.status, 'abnormal')
  assert.notEqual(good.verdict, 'DENY_OBSERVED')
  for (const controls of [{ applied: false }, { usage: 'qos' }, { direction: 'out' }, { vlan: 200 }, { interface: 'GE1/0/2' }]) {
    const wrong = project({ ...acl, ...controls })
    assert.equal(wrong.policy_checks[0].applicability, 'excluded', JSON.stringify(controls))
    assert.equal(wrong.policy_checks[0].status, 'unknown')
    assert.deepEqual(wrong.atoms, [])
  }
  for (const key of ['interface', 'direction', 'applied', 'usage', 'acl']) {
    const missing = { ...acl }
    delete missing[key]
    const gap = project(missing)
    assert.equal(gap.policy_checks[0].applicability, 'unknown', key)
    assert.deepEqual(gap.atoms, [])
  }
  assert.deepEqual(project(acl, []).atoms, [])
})

import { create } from '../src/index.ts'
import { latestState } from '../src/business-evidence.ts'
import { pathReply, eventReply, request } from './phase-a-fixture.mjs'

// 使用组合已有 evidence.items 合同。下面的可选设备细节只验证消费条件，不表示现场一定会采到。
const at = '2025-01-01T00:04:59.000Z'
const atom = (predicate, value, extra = {}) => ({ sourceId: 'read-only:fixture', validity: 'VALID', applicability: 'applicable',
  observedAt: at, predicate, value, ...extra })
const sw = { objectId: 'asset:2', interfaceName: 'GE1/0/12', ifIndex: 12, vlan: 100 }
async function replay(mutate = () => {}) {
  const original = { ...request, source: { ...request.source, assetId: 1 }, target: { ...request.target, assetId: 4 }, sourcePort: 43000,
    faultStartedAt: '2025-01-01T00:04:00.000Z', includeEventDetail: true }
  const path = structuredClone(pathReply), detail = structuredClone(eventReply)
  const denied = { ...path.data.trafficEvidence.unassigned[0], action: 'block' }
  path.data.trafficEvidence.unassigned = [denied]
  path.data.candidatePolicies = []
  path.data.sameSessionConfirmed = true
  path.data.trafficEvidence.complete = true
  detail.data.source.ocsf.unmapped.opnsense.action = 'block'
  const route = { routeOnlyPath: [{ ...routeOnlyPath[0], ip: denied.observerIp }, routeOnlyPath[1]],
    edges: edges.map(edge => edge.ip ? { ...edge, ip: denied.observerIp, status: 'UP' } : edge),
    evidence: { items: [] } }
  const hops = [{ ...acl, ruleId: denied.ruleId, direction: 'out', interface: 'GE1/0/12' }]
  detail.data.source.source_asset_id = 2
  detail.data.source.ocsf.device.interface_name = 'GE1/0/12'
  const identity = { ip: original.target.ip, protocol: original.protocol, port: original.port }
  const port = { ...identity, status: 'AVAILABLE', evidence: { items: [
    atom('listener-state','not-listening',identity), atom('service-state','stopped',identity),
    atom('service-exit-reason','out-of-memory',{ ...identity, eventId: 'stop-event' })] } }
  const ruleEvidence = [atom('policy-logging', true, { ...sw, ruleId: denied.ruleId, direction: 'out', acl: '3001' })]
  mutate({ original, denied, detail, path, route, port, hops, ruleEvidence })
  const wf = create(async (_server, operation) => {
    if (operation === 'get_reachability_path_by_ip') return { code: 200, data: route }
    if (operation === 'get_graph_path_query') return { code: 200, data: {} }
    if (operation === 'get_reachability_acl_hit') return { code: 200, data: { hops, evidence: {items: ruleEvidence} } }
    if (operation === 'get_graph_path_evidence') return path
    if (operation === 'get_event_by_id') return detail
    if (operation === 'get_soc_asset_port_evidence') return { code: 200, data: port }
    throw new Error('unexpected ' + operation)
  })
  const config = { connections: { graph: 'ai-soc-graph', event: 'ai-soc-event', master: 'ai-soc-master' } }
  const shared = wf.prepare(original, config)
  shared.assets = { source: original.source, target: original.target }
  const context = { runId: 'read-only', nodeId: 'path', shared, signal: new AbortController().signal, progress() {}, call: fn => fn() }
  await wf.components.path({}, config, context)
  await wf.components.readonlyEvidence({ check: 'pathEvidence' }, config, context)
  await wf.components.readonlyEvidence({ check: 'portEvidence' }, config, context)
  return wf.components.loopFinalReport({ terminal: 'fixture' }, config, context)
}

test('B1/B2/B3 只认本接口、对应 VLAN 和原始时段的状态，备用端口不判业务故障', async () => {
  const standby = (route, change = {}) => {
    route.evidence.items = [atom('interface-admin-state','disabled',sw),atom('interface-carrier','down',sw),
      atom('stp-state','blocking',sw),atom('aggregation-role','standby',sw),atom('vlan-forwarding','blocked',sw)]
    route.evidence.items.forEach(item => Object.assign(item, change))
  }
  const report = await replay(({route}) => standby(route))
  const link = report.items.find(row => row.check === 'configuration-path').link_checks[1]
  assert.deepEqual(link.from.observations.map(item => item.value), ['disabled','down','blocking','standby','blocked'])
  assert.equal(link.status,'unknown')
  assert.equal(link.observation_conflict, true)
  assert.equal(link.to.observations, undefined)
  for (const change of [{ ifIndex: 13 }, { interfaceName: 'GE1/0/2' }, { objectId: 'asset:3' },
    { observedAt: request.to }, { validity: 'EXPIRED' }, { vlan: 200 }]) {
    const other = await replay(({ route }) => standby(route,change))
    assert.equal(other.items.find(row => row.check === 'configuration-path').link_checks[1].from.observations, undefined)
  }
})
test('B5/B8 原请求在 B 被拒与目标独立停服分别可追溯，不能声称该请求已到目标', async () => {
  const report = await replay()
  const [hit, stopped] = report.localized_findings
  assert.equal(hit.kind, 'policy-deny')
  assert.equal(hit.ruleId, 'test-rule')
  assert.equal(hit.ip, '203.0.113.31')
  assert.equal(hit.acl, '3001')
  assert.equal(hit.interface, 'GE1/0/12')
  assert.equal(hit.direction, 'out')
  assert.equal(stopped.kind, 'service-stopped')
  assert.equal(stopped.scope, 'target')
  assert.equal(stopped.exit_reason, 'out-of-memory')
  for (const issue of [hit, stopped]) assert.ok(issue.evidence_ids.every(id => report.items.some(item => item.id === id)))
  assert.equal(report.conclusion, 'inconclusive')
})
test('B6 源端口、事件原文、设备或时段不符时不得将拒绝事件归给原请求', async () => {
  for (const change of [f => { delete f.original.sourcePort }, f => { f.original.sourcePort = 43010 },
    f => { f.path.data.sameSessionConfirmed = false }, f => { f.detail.data.source.ocsf.device.ip = '192.0.2.88' },
    f => { f.original.faultStartedAt = '2025-01-01T00:04:59.999Z' }, f => { f.detail.data.found = false }]) {
    const report = await replay(change)
    assert.deepEqual(report.localized_findings.map(item => item.kind),
      report.input.faultStartedAt.endsWith('59.999Z') ? [] : ['service-stopped'])
  }
  const mismatch = await replay(({hops}) => { hops[0].direction = 'in' })
  assert.equal(mismatch.localized_findings[0].acl, undefined)
})
test('错后端、矛盾或不同时间的服务证据不得合并，单独端口拒绝不能推出服务停用', async () => {
  for (const change of [f => { f.port.evidence.items[1].sourceId = 'other' },
    f => { f.port.evidence.items[1].observedAt = request.from }, f => { f.port.status = 'CLOSED' },
    f => { f.port.evidence.items.push({ ...f.port.evidence.items[1], value: 'running' }) }]) {
    const report = await replay(change)
    assert.deepEqual(report.localized_findings.map(item => item.kind), ['policy-deny'])
  }
  const noExit = await replay(f => { delete f.port.evidence.items[2].eventId })
  assert.equal(noExit.localized_findings[1].exit_reason, undefined)
})
test('状态显示离线但 SOC 自己的当前探测可达，不允许按离线继续定因', () => {
  const actual = latestState('target', { ...input.target, online: 'offline', stateEvidence: { online:'offline', evaluatedAt: at,
    signals: [{ source:'PROBE_OR_COLLECTION_CONFIRMATION', validity:'CURRENT', outcome:'reachable',
      supportsOnline: true, observedAt: at, validUntil: request.to }] } }, input.target)
  assert.equal(actual.conflicts.length, 1)
  assert.deepEqual(actual.atoms, [])
})

test('日志关闭必须对应这台设备、接口、方向和具体规则，不能以无日志或规则启用状态反推', async () => {
  const policy = report => report.items.find(row => row.check === 'configuration-path').policy_checks[0]
  assert.equal(policy(await replay(({ ruleEvidence }) => { ruleEvidence[0].value = false })).log_check.enabled, false)
  for (const delta of [{ ruleId: 'other' }, { objectId: 'asset:3' }, { direction: 'in' }, { vlan: 200 }]) {
    assert.equal(policy(await replay(({ ruleEvidence }) => Object.assign(ruleEvidence[0],delta))).log_check, undefined)
  }
  const unknown = await replay(({ ruleEvidence, detail }) => { ruleEvidence.length = 0; delete detail.data.source.source_asset_id })
  assert.equal(policy(unknown).log_check, undefined)
  assert.equal(unknown.localized_findings[0].acl, undefined)
})

test('B1/B2 同一接口可确认停用或当前业务 VLAN 无法转发，备用端口与 STP 保护状态不判故障', async () => {
  const observed = async (admin,role,stp) => {
    const report = await replay(({route}) => {
      route.edges[1].status = admin === 'disabled' ? 'DOWN' : 'UP'
      route.evidence.items = [atom('interface-admin-state',admin,sw),atom('interface-carrier',admin === 'disabled' ? 'down' : 'up',sw),
        atom('aggregation-role',role,sw),atom('stp-state',stp,sw),atom('vlan-forwarding','blocked',sw)]
    })
    return report.localized_findings.filter(item => item.scope === 'interface')
  }
  const [port] = await observed('disabled','active','forwarding')
  assert.equal(port.kind,'port-disabled')
  assert.equal(port.interface,'GE1/0/12')
  assert.equal(port.direction,'out')
  const [blocked] = await observed('enabled','active','forwarding')
  assert.equal(blocked.kind,'vlan-blocked')
  assert.equal(blocked.vlan,100)
  assert.deepEqual(await observed('disabled','standby','forwarding'), [])
  assert.deepEqual(await observed('enabled','active','blocking'), [])
})

test('NAT 证据缺失或同设备管理地址冲突时不绑定接口，也不能确认访问经过该段', () => {
  for (const change of [{reason:'nat_snapshot_pending'}, {nodes:[{id:2,name:'B',ip:'192.0.2.88'}]}]) {
    const facts = pathFacts({routeOnlyPath,edges,...change},input)
    assert.equal(facts.business_path.complete,false)
    assert.deepEqual(facts.link_checks,[])
  }
})

const switches = [
  [{objectId:'asset:1',interfaceName:'eth0'}, {objectId:'asset:2',interfaceName:'GE1/0/1'}],
  [{objectId:'asset:2',interfaceName:'GE1/0/12',ifIndex:12}, {objectId:'asset:3',interfaceName:'GE1/0/2',ifIndex:2}],
  [{objectId:'asset:3',interfaceName:'GE1/0/3'}, {objectId:'asset:4',interfaceName:'eth0'}],
]
function interfaceReplay(segment, mutate = () => {}) {
  const route = { routeOnlyPath, edges:edges.map(edge=>({...edge,status:'UP',vlan:100})), evidence:{items:
    switches[segment].map(side => atom('interface-carrier','down',{...side,sourceId:side.objectId,vlan:100}))} }
  delete route.edges[segment].status
  mutate(route.edges[segment],route.evidence.items)
  const receipt = { id:'fixture-path',serverId:'ai-soc-graph' }
  return pathFacts(route,input,receipt).link_checks
}

test('07/08/09 在没有汇总状态时，以同次两侧的接口断开记录定位相邻段，不推断断开原因', () => {
  for (const segment of [0,1,2]) {
    const links = interfaceReplay(segment)
    const hit = links[segment]
    assert.equal(hit.from.observations[0].source_id,switches[segment][0].objectId)
    assert.equal(hit.to.observations[0].source_id,switches[segment][1].objectId)
    assert.deepEqual(links.filter(link=>link.status==='abnormal'),[hit])
    assert.deepEqual(hit.evidence_ids,['fixture-path:atom:0','fixture-path:atom:1'])
    assert.equal(hit.observed_at,at)
    assert.equal(hit.reported_status,'unknown')
    assert.doesNotMatch(hit.message,/根因|唯一|损坏|已关机|已停用/)
  }
})
test('双侧回执缺一侧、错绑、相反状态或观测期互不重叠，均不把链路判为断开', () => {
  for (const segment of [0,1,2]) {
    for (const mutate of [(_edge,items)=>items.pop(),(_edge,items)=>{items[0].objectId='asset:77'},
      (_edge,items)=>{items[0].observedAt='2025-01-01T00:00:01.000Z'},(_edge,items)=>{items[1].value='up'},
      (_edge,items)=>{items[1].validity='EXPIRED'},(_edge,items)=>{items[1].vlan=200},
      (_edge,items)=>{items[0].interfaceName='wrong'},(edge)=>{edge.status='UP'}]) {
      assert.equal(interfaceReplay(segment,mutate)[segment].status,'unknown')
    }
  }
})
test('10/B3 即使汇总为 DOWN，备用及生成树保护口也不作为业务中断的支持证据', () => {
  for (const [predicate,value] of [['aggregation-role','standby'],['stp-state','blocking']]) {
    const hit=interfaceReplay(1,(edge,items)=>{
      edge.status='DOWN'
      items.push(atom(predicate,value,{...switches[1][0],vlan:100}))
    })[1]
    assert.equal(hit.status,'unknown')
    assert.equal(hit.reported_status,'abnormal')
    assert.equal(hit.non_forwarding,true)
    assert.match(hit.message,/备用|生成树/)
  }
})
