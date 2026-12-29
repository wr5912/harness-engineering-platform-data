import assert from 'node:assert/strict'
import test from 'node:test'
import { runtime, verifyFaultDelivery } from '../../shared/diagnostic/tests/runtime-fixture.mjs'
import sample, { pathReply } from './target-connection-fixture.mjs'

const zeroAlerts = { code: 200, data: { snapshotId: 'fixture-empty', totalGroups: 0, totalAlerts: 0, groups: [], truncated: false, nextCursor: null } }

function currentStatus(asset) {
  const online = asset.ip === sample.request.source.ip
  const observedAt = '2030-01-02T02:03:00.000Z'
  const retained = { observedAt, supportsOnline: online }
  return { code: 200, data: { ...asset, online, stateEvidence: { evaluatedAt: '2030-01-02T02:03:10.000Z', signals: [
    { ...retained, source: 'PROBE_OR_COLLECTION_CONFIRMATION', validity: 'CURRENT', outcome: online ? 'reachable' : 'unreachable', validUntil: '2030-01-02T02:05:00.000Z' },
    { ...retained, validity: 'VALID' },
  ] } } }
}

test('Python 业务访问保留固定子版本、同源入站证据及不可确认的业务结论', { timeout: 45_000 }, async t => {
  const assets = [...sample.sourceAssetReply.rows, ...sample.targetAssetReply.rows]
  const fixture = await runtime(t, 'troubleshooting-business-access', {
    list_soc_asset: ({ ip }) => ip === sample.request.source.ip ? sample.sourceAssetReply : sample.targetAssetReply,
    get_soc_asset_by_asset_id: ({ assetId }) => currentStatus(assets.find(item => item.assetId === assetId)),
    list_detect_alert: () => zeroAlerts,
    get_graph_path_evidence: () => pathReply,
    get_reachability_path_by_ip: () => sample.exactPathReply,
    get_graph_path_query: () => sample.exactPathReply,
    get_reachability_route_candidates: () => ({ code: 200, data: { status: 'UNKNOWN', candidates: [] } }),
    get_reachability_policy_flow_evidence: () => ({ code: 200, data: { status: 'AVAILABLE', exact: [], destination: [] } }),
    get_soc_asset_port_evidence: () => sample.portReply,
    get_soc_asset_collection_capability: ({ assetId }) => ({ code: 200, data: { assetId, groups: [] } }),
    get_soc_asset_source_records: () => sample.sourceRecordsReply,
    get_soc_asset_source_identities_resolve: () => sample.identityReply,
    search_event_evidence: ({ body }) => {
      assert.deepEqual(body, { from: Date.parse(sample.request.from), to: Date.parse(sample.request.to), classUid: 4001,
        filters: { 'ocsf.device.ip': [sample.request.target.ip], 'ocsf.src_endpoint.ip': [sample.request.source.ip],
          'ocsf.dst_endpoint.ip': [sample.request.target.ip], 'ocsf.dst_endpoint.port': [String(sample.request.port)],
          'ocsf.connection_info.protocol_name': ['tcp'] }, size: 8 })
      return sample.searchReply
    },
    get_resp_action_defs: () => ({ code: 200, data: [{ actionKey: 'diagnose-source-tcp', enabled: true, agentExecutable: true, execKind: 'DEVICE_DISPATCH' }] }),
    get_resp_actions_target_candidates: () => ({ code: 200, data: [{ mode: 'device', ip: sample.request.source.ip, value: 'fixture-device' }] }),
  })
  const record = await fixture.open(sample.request)
  verifyFaultDelivery(fixture.store, record.run_id)
  const result = record.result
  assert.equal(result.conclusion, 'inconclusive')
  assert.equal(result.active_probes_executed, false)
  assert.equal(result.path_traffic.flowSummary.allowed, 1)
  const event = result.items.find(item => item.check === 'targetConnection')
  assert.equal(event.target_connection.association, 'BOUND_OBSERVATION')
  assert.equal(event.target_connection.observations.length, 5)
  assert.equal(event.target_connection.complete, false)
  assert.equal(result.items.find(item => item.check === 'portEvidence').status_detail, 'NO_RECORD')
  assert.ok(result.items.find(item => item.check === 'fixed-availability').atoms.some(atom => atom.predicate === 'target-online' && atom.value === false))
  assert.equal(record.child_snapshots['root/availability'].scope.requested.asset.ip, sample.request.target.ip)
  assert.equal(result.items.find(item => item.check === 'endpointVerification').endpoint_verification.source.status, 'AUTHORIZATION_REQUIRED')
  assert.equal(fixture.calls.filter(call => call.operation === 'search_event_evidence').length, 1)
  assert.notEqual(result.unified_conclusion.rootCause.statusCode, 'CONFIRMED')
  const details = fixture.store.artifact(record.run_id, 'details').body
  assert.doesNotMatch(details, /raw_data|fixture-omitted-cursor/)
})

test('Python 业务访问保留歧义资产清单，阻断成对取证并允许唯一对侧状态', { timeout: 45_000 }, async t => {
  const fixture = await runtime(t, 'troubleshooting-business-access', {
    list_soc_asset: ({ ip }) => ip === sample.request.source.ip ? { code: 200, total: 2, rows: [
      { ip, assetId: 1, assetType: 'host' }, { ip, assetId: 2, assetType: 'host' },
    ] } : sample.targetAssetReply,
    get_soc_asset_by_asset_id: () => currentStatus(sample.targetAssetReply.rows[0]),
  })
  const record = await fixture.open(sample.request)
  assert.deepEqual(record.result.endpoint_identities.source.candidates.map(item => item.assetId), [1, 2])
  assert.equal(record.result.endpoint_identities.source.status, 'ambiguous')
  assert.deepEqual(fixture.calls.map(item => item.operation), ['list_soc_asset', 'list_soc_asset', 'get_soc_asset_by_asset_id'])
  assert.match(record.result.stop_reason, /唯一核对端点/)
})
