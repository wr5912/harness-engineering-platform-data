import { isIP } from 'node:net'
import { operations } from './soc.ts'

type Value = Record<string, any>

export const object = (value: unknown): value is Value => !!value && typeof value === 'object' && !Array.isArray(value)
const map = (value: unknown): Value => object(value) ? value : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const rows = (value: unknown): Value[] => list(value).filter(object)
const present = (value: unknown) => value !== undefined && value !== null && value !== ''
const first = (...values: unknown[]): any => values.find(present)
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim()
  : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined
const ip = (value: unknown): string | undefined => typeof value === 'string' && isIP(value) ? value : undefined
const positive = (value: unknown) => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
const unique = <T>(entries: T[]) => [...new Set(entries)]
const sparse = (value: Value): Value => Object.fromEntries(Object.entries(value).filter(([, value]) => present(value)))
const pick = (value: Value, keys: string) => sparse(Object.fromEntries(keys.split(' ').map(key => [key, value[key]])))
const json = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}
const collection = (data: unknown, keys = ['items', 'records', 'rows', 'data']) =>
  rows(Array.isArray(data) ? data : keys.map(key => map(data)[key]).find(Array.isArray))
const accountName = (value: Value) => text(first(value.account, value.accountName, value.userName, value.username, value.name))
const epoch = (value: unknown) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 10_000_000_000 ? value : value * 1000
    return Math.abs(ms) <= 8.64e15 ? ms : undefined
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/u.test(value)) return
  const date = Date.parse(value.replace(' ', 'T') + (/^\d{4}-\d\d-\d\d$|(?:Z|[+-]\d\d:?\d\d)$/iu.test(value) ? '' : 'Z'))
  if (Number.isFinite(date)) return date
}
const iso = (ms: number) => new Date(ms).toISOString()

export type Request = { resource: string; tool: string; args: Value }
export function request(alias: string, name: string, args: Value): Request {
  const resource = 'ai_soc_' + alias
  return { resource, tool: resource + '__' + name, args }
}
export const eventTool = 'ai_soc_event__search_event'
const eventTime = 'ocsf.metadata.original_time'
const intent = ['malicious', 'whitelist', 'indicator']
const intelRequest = (value: string, disposition: string) => request('correlate', 'get_correlate_intel_check', { value, disposition })
const ruleRequest = (ruleId: number) => request('correlate', 'get_correlate_reasoning_rules_by_rule_id', { ruleId })
const loginRequest = (account: string, windowStart: number, windowEnd: number) =>
  request('graph', 'get_graph_lm_login_sequence', { account, windowStart, windowEnd })
const flowRequest = (srcIp: string, dstIp: string, timeFrom: string) =>
  request('graph', 'get_graph_flow_host_pair_ports', { srcIp, dstIp, timeFrom })
const assetOps = operations.filter(op => op.method === 'GET' && op.path?.includes('{assetId}'))
const assetRequest = (assetId: number, name: string) => {
  const { alias } = assetOps.find(op => op.name === name)!
  return request(alias, name, { assetId })
}

