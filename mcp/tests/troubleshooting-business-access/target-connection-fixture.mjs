// 合成 SOC 合同夹具：不含历史事件、真实资产、运行 ID 或认证数据。
const sourceIp = '192.0.2.10', targetIp = '198.51.100.20', observerIp = '203.0.113.30'
const hostname = 'fixture-target.example', mac = '02:00:00:00:00:20', sourceRef = 'fixture-edr-target'
const port = 8080, assetId = 120, sourceAssetId = 220, agentId = 'fixture-agent-20'
const protocol = 'tcp', processName = 'fixture-service.exe', pid = 500
const uid = '{00000000-0000-4000-8000-000000000500}'
const channel = 'Microsoft-Windows-Sysmon/Operational'
const from = '2030-01-02T02:01:00.000Z', to = '2030-01-02T02:07:00.000Z'
const request = { source: { ip: sourceIp }, target: { ip: targetIp }, protocol, port, from, to }
const tuple = { sourceIp, targetIp, port, protocol }
const reply = data => ({ code: 200, data })
const listing = (...rows) => ({ code: 200, rows, total: rows.length })
const address = (ip, mac) => ({ ip, mac, ipType: 'business', isPrimary: 1 })
const target = { assetId, ip: targetIp, hostname, assetType: 'host', ips: [address(targetIp, mac)] }
const source = { assetId: 110, ip: sourceIp, hostname: 'fixture-client.example', assetType: 'server', ips: [address(sourceIp, '02:00:00:00:00:10')] }
const observations = [57628, 50002, 50003, 50004, 50005].map((sourcePort, i) => {
  const observedAt = `2030-01-02T02:0${i + 2}:30.000Z`, time = Date.parse(observedAt)
  const raw_data = JSON.stringify({ agent: { id: agentId, name: hostname, ip: targetIp }, data: { win: {
    system: { systemTime: observedAt, eventID: '3', channel, providerName: 'Microsoft-Windows-Sysmon' },
    eventdata: { utcTime: observedAt.replace('T', ' ').slice(0, -1), sourceIp, destinationIp: targetIp, sourcePort: String(sourcePort),
      destinationPort: String(port), protocol, initiated: 'false', processId: String(pid), processGuid: uid, image: `C:\\fixture\\${processName}` },
  } } })
  return { index: 'fixture-host-events', id: `fixture-event-${i + 1}`, source: { source_key: 'wazuh_log', source_asset_id: sourceAssetId, time, ocsf: {
    class_uid: 4001, activity_id: 1, time, device: { ip: targetIp, hostname }, src_endpoint: { ip: sourceIp, port: sourcePort },
    dst_endpoint: { ip: targetIp, port }, connection_info: { protocol_name: protocol, direction_id: 1 },
    metadata: { original_time: observedAt, log_name: channel, event_code: '3', product: { name: 'Sysmon' } },
    unmapped: { wazuh: { agent_id: agentId } }, actor: { process: { name: processName, pid, uid } }, raw_data,
  } } }
})

export const pathReply = reply({ ...tuple, status: 'AVAILABLE', probeWindowRequested: true, logQueryAttempts: 1, sameSessionConfirmed: false,
  trafficEvidence: { status: 'AVAILABLE', windowStartMs: Date.parse(from), windowEndMs: Date.parse(to), scope: 'OPNSENSE_DECISIONS', truncated: false, hops: [],
    unassigned: [{ index: 'fixture-network-events', id: 'fixture-forward', observerIp, direction: 'FORWARD', srcIp: sourceIp, srcPort: 57628,
      dstIp: targetIp, dstPort: port, protocol, action: 'pass', eventTimeMs: Date.parse('2030-01-02T02:02:30.000Z') }] } })

export default {
  request, targetAssetReply: listing(target), sourceAssetReply: listing(source),
  sourceRecordsReply: reply([{ assetId, source: 'edr_agent', sourceRef }]),
  identityReply: reply({ identityStatus: 'LINKED', assetId: String(assetId), observation: { sourceRef, ip: targetIp, hostname, mac } }),
  portReply: reply({ ip: targetIp, port, protocol, status: 'NO_RECORD', recordedAt: null, source: null, service: null }),
  exactPathReply: reply({ reachable: false, verdict: 'UNKNOWN', reason: 'NO_DATA', diagnosis: { ...tuple, verdict: 'UNKNOWN', reason: 'NO_DATA',
    portEvaluated: false, path: [], policyHops: [], gaps: [], analysisMode: 'COLLECTED_CONFIGURATION' } }),
  natPendingReply: reply({ reason: 'nat_snapshot_pending', verdict: 'UNKNOWN', reachable: false,
    missingEvidence: [{ deviceRef: 'fixture-firewall', evidenceType: 'nat', reason: 'fixture NAT snapshot pending' }] }),
  historicalListener: { sourceAssetId: assetId, sourceDeviceId: sourceRef,
    fields: { local_port: port, protocol, state: 'listening', observed_at: '2030-01-01T02:00:00.000Z', process: processName } },
  collectionFailure: { error: 'fixture listener collection rejected' },
  searchReply: reply({ observations, cursor: 'fixture-omitted-cursor', complete: false }),
}
