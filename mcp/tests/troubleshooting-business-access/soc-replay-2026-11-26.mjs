// 2026-11-26 当前 SOC 三次 GET 的字段摘录，用于离线重放；不作为运行默认输入或资产绑定。
// 管理回执：路径 ca0915ee-9704-4cbd-ac23-fbe5938bc3a0；原文 e8bc4972-26b3-476c-adcf-12563b5de3cc。
const sourceIp = '172.16.1.100', targetIp = '172.16.2.99', observerIp = '172.16.200.11', index = 'soc-ocsf-network-r-000001'
export const request = { source: { ip: sourceIp }, target: { ip: targetIp }, protocol: 'tcp', port: 8080,
  from: '2026-11-26T02:01:24.000Z', to: '2026-11-26T02:06:28.000Z' }
const unassigned = [
  ['1dac6f82-1026-46ee-ba09-b291c70042ec', 57628, 1795658787998],
  ['958b2e13-acf4-4433-b304-3b3f987e9dab', 46544, 1795658728682],
  ['401d9768-cf14-4343-bb68-9468d0be74c3', 35836, 1795658668350],
  ['9186eccd-da56-4624-99b2-1221df0abbc5', 39130, 1795658608011],
  ['519eddf0-b647-4774-a389-4e1e7ffe4bc8', 36362, 1795658548681],
  ['74101d06-9f3b-470e-a30e-3ac2d7cd8495', 45828, 1795658488116],
].map(([id, srcPort, eventTimeMs]) => ({ index, id, observerIp, direction: 'FORWARD', srcIp: sourceIp, srcPort,
  dstIp: targetIp, dstPort: 8080, protocol: 'tcp', action: 'pass', ruleId: '52', eventTimeMs }))
export const pathReply = { code: 200, data: { sourceIp, targetIp, port: 8080, protocol: 'tcp', status: 'AVAILABLE',
  probeWindowRequested: true, logQueryAttempts: 1, sameSessionConfirmed: false,
  trafficEvidence: { status: 'AVAILABLE', windowStartMs: 1795658484000, windowEndMs: 1795658788000,
    scope: 'OPNSENSE_DECISIONS', truncated: false, hops: [], unassigned },
  candidatePolicies: [{ deviceId: '3617609', deviceIp: observerIp, deviceName: '200.11防火墙',
    applicability: 'NOT_CONFIRMED', configuration: { deviceId: '3617609', verdict: 'NOT_COLLECTED' }, observations: unassigned.map(event => ({ ...event })) }],
} }
export const eventRef = { index, id: unassigned[0].id }
export const eventReply = { code: 200, data: { ...eventRef, found: true, source: { time: unassigned[0].eventTimeMs, ocsf: {
  time: unassigned[0].eventTimeMs, device: { uid: 'dev-f5fff29b54f9', ip: observerIp, interface_name: 'bridge0' },
  src_endpoint: { ip: sourceIp, port: 57628 }, dst_endpoint: { ip: targetIp, port: 8080 },
  connection_info: { protocol_name: 'tcp', direction_id: 2 }, firewall_rule: { uid: '52' },
  unmapped: { opnsense: { direction: 'outbound', action: 'pass' } },
  message: 'filterlog[83188]: 52,,,fae559338f65e11c53669fc3642c93c2,bridge0,match,pass,out,4,0x0,,63,12510,0,DF,6,tcp,60,172.16.1.100,172.16.2.99,57628,8080,0,S,178607978,,64240,,mss;sackOK;TS;nop;wscale',
} } } }