function normalize(alert: Value) {
  const ocsf = map(alert.ocsf)
  const evidence = rows(ocsf.evidences)[0] ?? map(ocsf.evidences)
  const triggering = map(alert.triggering_event), raw = map(triggering.raw), embedded = map(json(ocsf.raw_data))
  const win = map(first(embedded.data?.win?.eventdata, raw.data?.win?.eventdata, embedded.win?.eventdata))
  const edr = map(embedded.edr)
  const src = map(first(evidence.src_endpoint, ocsf.src_endpoint))
  const dst = map(first(evidence.dst_endpoint, ocsf.dst_endpoint))
  const fields = map(evidence.data), device = map(ocsf.device)
  const actor = map(evidence.actor), process = map(first(actor.process, ocsf.process))
  const parent = map(first(process.parent_process, process.parent))
  const user = map(first(process.user, actor.user, ocsf.actor?.user))
  const type = first(alert.alert_type, alert.alert_type_code, ocsf.activity_name, ocsf.class_name)
  const time = epoch(first(embedded.metadata?.original_time, ocsf.metadata?.original_time, win.utcTime,
    win.systemTime, raw.timestamp, ocsf.finding_info?.created_time, ocsf.time, alert.created_at))
  return {
    id: text(first(alert.triggering_event_id, triggering.id, raw.id, raw.event_id, win.eventRecordID, win.eventRecordId)),
    alertId: text(first(alert.alert_id, alert.alertId, alert.id)),
    source: text(first(alert.source, ocsf.metadata?.product?.name, 'UNKNOWN')),
    time, type, severity: alert.severity, ruleId: first(alert.rule_id, raw.rule_id, fields.rule_id),
    asset: positive(first(alert.affected_asset_id, alert.affectedAssetId, device.asset?.uid, embedded.asset_id)),
    host: text(first(device.hostname, device.name)), hostIp: ip(device.ip),
    from: ip(first(alert.source_ip, alert.sourceIp, src.ip, raw.src_ip)),
    to: ip(first(alert.destination_ip, alert.destinationIp, dst.ip, raw.host, win.destinationIp)),
    fromPort: first(src.port, raw.src_port), toPort: first(dst.port, raw.dst_port, win.destinationPort),
    protocol: first(ocsf.connection_info?.protocol_name, win.protocol, raw.protocol),
    networkSession: first(ocsf.connection_info?.uid, ocsf.connection_info?.session_id, fields.network_session_id, fields.flow_id, raw.network_session_id, raw.flow_id),
    authSession: first(fields.authentication_session_id, fields.logon_id, win.logonGuid, win.targetLogonId, win.subjectLogonId, raw.authentication_session_id),
    result: first(fields.result, fields.outcome, win.result, win.status, raw.result, raw.outcome),
    image: first(process.path, process.file?.path, win.image, edr.process_file_path, process.name, process.file?.name),
    cmd: first(process.cmd_line, process.cmdline, process.command_line, win.commandLine),
    uid: text(first(process.uid, process.guid, win.processGuid)), pid: text(first(process.pid, win.processId, edr.process_pid)),
    parentImage: first(parent.path, parent.file?.path, win.parentImage, edr.parent_process_file_path, parent.name),
    parentCmd: first(parent.cmd_line, parent.cmdline, parent.command_line, win.parentCommandLine),
    parentUid: text(first(parent.uid, parent.guid, win.parentProcessGuid)), parentPid: text(first(parent.pid, win.parentProcessId, edr.parent_process_pid)),
    user: text(first(user.name, user.uid, win.user, edr.process_user)),
    pathname: first(win.targetFilename, win.targetFileName, fields.file_path),
    fileOperation: first(fields.operation, alert.alert_type, ocsf.activity_name),
    hashes: list(win.hashes).filter(item => typeof item === 'string'),
    request: first(fields.url_path, raw.url_path),
    disposition: first(ocsf.unmapped?.safeline?.disposition, raw.action),
    techniques: unique(list(alert.technique).filter(item => typeof item === 'string')),
  }
}
type RecordRow = ReturnType<typeof normalize> & { origin: string; entity?: string }
type Collection = {
  incident: Value; records: RecordRow[]; start: number; end: number; claimType: string; assetIds: number[]; ruleId?: number;
  entities: Value[]; behavior: Request[]; accounts: Array<{ refs: string[]; name: string }>;
  pairs: Array<{ from: string; to: string; ports: number[]; refs: string[] }>; indicators: Array<{ value: string; refs: string[] }>
}

