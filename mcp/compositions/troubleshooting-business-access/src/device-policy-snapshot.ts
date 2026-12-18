import { isIP } from 'node:net'

type Value = Record<string, any>
const recognized = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,96}$/u.test(value)
const rows = (value: unknown): Value[] => Array.isArray(value) ? value.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : []
const exactAddress = (terms: unknown, ip: string) => rows(terms).some(term => term.kind === 'ip' && term.value === ip)
const decision = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const denied = (value: unknown) => /^(?:deny|denied|drop|dropped|block|blocked|reject|rejected)$/u.test(decision(value))

export function secPathRules(payload: Value, firewall: Value, connection: Value) {
  return rows(payload?.rows).flatMap(({ record }) => {
    const fields = record?.fields, snapshot = record?.snapshotStatus, match = fields?.match
    if (record?.sourceAssetId !== firewall.assetId || !recognized(record?.sourceDeviceId) || fields?.device_id !== record.sourceDeviceId
      || snapshot?.status !== 'CURRENT' || snapshot.freshness !== 'FRESH' || snapshot.snapshotUsable !== true
      || fields.native_config_type !== 'security-policy' || fields.rule_set_id !== 'secpath-security-policy-ipv4'
      || fields.enabled !== '1' || !denied(fields.action) || !recognized(fields.rule_id) || !recognized(fields.rule_name)
      || match?.source_negated !== false || match.destination_negated !== false
      || !exactAddress(match.source_addresses, connection.srcIp) || !exactAddress(match.destination_addresses, connection.dstIp)) return []
    const eligibleService = rows(match.services).some(service =>
      service.kind === 'inline' && service.protocol === connection.protocol
      && rows(service.destination_ports).some(port => port.kind === 'port' && port.value === connection.port)
      && rows(service.source_ports).some(port => port.kind === 'any' || port.kind === 'port' && port.value === connection.sourcePort))
    return eligibleService ? [{ ruleId: fields.rule_id, ruleName: fields.rule_name, deviceId: record.sourceDeviceId,
      observedAt: fields.collected_at, snapshotAt: snapshot.snapshotAt }] : []
  })
}

export function secPathLogQuery(firewall: Value, connection: Value, window: Value) {
  const from = Date.parse(window?.from), to = Date.parse(window?.to)
  if (connection.protocol !== 'tcp' || !isIP(firewall.ip ?? '') || !(from < to)) return
  return { body: { from, to, classUid: 4001, size: 8, filters: {
    'ocsf.device.ip': [firewall.ip],
    'ocsf.src_endpoint.ip': [connection.srcIp],
    'ocsf.dst_endpoint.ip': [connection.dstIp],
    'ocsf.dst_endpoint.port': [String(connection.port)],
    'ocsf.connection_info.protocol_name': [connection.protocol],
    ...(connection.sourcePort && { 'ocsf.src_endpoint.port': [String(connection.sourcePort)] }),
  } } }
}

export function secPathObservation(payload: Value, firewall: Value, connection: Value, query: Value, rule: Value) {
  const events = rows(payload?.observations)
  const counts = new Map<string, number>()
  const key = (row: Value) => JSON.stringify([row.index, row.id])
  for (const row of events) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1)
  return events.flatMap(row => {
    const source = row.source, log = source?.ocsf, binding = source?.source_asset_id
    const uid = log?.firewall_rule?.uid, name = log?.firewall_rule?.name
    const actions = [log?.disposition, log?.activity_name, log?.action]
    if (counts.get(key(row)) !== 1 || !recognized(row.id) || typeof row.index !== 'string' || !row.index
      || String(binding) !== String(firewall.assetId) || log?.class_uid !== 4001 || log.device?.ip !== firewall.ip
      || log.src_endpoint?.ip !== connection.srcIp || log.dst_endpoint?.ip !== connection.dstIp
      || log.dst_endpoint.port !== connection.port || log.connection_info?.protocol_name !== connection.protocol
      || connection.sourcePort !== undefined && log.src_endpoint?.port !== connection.sourcePort
      || !Number.isSafeInteger(log?.time) || log.time !== source.time || log.time < query.body.from || log.time >= query.body.to
      || !Number.isSafeInteger(log.src_endpoint?.port) || log.src_endpoint.port < 1 || log.src_endpoint.port > 65535
      || !actions.some(denied) || actions.some(value => /^(allow|allowed|pass|passed|permit|permitted)$/u.test(decision(value)))
      || uid == null && name == null || uid != null && String(uid) !== rule.ruleId || name != null && name !== rule.ruleName) return []
    return [{ id: row.id, index: row.index, observedAt: new Date(log.time).toISOString(), sourcePort: log.src_endpoint?.port }]
  })[0]
}

// Preserve just the fields used to tie a decision to the observing device, connection and rule.
export function secPathEventReceipt(reply: Value) {
  const data = reply.data ?? {}
  return { code: reply.code, msg: reply.msg, data: { complete: data.complete, observations: rows(data.observations).map(row => {
    const source = row.source, log = source?.ocsf
    return { id: row.id, index: row.index, source: { source_asset_id: source?.source_asset_id, time: source?.time, ocsf: {
      class_uid: log?.class_uid, time: log?.time, device: { ip: log?.device?.ip },
      src_endpoint: { ip: log?.src_endpoint?.ip, port: log?.src_endpoint?.port },
      dst_endpoint: { ip: log?.dst_endpoint?.ip, port: log?.dst_endpoint?.port },
      connection_info: { protocol_name: log?.connection_info?.protocol_name },
      firewall_rule: { uid: log?.firewall_rule?.uid, name: log?.firewall_rule?.name },
      disposition: log?.disposition, activity_name: log?.activity_name, action: log?.action,
    } } }
  }) } }
}
