import test from 'node:test'
import assert from 'node:assert/strict'
import { mergePathEventDetail, projectPathTraffic } from '../src/path-traffic.ts'

// 按 GET /graph/path/evidence、GET /event/{id}?index 的实际回执结构构造离线样本，替换内部地址和标识。
const input = { sourceIp: '192.0.2.10', targetIp: '198.51.100.10', port: 8080, protocol: 'tcp',
  windowStartMs: 1735689600000, windowEndMs: 1735689900000 }
const ref = { index: 'ocsf-opnsense-2025.01.01', id: 'event-1' }
const event = { ...ref, observerIp: '203.0.113.11', direction: 'FORWARD', srcIp: input.sourceIp, srcPort: 41234,
  dstIp: input.targetIp, dstPort: input.port, protocol: 'TCP', action: 'pass', ruleId: 'rule-1', eventTimeMs: 1735689899998 }
const evidence = (unassigned = [event], traffic = {}, path = {}) => ({ code: 0, data: {
  sourceIp: input.sourceIp, targetIp: input.targetIp, port: input.port, protocol: 'TCP', status: 'AVAILABLE',
  probeWindowRequested: true, logQueryAttempts: 1, sameSessionConfirmed: false,
  trafficEvidence: { status: 'AVAILABLE', windowStartMs: input.windowStartMs, windowEndMs: input.windowEndMs,
    scope: 'OPNSENSE_DECISIONS', truncated: false, hops: [], unassigned, gaps: [], ...traffic },
  candidatePolicies: [{ observations: unassigned.map(record => ({ ...record })) }], ...path,
} })
const detail = () => ({ code: 0, data: {
  ...ref, found: true, source: { time: event.eventTimeMs, ocsf: { time: event.eventTimeMs,
    device: { uid: 'dev-1', ip: event.observerIp, interface_name: 'bridge0' },
    src_endpoint: { ip: event.srcIp, port: event.srcPort }, dst_endpoint: { ip: event.dstIp, port: event.dstPort },
    connection_info: { protocol_name: 'tcp', direction_id: 2 }, firewall_rule: { uid: event.ruleId },
    unmapped: { opnsense: { direction: 'outbound', action: 'pass' } }, message: 'firewall decision',
  } },
} })

test('真实形状下未分配观察与候选镜像按 index+id 去重，同 ID 异索引不合并', () => {
  const events = [event, ...Array.from({ length: 4 }, (_, i) => ({ ...event, id: `event-${i + 2}`, srcPort: event.srcPort - i - 1 })),
    { ...event, index: 'ocsf-opnsense-2024.12.31' }]
  const projected = projectPathTraffic(evidence(events), input)
  assert.equal(projected.status, 'AVAILABLE')
  assert.equal(projected.trafficStatus, 'AVAILABLE')
  assert.equal(projected.probeWindowRequested, true)
  assert.equal(projected.logQueryAttempts, 1)
  assert.equal(projected.sameSessionConfirmed, false)
  assert.equal(projected.pagination.status, 'UNKNOWN')
  assert.equal(projected.pagination.truncated, false)
  assert.deepEqual(projected.flowSummary, { exact: 6, partial: 0, allowed: 6, denied: 0, unknownAction: 0, excluded: 0 })
  assert.deepEqual(projected.observations.map(({ match, placement }) => [match, placement]), Array(6).fill(['EXACT', 'UNASSIGNED']))
  assert.deepEqual(projected.confirmedPath, [])
})

test('严格核对冻结窗和端口，错窗、错端口及事件右边界均不能算作匹配', () => {
  const availableWrongWindow = evidence([], { windowStartMs: input.windowEndMs, windowEndMs: input.windowEndMs + 1000 })
  const availableWrongPort = evidence([], {}, { port: 8081 })
  for (const [payload, gapStatus] of [[availableWrongWindow, 'WINDOW_MISMATCH'], [availableWrongPort, 'CONNECTION_MISMATCH'],
    [evidence([event], {}, { probeWindowRequested: false }), 'WINDOW_MISMATCH'],
    [evidence([event], { windowStartMs: String(input.windowStartMs) }), 'WINDOW_MISMATCH']]) {
    const projected = projectPathTraffic(payload, input)
    assert.equal(projected.status, 'AVAILABLE')
    assert.equal(projected.observations.length, 0)
    assert(projected.gaps.some(gap => gap.status === gapStatus))
    assert(!projected.gaps.some(gap => gap.status === 'NO_VERIFIED_MATCH'))
  }
  const start = { ...event, eventTimeMs: input.windowStartMs }
  const badEvents = [{ ...event, eventTimeMs: input.windowStartMs - 1 }, { ...event, eventTimeMs: input.windowEndMs },
    { ...event, dstPort: 8081 }, { ...event, srcIp: '192.0.2.99' }, { ...event, protocol: 'UDP' },
    { ...event, direction: 'REVERSE' }, { ...event, srcPort: event.srcPort + 1 }, { ...event, eventTimeMs: null }]
  const wrong = badEvents.map((record, i) => ({ ...record, id: `wrong-${i}` }))
  const projected = projectPathTraffic(evidence([start, ...wrong]), { ...input, sourcePort: event.srcPort })
  assert.deepEqual(projected.observations.map(record => record.id), [event.id])
  assert.equal(projected.flowSummary.excluded, wrong.length)
})