export function beginEvidence(incident: Value, alerts: Value[]) {
  const records: RecordRow[] = alerts.map(alert => ({ ...normalize(alert), origin: 'contributing_alert' }))
  const times = records.map(record => record.time).filter((time): time is number => time !== undefined).sort((a, b) => a - b)
  const start = times[0] ?? epoch(first(incident.firstSeenTime, incident.first_seen_time, incident.firstSeen))
  const end = times.at(-1) ?? epoch(first(incident.lastSeenTime, incident.last_seen_time, incident.lastSeen))
  if (start === undefined || end === undefined || end < start) throw new Error('InvalidEvidenceTime')
  const claimType = text(first(incident.incidentType, incident.incident_type, incident.title, incident.name))
  if (!claimType) throw new Error('MissingThreatType')
  const declared = rows(json(first(incident.entitiesJson, incident.entities_json, incident.entities)))
  const identities = new Map<string, Value>()
  function add(type: string, raw: unknown) {
    const value = type === 'asset' ? text(positive(raw)) : type === 'ip' ? ip(raw) : text(raw)
    if (!value) return
    const key = type + ':' + (type === 'hostname' ? value.toLowerCase() : value)
    if (identities.has(key)) return
    identities.set(key, { entity_ref: 'E' + (identities.size + 1), entity_type: type, value, role: 'anchor',
      entity_display: type === 'asset' ? '资产 ' + value : value,
      ...(type === 'asset' ? { asset_id: value } : {}), aliases: [] })
  }
  for (const key of ['affectedAssetId', 'attackerAssetId']) add('asset', incident[key])
  for (const key of ['sourceIp', 'targetIp', 'attackerIp']) add('ip', incident[key])
  add('user', incident.account)
  for (const item of declared) {
    switch (String(first(item.type, item.entityType)).toUpperCase()) {
      case 'ASSET': add('asset', first(item.assetId, item.asset_id, item.id)); break
      case 'IP':
      case 'IP_ADDRESS': add('ip', first(item.ip, item.value)); break
      case 'HOST':
      case 'HOSTNAME': add('hostname', first(item.hostname, item.name, item.value)); break
      case 'USER':
      case 'ACCOUNT': add('user', first(item.account, item.username, item.name)); break
    }
  }
  const entities = [...identities.values()]
  if (entities.length > 100) throw new Error('TooManyAnchorEntities')
  const assetIds = entities.filter(entity => entity.entity_type === 'asset').map(entity => Number(entity.asset_id))
  const ruleId = positive(first(incident.correlationRuleId, incident.reasoningRuleId, incident.ruleId))
  const data: Collection = { incident, records, start, end: Math.max(start + 1, end), claimType, assetIds, entities, ruleId,
    behavior: [], accounts: [], pairs: [], indicators: [] }
  return { data, requests: [...(ruleId ? [ruleRequest(ruleId)] : []),
    ...assetIds.flatMap(assetId => assetOps.map(({ alias, name }) => request(alias, name, { assetId })))] }
}

