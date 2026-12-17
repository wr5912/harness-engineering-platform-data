// Synthetic offline path and event responses; all addresses are RFC 5737 examples.
const sourceIp = '192.0.2.21', targetIp = '198.51.100.22', observerIp = '203.0.113.31'
const index = 'fixture-network', ruleId = 'test-rule'
export const request = { source: { ip: sourceIp }, target: { ip: targetIp }, protocol: 'tcp', port: 8080,
  from: '2025-01-01T00:00:00.000Z', to: '2025-01-01T00:05:00.000Z' }
const start = Date.parse(request.from), end = Date.parse(request.to)
const unassigned = Array.from({ length: 6 }, (_, i) => ({ index, id: `test-event-${i + 1}`, observerIp,
  direction: 'FORWARD', srcIp: sourceIp, srcPort: 43000 + i, dstIp: targetIp, dstPort: 8080,
  protocol: 'tcp', action: 'pass', ruleId, eventTimeMs: end - (i + 1) * 1000 }))
export const pathReply = { code: 200, data: { sourceIp, targetIp, port: 8080, protocol: 'tcp', status: 'AVAILABLE',
  probeWindowRequested: true, logQueryAttempts: 1, sameSessionConfirmed: false,
  trafficEvidence: { status: 'AVAILABLE', windowStartMs: start, windowEndMs: end,
    scope: 'OPNSENSE_DECISIONS', truncated: false, hops: [], unassigned },
  candidatePolicies: [{ deviceId: '101', deviceIp: observerIp, deviceName: '测试防火墙',
    applicability: 'NOT_CONFIRMED', configuration: { deviceId: '101', verdict: 'NOT_COLLECTED' },
    observations: unassigned.map(event => ({ ...event })) }],
} }
const event = unassigned[0]
export const eventRef = { index, id: event.id }
export const eventReply = { code: 200, data: { ...eventRef, found: true, source: { time: event.eventTimeMs, ocsf: {
  time: event.eventTimeMs, device: { uid: 'test-device', ip: observerIp, interface_name: 'test-interface' },
  src_endpoint: { ip: sourceIp, port: event.srcPort }, dst_endpoint: { ip: targetIp, port: 8080 },
  connection_info: { protocol_name: 'tcp', direction_id: 2 }, firewall_rule: { uid: ruleId },
  unmapped: { opnsense: { direction: 'outbound', action: 'pass' } },
  message: 'synthetic firewall decision',
} } } }