test('窗内部分匹配保真，不作为完整原连接的放行或拒绝', () => {
  const partial = [{ ...event, srcIp: undefined, action: 'block' },
    { ...event, id: 'missing-protocol', protocol: null, action: 'pass' }, { ...event, id: 'missing-source-port', srcPort: undefined },
    { ...event, id: 'missing-direction', direction: null }]
  const projected = projectPathTraffic(evidence(partial), input)
  assert.deepEqual(projected.flowSummary, { exact: 0, partial: 4, allowed: 0, denied: 0, unknownAction: 0, excluded: 0 })
  assert(projected.observations.every(record => record.match === 'PARTIAL'))
  assert.equal(projected.policyBlock.status, 'UNKNOWN')
  assert(projected.gaps.some(gap => gap.status === 'PARTIAL_MATCH'))
  assert.equal(mergePathEventDetail(projected, ref, detail()).detailReads[0].status, 'NOT_ELIGIBLE')
})

test('未知路径上的同次拒绝记录支持策略阻挡候选，但不能确认端到端故障根因', () => {
  const deny = { ...event, action: 'block' }
  const payload = evidence([deny], { hops: [{ deviceId: 'alleged-hop', observations: [deny] }] }, { sameSessionConfirmed: true })
  const projected = projectPathTraffic(payload, input)
  assert.equal(projected.sameSessionConfirmed, true)
  assert.equal(projected.observations[0].placement, 'UNASSIGNED')
  assert.equal(projected.observations[0].action, 'DENY')
  assert.deepEqual(projected.confirmedPath, [])
  assert.deepEqual(projected.policyBlock, { status: 'SUPPORTED', confirmed: false })
  assert(projected.gaps.some(gap => gap.status === 'NO_END_TO_END_FAILURE'))
})

test('矛盾镜像不会被覆盖，完整性区分截断、未证实及明确结束', () => {
  const conflict = projectPathTraffic(evidence([event], {}, { candidatePolicies: [{ observations: [{ ...event, action: 'deny' }] }] }), input)
  assert.equal(conflict.observations.length, 0)
  assert.equal(conflict.flowSummary.excluded, 1)
  assert(conflict.gaps.some(gap => gap.status === 'CONFLICTING_OBSERVATIONS'))
  const wrongCopy = { ...event, dstPort: 8081 }
  assert.equal(projectPathTraffic(evidence([event], {}, { candidatePolicies: [{ observations: [wrongCopy] }] }), input).observations.length, 0)
  for (const fields of [{ truncated: true }, { pagination: { hasMore: true, nextCursor: 'next' } }, { total: 2 }, { status: 'PARTIAL' }]) {
    const projected = projectPathTraffic(evidence([event], fields), input)
    assert.equal(projected.pagination.status, 'INCOMPLETE')
    assert.equal(projected.flowSummary.exact, 1)
  }
  const completed = projectPathTraffic(evidence([event], { pagination: { hasMore: false, nextCursor: null, total: 1 } }), input)
  assert.equal(completed.pagination.status, 'COMPLETE')
  assert.equal(completed.pagination.total, 1)
  assert.equal(projectPathTraffic(evidence([event], { pagination: { total: '1' } }), input).pagination.status, 'UNKNOWN')
})