type Lookup = (payload: Request) => Value | undefined
export function responseData(reply?: Value) {
  if (reply?.status === 'success') return Number(reply.result?.code) === 200 ? reply.result.data : reply.result
}
export function planBehavior(data: Collection, reply: Lookup) {
  const knownAliases = new Map<string, Value[]>()
  for (const entity of data.entities.filter(entity => entity.entity_type === 'asset')) {
    const detail = map(responseData(reply(assetRequest(Number(entity.asset_id), 'get_soc_asset_by_asset_id'))))
    if (positive(first(detail.assetId, detail.asset_id, detail.id)) !== Number(entity.asset_id)) continue
    const aliasIp = ip(first(detail.ip, detail.ipAddress)), host = text(first(detail.hostname, detail.hostName))
    for (const [type, value] of [['ip', aliasIp], ['hostname', host]]) {
      if (!value) continue
      entity.aliases.push({ type, value })
      const key = type + ':' + value.toLowerCase()
      knownAliases.set(key, [...knownAliases.get(key) ?? [], entity])
    }
    entity.entity_display = [host, aliasIp, '资产 ' + entity.asset_id].filter(Boolean).join(' / ')
  }
  data.entities = data.entities.filter(entity => {
    const owners = knownAliases.get(entity.entity_type + ':' + entity.value.toLowerCase())
    return owners?.length !== 1
  })
  const targets = new Map<string, { field: string; value: string }>()
  const add = (field: string, value: string) => targets.set(JSON.stringify([field, value]), { field, value })
  for (const entity of data.entities) {
    if (entity.entity_type === 'asset') {
      add('ocsf.device.asset.uid.keyword', entity.asset_id)
      for (const alias of entity.aliases) add(alias.type === 'ip' ? 'ocsf.device.ip.keyword' : 'ocsf.device.hostname.keyword', alias.value)
    } else {
      const fields: Value = { ip: 'ocsf.device.ip.keyword', hostname: 'ocsf.device.hostname.keyword', user: 'ocsf.actor.user.name.keyword' }
      add(fields[entity.entity_type], entity.value)
    }
  }
  const window = data.end - data.start
  const slices = Math.min(12, Math.floor(window / 3_600_000) + 1)
  const accountSets = new Map<string, string[]>()
  for (const entity of data.entities.filter(entity => entity.entity_type === 'asset')) {
    const accounts = responseData(reply(assetRequest(Number(entity.asset_id), 'get_graph_identity_asset_accounts')))
    const names = unique(collection(accounts, ['accounts', 'items', 'records', 'data']).map(accountName)
      .filter((value): value is string => !!value)).sort().slice(0, 5)
    for (const name of names) accountSets.set(name, [...accountSets.get(name) ?? [], entity.entity_ref])
  }
  data.accounts = [...accountSets].map(([name, refs]) => ({ name, refs }))
  for (let index = 0; index < slices; index++) {
    const timeRange = { from: iso(data.start + Math.round(window * index / slices)), to: iso(data.start + Math.round(window * (index + 1) / slices)) }
    for (const { field, value } of targets.values()) {
      data.behavior.push(request('event', 'search_event', { body: { timeRange, timeField: eventTime, filters: [{ field, op: 'eq', value }],
        sort: [{ field: eventTime, order: 'asc' }], size: 10, from: 0 } }))
    }
    if (data.behavior.length >= 120) break
  }
  data.behavior = data.behavior.slice(0, 120)
  return [...data.behavior, ...data.accounts.map(({ name }) => loginRequest(name, data.start - 604_800_000, data.end))]
}

export async function readEventPages(payload: Request, read: (payload: Request) => Promise<Value>, budget = 30) {
  const hits: Value[] = [], ids = new Set<string>()
  let size = payload.args.body.size, offset = 0, complete = false, status = 'budget_limited'
  while (offset < budget) {
    const reply = await read({ ...payload, args: { body: { ...payload.args.body, from: offset, size: Math.min(size, budget - offset) } } })
    if (reply.error_type === 'SocReadTruncated' && size > 1) {
      size = Math.max(1, Math.floor(size / 2))
      continue
    }
    const data = responseData(reply), page = data?.hits?.hits ?? data?.hits
    if (!Array.isArray(page) || page.length > Math.min(size, budget - offset) || page.some(item => !object(item))) {
      status = reply.error_type ?? 'UnrecognizedEventResponse'
      break
    }
    const totalValue = data.total ?? data.hits?.total
    const count = Number(totalValue?.value ?? totalValue)
    const exactCount = totalValue != null && Number.isSafeInteger(count) && count >= 0 && (!object(totalValue) || totalValue.relation === 'eq')
    if (exactCount && count < offset + page.length) {
      status = 'InconsistentEventCount'
      break
    }
    const stable = page.map(item => text(first(item._id, item.id, item._source?.id)))
    if (stable.some(id => id && ids.has(id)) || unique(stable.filter(Boolean)).length !== stable.filter(Boolean).length) {
      status = 'RepeatedEventPage'
      break
    }
    hits.push(...page)
    stable.forEach(id => { if (id) ids.add(id) })
    offset += page.length
    if (exactCount ? offset >= count : page.length < size && offset < budget) {
      complete = true
      status = 'complete'
      break
    }
    if (!page.length) {
      status = 'MissingEventPage'
      break
    }
  }
  return { status: status === 'complete' || status === 'budget_limited' ? 'success' : 'error', result: { hits, complete, status } }
}

