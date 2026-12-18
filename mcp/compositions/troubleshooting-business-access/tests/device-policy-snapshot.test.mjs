import assert from 'node:assert/strict'
import test from 'node:test'
import { create } from '../src/index.ts'

const input = { source: { ip: '192.0.2.2', assetId: 2 }, target: { ip: '192.0.2.7', assetId: 7 }, protocol: 'tcp', port: 444 }
const connections = { master: 'ai-soc-master', graph: 'ai-soc-graph', ingest: 'ai-soc-ingest', event: 'ai-soc-event' }
const firewall = { assetId: 45, assetType: 'firewall', vendor: 'h3c', ip: '192.0.2.45', hostname: '测试防火墙' }
const row = { record: {
  id: 100, sourceAssetId: 45, sourceDeviceId: 'dev-test',
  snapshotStatus: { status: 'CURRENT', freshness: 'FRESH', snapshotUsable: true },
  fields: { device_id: 'dev-test', native_config_type: 'security-policy', rule_set_id: 'secpath-security-policy-ipv4', rule_id: '14', rule_name: 'test-rule', action: 'deny', enabled: '1',
    collected_at: '2026-12-09T00:00:00Z',
    match: { source_negated: false, destination_negated: false,
      source_addresses: [{ kind: 'ip', value: input.source.ip }], destination_addresses: [{ kind: 'ip', value: input.target.ip }],
      services: [{ kind: 'inline', protocol: 'tcp', source_ports: [{ kind: 'any' }], destination_ports: [{ kind: 'port', value: 444 }] }] } },
} }
async function path(record = row, withEvent = false, pagination = { complete: true, cursor: null }) {
  const calls = []
  const workflow = create(async (server, name, args) => {
    calls.push(name)
    if (name === 'get_reachability_path_by_ip') return { code: 200, data: {} }
    if (name === 'get_graph_path_query') return { code: 200, data: {
      diagnosis: { ...args, sourceIp: args.srcIp, targetIp: args.dstIp, verdict: 'UNKNOWN' },
      networkPath: { deviceLabels: { 'asset:45': firewall.hostname }, candidates: [{ firewallVids: ['asset:45'], sections: [{ steps: [
        { from: 'asset:2', to: 'asset:45', evidence: 'MAC_LEARNING' },
      ] }] }] },
    } }
    if (name === 'get_reachability_acl_hit') return { code: 200, data: { hops: [{ deviceId: '45', verdict: 'NOT_COLLECTED' }] } }
    if (name === 'get_soc_asset_by_asset_id') {
      assert.equal(args.assetId, 45)
      return { code: 200, data: firewall }
    }
    if (name === 'get_admin_entity_data_path_policies') {
      assert.equal(server, 'ai-soc-ingest')
      assert.deepEqual(args, { schemaName: 'acl_policy', sourceAssetId: 45, srcIp: input.source.ip, dstIp: input.target.ip, pageNum: 1, pageSize: 50 })
      return { code: 200, data: { rows: [record], referencesIncomplete: false } }
    }
    if (name === 'search_event_evidence') {
      const time = args.body.to - 1000
      assert.deepEqual(args.body.filters['ocsf.device.ip'], [firewall.ip])
      const observations = withEvent ? [{ id: 'event-observed', index: 'soc-fixture', source: { source_asset_id: firewall.assetId, time,
        ocsf: { class_uid: 4001, time, device: { ip: firewall.ip }, src_endpoint: { ip: input.source.ip, port: 41234 },
          dst_endpoint: { ip: input.target.ip, port: 444 }, connection_info: { protocol_name: 'tcp' },
          firewall_rule: { uid: '14' }, disposition: 'Blocked' } },
      }] : []
      return { code: 200, data: { observations, ...pagination } }
    }
    assert.fail(name)
  })
  const config = { connections, options: { lookupRecent: true } }
  const shared = workflow.prepare(input, config)
  const context = { runId: 'run-secpath-fixture', nodeId: 'path', shared, signal: new AbortController().signal, call: fn => fn(), progress() {} }
  const fact = await workflow.components.path({}, config, context)
  return { fact, calls }
}

