import assert from 'node:assert/strict'
import test from 'node:test'
import { runtime } from '../../../shared/diagnostic/tests/runtime-fixture.mjs'

const ip = '192.0.2.9', assetId = 9
const source = { asset: { ip, assetId }, from: '2025-01-01T00:00:00Z', to: '2025-01-01T00:10:00Z' }

test('Python 设备离线按同一快照读告警，重复原事件保留部分结果并交付同源报告', { timeout: 45_000 }, async t => {
  const fixture = await runtime(t, 'troubleshooting-device-offline', {
    list_soc_asset: args => ({ code: 200, total: 1, rows: [{ assetId, ip: args.ip }] }),
    get_soc_asset_by_asset_id: () => ({ code: 200, data: { assetId, ip, online: false } }),
    list_detect_alert: () => ({ code: 200, data: { snapshotId: 'snapshot-fixture', totalGroups: 1, totalAlerts: 2,
      groups: [{ groupKey: 'alerts-fixture' }], truncated: false, nextCursor: null } }),
    get_detect_alert_group_members: ({ req }) => ({ code: 200, data: { snapshotId: req.snapshotId, groupKey: req.groupKey,
      members: [{ alertId: 'same-alert', description: '</script><script>fixture</script>', apiKey: 'fixture-hidden' }],
      total: 2, nextCursor: req.pageNum === 1 ? 'fixture-next' : null } }),
  })
  const record = await fixture.open(source)
  const { result } = record
  assert.equal(result.kind, 'device-offline')
  assert.equal(result.conclusion, 'inconclusive')
  assert.equal(result.scope.asset.ip, ip)
  const alert = result.items.find(item => item.check === 'alerts')
  assert.equal(alert.complete, false)
  assert.equal(alert.raw_pages.members.length, 2)
  assert.match(alert.error, /重复/)
  assert.ok(result.items.some(item => item.check === 'management-observation' && item.response_verified === false))
  assert.equal(result.active_probes_executed, false)
  assert.equal(record.snapshot.request_count, 5)
  assert.deepEqual(record.artifacts.map(item => item.id), ['report', 'details', 'chat'])
  const details = JSON.parse(fixture.store.artifact(record.run_id, 'details').body)
  assert.equal(details.report_template.sha256, '966cb9a203da8996d9f2318343287cb4598337f15f4f171f0a4ef209920af3fe')
  assert.equal(details.run_id, record.run_id)
  for (const name of ['report', 'chat']) {
    const html = fixture.store.artifact(record.run_id, name).body
    assert.match(html, /<section\b[^>]*\bid="overview-section"/)
    assert.doesNotMatch(html, /fixture-hidden|<script>fixture<\/script>/)
    const model = JSON.parse(html.match(/<script id="fault-presentation-data" type="application\/json">(.*?)<\/script>/s)[1])
    assert.equal(model.report.run_id, record.run_id)
  }
})

test('Python 设备离线遇到冲突时，受控模型只从冻结的既有路径 GET 选择', { timeout: 45_000 }, async t => {
  const observer = '192.0.2.10', observedAt = '2025-01-01T00:04:00Z', prompts = []
  const fixture = await runtime(t, 'troubleshooting-device-offline', {
    list_soc_asset: ({ ip }) => ({ code: 200, total: 1, rows: [{ ip, assetId: ip === observer ? 10 : assetId }] }),
    get_soc_asset_by_asset_id: () => ({ code: 200, data: { assetId, ip, stateEvidence: { signals: [
      { observedAt, validity: 'VALID', supportsOnline: true }, { observedAt, validity: 'VALID', supportsOnline: false },
    ] } } }),
    get_graph_path_query: args => ({ code: 200, data: { ...args, status: 'UNKNOWN' } }),
    async propose(request) {
      prompts.push(request)
      assert.deepEqual(request.choices.map(({ check, args }) => [check, args]), [['path', { srcIp: observer, dstIp: ip }]])
      return { proposal: { check: 'path', args: request.choices[0].args, reason: '区分配置路径与状态冲突' } }
    },
  })
  const checked = await fixture.open({ asset: { ip, assetId }, observer: { ip: observer, assetId: 10 } })
  assert.equal(prompts.length, 1)
  assert.equal(checked.result.unified_conclusion.rootCause.statusCode, 'CONFLICT')
  assert.ok(checked.result.items.some(item => item.check === 'configuration-path' && item.execution_status === 'completed'))
  assert.equal(checked.snapshot.diagnostic_loop.proposals[0].status, 'returned')
  assert.deepEqual(fixture.calls.map(item => item.operation), ['list_soc_asset', 'list_soc_asset', 'get_soc_asset_by_asset_id', 'get_graph_path_query'])
})