function owner(data: Collection, row: RecordRow): Value | undefined {
  const byAsset = data.entities.find(entity => entity.entity_type === 'asset' && Number(entity.asset_id) === row.asset)
  if (byAsset) return byAsset
  const matches = data.entities.filter(entity => {
    if (entity.entity_type === 'user') return row.user === entity.value
    if (entity.entity_type === 'hostname') return row.host?.toLowerCase() === entity.value.toLowerCase()
    if (entity.entity_type === 'ip') return (row.hostIp ?? row.to) === entity.value
    return entity.aliases.some((alias: Value) => alias.type === 'ip' ? alias.value === row.hostIp
      : alias.value.toLowerCase() === row.host?.toLowerCase())
  })
  return matches.length === 1 ? matches[0] : undefined
}

export function planCorroboration(data: Collection, reply: Lookup) {
  for (const query of data.behavior) {
    for (const hit of rows(reply(query)?.result?.hits)) {
      const source = map(first(hit._source, object(hit.source) ? hit.source : undefined, hit))
      const ocsf = map(source.ocsf), id = first(hit._id, hit.id, source.id)
      const record = normalize({ ocsf, source: first(ocsf.metadata?.product?.name, source.source, hit._index, 'event_store'),
        created_at: source['@timestamp'], triggering_event_id: id, triggering_event: { raw: source } })
      if (record.time === undefined || record.time < data.start || record.time > data.end) continue
      const expected = query.args.body.filters[0]
      const observed = { 'ocsf.device.asset.uid.keyword': String(record.asset ?? ''), 'ocsf.device.ip.keyword': record.hostIp,
        'ocsf.device.hostname.keyword': record.host, 'ocsf.actor.user.name.keyword': record.user }
      if (observed[expected.field as keyof typeof observed] !== expected.value) continue
      data.records.push({ ...record, origin: 'anchor_event_search' })
    }
  }
  const deduplicated = new Map<string, RecordRow>()
  for (const record of data.records) {
    record.entity = owner(data, record)?.entity_ref
    if (record.origin !== 'contributing_alert' && !record.entity) continue
    const key = JSON.stringify([record.source, record.asset ?? record.hostIp ?? record.host,
      record.id ?? (record.alertId ? ['alert', record.alertId] : pick(record, 'time type from to uid pid authSession request cmd pathname result'))])
    if (!deduplicated.has(key)) deduplicated.set(key, record)
  }
  const records = [...deduplicated.values()]
  const linked = new Set(records.filter(row => row.entity && row.origin === 'contributing_alert' && (row.uid || row.pid)))
  const processLink = (a: RecordRow, b: RecordRow) => a.entity && b.entity === a.entity &&
    ((a.uid && a.uid === b.parentUid) || (a.pid && !a.uid && !b.parentUid && a.pid === b.parentPid &&
      a.time !== undefined && b.time !== undefined && b.time >= a.time && b.time - a.time <= 30 * 60_000))
  for (let hop = 0; hop < 2; hop++) {
    const seeds = [...linked]
    for (const row of records) if (seeds.some(seed => processLink(seed, row) || processLink(row, seed))) linked.add(row)
  }
  data.records = [...records.filter(row => row.origin === 'contributing_alert'),
    ...records.filter(row => row.origin !== 'contributing_alert' && linked.has(row)),
    ...records.filter(row => row.origin !== 'contributing_alert' && !linked.has(row))].slice(0, 120)
  const pairs = new Map<string, Collection['pairs'][0]>()
  const indicators = new Map<string, string[]>()
  const note = (value: unknown, refs: string[]) => {
    const address = ip(value)
    if (address) indicators.set(address, unique([...(indicators.get(address) ?? []), ...refs]))
  }
  for (const entity of data.entities) {
    note(entity.entity_type === 'ip' && entity.value, [entity.entity_ref])
    for (const alias of entity.aliases) if (alias.type === 'ip') note(alias.value, [entity.entity_ref])
  }
  for (const row of data.records) {
    const { from, to, entity } = row
    const refs = entity ? [entity] : []
    note(from, refs)
    note(to, refs)
    if (!from || !to || from === to || (!entity && row.origin !== 'contributing_alert')) continue
    const key = JSON.stringify([from, to])
    const pair = pairs.get(key) ?? { from, to, ports: [], refs: [] }
    const port = positive(row.toPort)
    if (port && port <= 65535 && !pair.ports.includes(port)) pair.ports.push(port)
    pair.refs = unique([...pair.refs, ...refs])
    pairs.set(key, pair)
  }
  data.pairs = [...pairs.values()].slice(0, 20)
  data.indicators = [...indicators].slice(0, 20).map(([value, refs]) => ({ value, refs }))
  return [...data.pairs.map(({ from, to }) => flowRequest(from, to, iso(data.start))),
    ...data.indicators.flatMap(({ value }) => intent.map(disposition => intelRequest(value, disposition)))]
}