test('权限及调用失败保留真实阶段、状态、代码、原因和追踪号，不伪装成零匹配', () => {
  const denied = projectPathTraffic({ code: 403, msg: 'Forbidden: event search is not authorized', traceId: 'trace-1', data: null }, input)
  assert.deepEqual(denied.failures, [{ layer: 'response', code: 403, message: 'Forbidden: event search is not authorized', traceId: 'trace-1' }])
  assert(!denied.gaps.some(gap => gap.status === 'NO_VERIFIED_MATCH'))
  const failed = projectPathTraffic(evidence([event], { status: 'LOG_QUERY_FAILED',
    error: { code: 'UPSTREAM_TIMEOUT', message: 'SOC search timed out', traceId: 'trace-2' }, gaps: [{ status: 'FAILED', reason: 'firewall logs unavailable' }] }), input)
  assert.equal(failed.trafficStatus, 'LOG_QUERY_FAILED')
  assert.deepEqual(failed.failures, [{ layer: 'traffic', status: 'LOG_QUERY_FAILED', code: 'UPSTREAM_TIMEOUT', message: 'SOC search timed out', traceId: 'trace-2' }])
  assert.deepEqual(failed.gaps[0], { reason: 'firewall logs unavailable', status: 'FAILED' })
  assert.equal(failed.observations.length, 0)
  assert.equal(failed.pagination.status, 'UNKNOWN')
  assert.equal(failed.policyBlock.status, 'UNKNOWN')
  assert.deepEqual(projectPathTraffic({ status: 503, message: 'search unavailable' }, input).failures,
    [{ layer: 'path', code: 503, message: 'search unavailable' }])
  assert.deepEqual(projectPathTraffic(new Error('socket disconnected'), input).failures,
    [{ layer: 'path', message: 'socket disconnected' }])
})

test('事件原文核对标识、时间、五元组、采集点和规则；接口方向与原连接方向分别保留', () => {
  const projected = projectPathTraffic(evidence().data, input)
  const payload = detail()
  payload.data.source.ocsf.private = 'not projected'
  const merged = mergePathEventDetail(projected, ref, payload)
  assert.equal(merged.detailReads[0].status, 'VERIFIED')
  assert.equal(merged.observations[0].direction, 'FORWARD')
  assert.deepEqual(merged.observations[0].detail, { eventTimeMs: event.eventTimeMs, deviceUid: 'dev-1', observerIp: event.observerIp,
    interfaceName: 'bridge0', interfaceDirection: 'outbound', directionId: 2, reportedAction: 'pass', ruleId: event.ruleId, message: 'firewall decision' })
  assert.equal(projected.observations[0].detail, undefined)
  assert.deepEqual(merged.confirmedPath, [])
  assert.deepEqual(merged.policyBlock, projected.policyBlock)

  const mutations = [d => { d.index = 'other' }, d => { d.id = 'other' }, d => { d.source.ocsf.time++ },
    d => { d.source.time++ }, d => { d.source.ocsf.src_endpoint.port++ }, d => { d.source.ocsf.dst_endpoint.port++ },
    d => { d.source.ocsf.connection_info.protocol_name = 'udp' }, d => { d.source.ocsf.device.ip = '203.0.113.99' },
    d => { d.source.ocsf.firewall_rule.uid = 'different-rule' }, d => { d.source.ocsf.unmapped.opnsense.action = 'block' }]
  for (const mutate of mutations) {
    const bad = detail(); mutate(bad.data)
    const wrong = mergePathEventDetail(projected, ref, bad)
    assert.equal(wrong.detailReads[0].status, 'MISMATCH')
    assert.equal(wrong.observations[0].detail, undefined)
  }
})

test('事件明细权限失败或不存在不抹掉初始观察，也不增加确认或替代为无流量', () => {
  const projected = projectPathTraffic(evidence(), input)
  const unauthorized = mergePathEventDetail(projected, ref, { code: 401, msg: 'Authorization: Bearer opaque-secret', data: null })
  assert.deepEqual(unauthorized.detailReads[0], { ...ref, status: 'FAILED', reason: 'SOC 事件原文读取失败',
    failures: [{ layer: 'response', code: 401, message: 'Authorization: [REDACTED]' }] })
  assert.deepEqual(unauthorized.observations, projected.observations)
  const notFound = mergePathEventDetail(unauthorized, ref, { data: { ...ref, found: false } })
  assert.equal(notFound.detailReads[1].status, 'NOT_FOUND')
  assert.deepEqual(notFound.flowSummary, projected.flowSummary)
})

test('回程只收反向五元组及明确方向，不能抵销或冒充去程阻断', () => {
  const reverse = { ...event, direction: 'REVERSE', id: 'reversed', srcIp: event.dstIp, dstIp: event.srcIp,
    srcPort: event.dstPort, dstPort: event.srcPort, action: 'reject' }
  const traffic = projectPathTraffic(evidence([event, reverse, { ...reverse, id: 'bad', dstPort: 55555 },
    { ...event, direction: 'REVERSE', id: 'bad-2' }]), { ...input, sourcePort: event.srcPort })
  assert.deepEqual(traffic.returnObservations.map(item => item.id), ['reversed'])
  assert.equal(traffic.returnObservations[0].action, 'DENY')
  assert.equal(traffic.flowSummary.exact, 1)
  assert.equal(traffic.flowSummary.denied, 0)
  assert.equal(traffic.policyBlock.status, 'UNKNOWN')
})