test('候选 H3C 设备的精确规则从设备快照读取，配置拒绝不算本次实际命中', async () => {
  const { fact, calls } = await path()
  assert.ok(calls.includes('get_admin_entity_data_path_policies'))
  assert.ok(fact.candidate_policy_checks.some(item => item.ruleId === '14'
    && /test-rule.*没找到这条规则拦截原请求的记录/u.test(item.message)))
  assert.ok(fact.atoms.every(atom => atom.predicate !== 'verified-path-event'))
  assert.ok(fact.raw_receipt_refs.length >= 4)
  const rule = fact.candidate_policy_checks.find(check => check.ruleId === '14')
  assert.equal(rule.firewallIp, firewall.ip)
  assert.equal(rule.log_check.state, 'no_match')
  assert.equal(rule.log_check.origin, 'original')
  assert.equal(rule.log_check.independent_state, 'unavailable')
  assert.ok(rule.log_check.from < rule.log_check.to)
  for (const pagination of [{ complete: false, cursor: null }, { complete: true }]) {
    const partial = (await path(row, false, pagination)).fact
    assert.equal(partial.candidate_policy_checks.find(check => check.ruleId === '14').log_check.state, 'partial')
  }
})

test('排除错设备快照、已停用规则和其他服务端口', async () => {
  for (const change of [
    record => { record.sourceAssetId = 54 },
    record => { record.fields.enabled = '0' },
    record => { record.fields.match.services[0].destination_ports[0].value = 445 },
  ]) {
    const copy = structuredClone(row)
    change(copy.record)
    const { fact } = await path(copy)
    assert.ok(fact.candidate_policy_checks.every(item => item.ruleId !== '14'))
  }
})

test('同设备同连接的拒绝事件可关联到规则，仍保留原客户端会话边界', async () => {
  const { fact, calls } = await path(row, true)
  assert.ok(calls.includes('search_event_evidence'))
  const rule = fact.candidate_policy_checks.find(check => check.ruleId === '14')
  assert.equal(rule.verdict, 'DENY_OBSERVED')
  assert.equal(rule.event.id, 'event-observed')
  assert.match(rule.message, /仍需核对是否对应原请求/u)
  assert.ok(fact.atoms.every(atom => atom.predicate !== 'verified-path-event'))
})

test('同一条日志的规则、动作、源端口或时间相互矛盾时不可报告已观察到拒绝', async () => {
  const { secPathObservation } = await import('../src/device-policy-snapshot.ts')
  const connection = { srcIp: input.source.ip, dstIp: input.target.ip, sourcePort: 43000, port: 444, protocol: 'tcp' }
  const valid = { id:'event-1', index:'fixture', source:{ source_asset_id:45, time:100, ocsf:{
    class_uid:4001, time:100, device:{ ip:firewall.ip }, src_endpoint:{ip:connection.srcIp, port:43000},
    dst_endpoint:{ip:connection.dstIp, port:444}, connection_info:{protocol_name:'tcp'},
    firewall_rule:{uid:'14',name:'test-rule'}, disposition:'Blocked',
  } } }
  const read = (observations) => secPathObservation({observations},firewall,connection,{body:{from:99,to:101}},{ruleId:'14',ruleName:'test-rule'})
  assert.equal(read([valid]).id,'event-1')
  for (const delta of [{ firewall_rule:{uid:'99',name:'test-rule'} }, { action:'pass' },
    { src_endpoint:{ip:connection.srcIp,port:44000} }, { firewall_rule:{uid:'14',name:'other'} }]) {
    const conflict = structuredClone(valid)
    Object.assign(conflict.source.ocsf,delta)
    assert.equal(read([conflict]), undefined)
    assert.equal(read([valid,conflict]), undefined)
  }
  const boundary = structuredClone(valid)
  boundary.source.time = boundary.source.ocsf.time = 101
  assert.equal(read([boundary]), undefined)
})