function network(row: RecordRow) {
  return sparse({ source_ip: row.from, destination_ip: row.to, source_port: row.fromPort, destination_port: row.toPort,
    protocol: row.protocol, network_session_id: row.networkSession, action: row.disposition, request: row.request })
}

function activities(records: RecordRow[]) {
  const activity: Record<string, Value[]> = { process_activities: [], file_operations: [], authentication_activities: [],
    network_details: [], other_activities: [] }
  for (const row of records) {
    const common = sparse({ source_record_id: row.id, contributing_alert_id: row.alertId, source: row.source,
      observed_at: row.time === undefined ? undefined : iso(row.time), event_type: row.type, account: row.user })
    const entry = (field: string, value: Value) => activity[field].push({ ...sparse(value), ...common })
    if (row.image || row.cmd) entry('process_activities', { command_line: row.cmd, process_image: row.image,
      process_guid: row.uid, pid: row.pid, parent_process_image: row.parentImage, parent_command_line: row.parentCmd,
      parent_process_guid: row.parentUid, parent_pid: row.parentPid })
    if (row.pathname) entry('file_operations', { path: row.pathname, operation: row.fileOperation, hashes: row.hashes })
    if (row.authSession || (row.user && /logon|login|auth|登录|认证/iu.test(String(row.type)))) {
      entry('authentication_activities', { result: row.result, authentication_session_id: row.authSession,
        source_ip: row.from, destination_ip: row.to })
    }
    if (row.from || row.to) entry('network_details', network(row))
    if (row.result && !row.authSession) entry('other_activities', { result: row.result, severity: row.severity })
  }
  return activity
}

export function assembleEvidence(data: Collection, reply: Lookup, incidentId: string, alertCount: number, corroboration: Request[]) {
  const get = (payload: Request) => responseData(reply(payload))
  const rule = data.ruleId ? map(get(ruleRequest(data.ruleId))) : {}
  const ruleId = positive(first(rule.ruleId, rule.rule_id, rule.id))
  const assetEntities = data.entities.filter(entity => entity.entity_type === 'asset')
  const byAsset = (entity: Value, name: string) => get(assetRequest(Number(entity.asset_id), name))
  const asset = assetEntities.map(entity => {
    const detail = map(byAsset(entity, 'get_soc_asset_by_asset_id'))
    const identified = positive(first(detail.assetId, detail.asset_id, detail.id)) === Number(entity.asset_id)
    const importance = map(byAsset(entity, 'get_soc_asset_importance'))
    return sparse({ entity_ref: entity.entity_ref, asset_id: entity.asset_id,
      hostname: identified ? text(first(detail.hostname, detail.hostName, detail.host_name, detail.name)) : undefined,
      ip: identified ? ip(first(detail.ip, detail.ipAddress, detail.ip_address)) : undefined,
      asset_criticality: importance.importance === 'unknown' ? undefined : importance.importance,
      asset_owner: identified ? text(first(detail.opsOwnerName, detail.ownerName)) : undefined,
      business_system: collection(byAsset(entity, 'get_soc_asset_biz_systems'), ['systems', 'bizSystems', 'items', 'records', 'data'])
        .slice(0, 20).map(row => pick(row, 'id name systemName bizSystemName importance')),
      exposure: identified ? first(detail.exposure, detail.internetExposed) : undefined,
      tags: identified ? unique([...list(json(detail.tagsJson)).filter(item => typeof item === 'string'), detail.assetType].filter(item => typeof item === 'string')).slice(0, 20) : undefined,
      maintenance_window: identified ? detail.maintenanceWindow : undefined,
      collectors: collection(byAsset(entity, 'get_ingest_devices_by_asset_by_asset_id'), ['devices', 'items', 'records', 'data'])
        .slice(0, 12).map(row => pick(row, 'deviceType deviceName enabled status')) })
  })
  const edr = data.entities.flatMap(entity => {
    const records = data.records.filter(row => row.entity === entity.entity_ref)
    if (!records.length) return []
    return [{ ...pick(entity, 'entity_ref entity_display asset_id'), activity_segments: [{
      scope: 'anchor_entity', entity_refs: [entity.entity_ref, ...(entity.entity_type === 'ip' ? ['ip:' + entity.value] : [])],
      ...activities(records),
    }] }]
  })
  const relatedHosts = asset.map(row => pick(row, 'asset_id hostname ip'))
  const topology = assetEntities.flatMap(entity => {
    const value = map(byAsset(entity, 'get_graph_enrich_topology_by_asset_id'))
    return collection(value, ['relations', 'edges', 'neighbors', 'items', 'records', 'data']).slice(0, 10).map(row =>
      ({ ...pick(row, 'type relation sourceIp destinationIp sourceHost destinationHost nodeType'), entity_ref: entity.entity_ref }))
  })
  const logins = new Map<string, Value>()
  for (const account of data.accounts) {
    const start = data.start - 604_800_000
    for (const row of collection(get(loginRequest(account.name, start, data.end)), ['items', 'records', 'sequence', 'data'])) {
      if (accountName(row) && accountName(row) !== account.name) continue
      const timestamp = epoch(first(row.tsEpochMs, row.timestamp_epoch_ms, row.timestamp))
      if (timestamp === undefined || timestamp < start || timestamp > data.end) continue
      const identity = sparse({ account: account.name, source_ip: ip(first(row.srcIp, row.source_ip)),
        destination_ip: ip(first(row.dstIp, row.destination_ip)), destination_host: text(first(row.dstHost, row.destination_host)),
        destination_port: first(row.dstPort, row.destination_port) })
      const key = JSON.stringify(identity)
      const prior = logins.get(key)
      logins.set(key, { ...identity, entity_refs: account.refs, first_seen_epoch_ms: Math.min(timestamp, prior?.first_seen_epoch_ms ?? timestamp),
        last_seen_epoch_ms: Math.max(timestamp, prior?.last_seen_epoch_ms ?? timestamp), occurrence_count: 1 + (prior?.occurrence_count ?? 0) })
    }
  }
  const firewall = data.pairs.flatMap(({ from, to, ports, refs }) =>
    collection(get(flowRequest(from, to, iso(data.start))), ['items', 'flows', 'records']).flatMap(row => {
      const source = first(row.srcIp, row.src_ip), destination = first(row.dstIp, row.dst_ip)
      const port = first(row.dstPort, row.dst_port)
      const start = first(row.firstSeenEpoch, row.firstSeen), end = first(row.lastSeenEpoch, row.lastSeen)
      const firstSeen = epoch(start ?? end), lastSeen = epoch(end ?? start)
      if ((source && source !== from) || (destination && destination !== to) ||
        (ports.length && !ports.includes(Number(port))) ||
        ((start !== undefined || end !== undefined) && (firstSeen === undefined || lastSeen === undefined ||
          lastSeen < firstSeen || lastSeen < data.start || firstSeen > data.end))) return []
      const pass = first(row.passCount, row.pass_count), block = first(row.blockCount, row.block_count)
      return [sparse({ source_ip: from, destination_ip: to, source_port: first(row.srcPort, row.src_port), destination_port: port,
        protocol: row.protocol, action: first(row.action, row.decision, pass > 0 && block > 0 ? 'mixed' : pass > 0 ? 'pass' : block > 0 ? 'block' : undefined),
        pass_count: pass, block_count: block, first_seen: start, last_seen: end, entity_refs: refs })]
    }).slice(0, 6))
  const alertRecords = data.records.filter(row => row.origin === 'contributing_alert')
  const probes = alertRecords.filter(row => row.from || row.to).map(row => sparse({ ...network(row), observed_at: typeof row.time === 'number' ? iso(row.time) : undefined,
    alert_id: row.alertId, source: row.source, techniques: row.techniques }))
  const pathHints = data.pairs.map(({ from, to, ports, refs }) => ({ src_ip: from, dst_ip: to, dst_ports: ports, entity_refs: refs,
    relation: '记录中共同出现的来源与目的端点', basis: '同一条已核对的告警或行为记录' }))
  const indicators = data.indicators.map(({ value, refs }) => {
    const outcomes = intent.map(disposition => {
      const result = get(intelRequest(value, disposition))
      const flags = [result, result?.hit, result?.matched, result?.exists, result?.found]
      return { disposition, result, hit: flags.includes(true) ? true : flags.includes(false) ? false : undefined }
    })
    const matches = outcomes.filter(row => row.hit === true).map(row => ({ disposition: row.disposition,
      data: row.result === true ? true : pick(row.result, 'hit matched exists found type value source name reason description severity score confidence') }))
    return sparse({ indicator_type: 'ip', value, entity_refs: refs,
      intel_hit: matches.length ? true : outcomes.every(row => row.hit === false) ? false : undefined,
      matches: matches.length ? matches : undefined })
  })
  const attempts = (queries: Request[], complete = (result: Value | undefined) => result?.status === 'success') =>
    queries.length ? queries.filter(query => complete(reply(query))).length / queries.length : 0
  const edrScore = (Math.min(1, alertRecords.length / Math.max(alertCount, 1)) +
    attempts(data.behavior, result => result?.result?.complete === true)) / 2
  const graphQueries = [...assetEntities.flatMap(entity => assetOps.filter(op => op.alias === 'graph').map(op => assetRequest(Number(entity.asset_id), op.name))),
    ...data.accounts.map(({ name }) => loginRequest(name, data.start - 604_800_000, data.end)),
    ...corroboration.filter(query => query.resource === 'ai_soc_graph')]
  const assetQueries = assetEntities.flatMap(entity => assetOps.filter(op => op.alias !== 'graph').map(op => assetRequest(Number(entity.asset_id), op.name)))
  const completeness = (edrScore * 0.30 + attempts(graphQueries) * 0.25 + attempts(assetQueries) * 0.15 +
    attempts(corroboration.filter(query => query.resource === 'ai_soc_correlate')) * 0.15)
  const evidence = { unified_event_id: incidentId, event_snapshot: {
    event_type: data.claimType, time_range: [iso(data.start), iso(data.end)], entities: data.entities,
    judgement_target: { claim_family: 'incident_declared_threat', claim_type: data.claimType, target_source: 'soc_incident',
      ...(data.ruleId ? { anchor_rule: { rule_id: data.ruleId,
        ...(ruleId === data.ruleId ? sparse({ name: first(rule.name, rule.ruleName), description: rule.description }) : {}) } } : {}) },
  }, enriched_context: { graph: { firewall_sessions: firewall, ids_probe_alerts: probes, path_hints: pathHints,
      related_hosts: relatedHosts, topology, login_sequence: [...logins.values()].slice(0, 100) },
    edr_detail: { assets: edr }, asset: { entities: asset }, threat_intel: { indicators }, history: { records: [] } },
  data_completeness: Math.round(completeness * 100) / 100 }
  const audit = { resolved_alerts: alertRecords.length, referenced_alerts: alertCount,
    event_search: data.behavior.map(query => ({ query: query.args, status: reply(query)?.result?.status ?? 'no_receipt' })),
    verdict_history: 'same_case_history_unavailable' }
  return { evidence, audit }
}
