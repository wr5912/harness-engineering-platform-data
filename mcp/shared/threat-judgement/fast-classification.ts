import { BlockList, isIP } from 'node:net'
import { domainToASCII } from 'node:url'

type Value = Record<string, any>
const directFields: Record<string, [string, string?]> = {
  sourceIp: ['IP', 'SRC_IP'], source_ip: ['IP', 'SRC_IP'], attackerIp: ['IP', 'SRC_IP'],
  targetIp: ['IP', 'DEST_IP'], destination_ip: ['IP', 'DEST_IP'], destinationIp: ['IP', 'DEST_IP'],
  affectedAssetId: ['ASSET_ID', 'ASSET_ID'], affected_asset_id: ['ASSET_ID', 'ASSET_ID'],
  domain: ['DOMAIN'], url: ['URL'], file_hash: ['HASH'], sha256: ['HASH'], md5: ['HASH'],
}
const aliases: Record<string, string> = {
  IP_ADDRESS: 'IP', IP: 'IP', DOMAIN: 'DOMAIN', DOMAIN_NAME: 'DOMAIN', URL: 'URL', HASH: 'HASH',
  FILE_HASH: 'HASH', ASSET: 'ASSET_ID', USER: 'USERNAME',
}
const types = new Map([[2, 'IP'], [6, 'URL'], [8, 'HASH']])
const observableFields: Record<string, string> = {
  ip: 'IP', domain: 'DOMAIN', url: 'URL', url_string: 'URL', md5: 'HASH', sha1: 'HASH', sha256: 'HASH', sha512: 'HASH',
}
const roleKinds = ['SRC_IP', 'DEST_IP', 'IP_CIDR']
const children = new Set(['file', 'process', 'actor', 'http_request', 'dns', 'query'])
const first = (...values: any[]) => values.find(value => value !== null && value !== undefined && value !== '')
const object = (value: unknown): Value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const array = (value: unknown): any[] => Array.isArray(value) ? value : []
function parse(value: unknown) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export const intelPageSize = 200

export function alertIds(incident: Value) {
  const raw = parse(first(incident.contributingAlertsJson, incident.contributing_alerts_json,
    incident.contributingAlerts, incident.contributing_alerts))
  const rows = Array.isArray(raw) ? raw : array(first(object(raw).items, object(raw).alerts))
  return [...new Set(rows.map(row => {
    const nested = object(row)
    return row && typeof row === 'object' ? first(nested.alertId, nested.alert_id, nested.id) : row
  }).filter(row => typeof row === 'string' && !!row || Number.isSafeInteger(row)).map(String))]
}

function ip(value: string): string {
  const kind = isIP(value)
  if (!kind) throw new Error('无效的名单 IP')
  if (kind === 4) return value
  const [address, scope] = value.split('%')
  return new URL(`http://[${address}]/`).hostname.slice(1, -1) + (scope ? '%' + scope : '')
}

function normalize(kind: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('名单值为空')
  const input = value.trim()
  switch (kind) {
    case 'IP': return ip(input)
    case 'DOMAIN': {
      if (/[#/:?@\\\s%]/u.test(input)) throw new Error('无效的名单域名')
      const domain = domainToASCII(input.replace(/\.+$/, '')).toLowerCase()
      if (domain.length > 253 || !domain.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))) {
        throw new Error('无效的名单域名')
      }
      return domain
    }
    case 'URL': {
      const parts = /^(https?):\/\/(\[[^\]]+\]|[^/:?#@\\]+)(?::([0-9]+))?([/?#].*)?$/iu.exec(input)
      if (!parts || parts[3] && Number(parts[3]) > 65535) throw new Error('无效的名单 URL')
      const host = parts[2].startsWith('[') ? `[${ip(parts[2].slice(1, -1))}]`
        : isIP(parts[2]) ? ip(parts[2]) : normalize('DOMAIN', parts[2])
      const path = (parts[4] ?? '').replace(/#$/, '').replace(/\?(?=#|$)/u, '')
      return `${parts[1].toLowerCase()}://${host}${parts[3] ? ':' + Number(parts[3]) : ''}${path}`
    }
    case 'HASH':
      if (/^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})$/iu.test(input)) return input.toLowerCase()
      throw new Error('无效的名单哈希')
    case 'ASSET_ID':
    case 'USERNAME': return input
    default: throw new Error('名单类型不受支持')
  }
}

type Indicator = { kind: string; value: string; ref: string; role?: string; rule?: unknown }

function indicators(incident: Value, alerts: Value[]) {
  const rows: Indicator[] = []
  for (const [index, record] of [incident, ...alerts].entries()) {
    const ref = index ? `alerts[${index - 1}](${record.alert_id ?? record.id ?? ''})` : 'incident'
    const rule = index ? record.rule_id ?? record.ruleId : undefined
    function add(kind: string, input: any, path: string, role?: string, scope = rule) {
      if (input !== undefined && input !== null && input !== '') {
        rows.push({ kind, value: normalize(kind, String(input)), ref: path, role, rule: scope })
      }
    }
    for (const [field, [kind, role]] of Object.entries(directFields)) add(kind, record[field], `${ref}.${field}`, role)
    const ocsf = object(parse(record.ocsf))
    const observables = [
      ...array(parse(record.entitiesJson ?? record.entities_json ?? record.entities)),
      ...array(parse(record.observables)), ...array(parse(ocsf.observables)),
    ]
    for (const { type, entityType, iocType, type_id, field, name, value, iocValue, ip, assetId } of observables.map(object)) {
      const alias = String(type ?? entityType ?? iocType ?? '').toUpperCase()
      const leaf = String(field ?? name ?? '').split('.').at(-1)!
      const kind = (Object.hasOwn(aliases, alias) ? aliases[alias] : undefined) ?? types.get(type_id) ??
        (Object.hasOwn(observableFields, leaf) ? observableFields[leaf] : undefined)
      if (kind) add(kind, value ?? iocValue ?? ip ?? assetId, ref)
    }
    const evidenceRows = array(parse(ocsf.evidences)).filter(row => row && typeof row === 'object' && !Array.isArray(row))
    if (index) {
      const alertOcsf = object(record.ocsf)
      const evidence = object(array(alertOcsf.evidences).find(row => Object.keys(object(row)).length))
      const raw = object(object(record.triggering_event).raw)
      const embedded = object(parse(alertOcsf.raw_data))
      const win = object(first(embedded.data?.win?.eventdata, raw.data?.win?.eventdata, embedded.win?.eventdata))
      const normalizedRule = first(record.rule_id, raw.rule_id, evidence.data?.rule_id) ?? null
      add('IP', first(record.source_ip, object(first(evidence.src_endpoint, alertOcsf.src_endpoint)).ip, raw.src_ip), ref, 'SRC_IP', normalizedRule)
      add('IP', first(record.destination_ip, object(first(evidence.dst_endpoint, alertOcsf.dst_endpoint)).ip, raw.host, win.destinationIp), ref, 'DEST_IP', normalizedRule)
      add('ASSET_ID', first(record.affected_asset_id, alertOcsf.device?.asset?.uid, embedded.asset_id), ref, 'ASSET_ID', normalizedRule)
      add('IP', alertOcsf.device?.ip, `${ref}.ocsf.device.ip`)
      const actor = object(evidence.actor)
      const process = Object.keys(object(actor.process)).length ? actor.process : object(alertOcsf.process)
      const user = object(first(process.user, actor.user))
      add('USERNAME', first(user.name, user.uid, win.user, embedded.edr?.process_user), ref, 'USERNAME')
      for (const data of [object(parse(object(parse(record.triggering_event)).raw)), embedded]) {
        const win = object(data.data?.win ?? data.win)
        if (typeof win.eventdata?.hashes !== 'string') continue
        for (const pair of win.eventdata.hashes.split(',')) {
          const hash = /^\s*(?:MD5|SHA1|SHA256|SHA512)=(.*)$/iu.exec(pair)
          if (hash) add('HASH', hash[1], ref)
        }
      }
    }
    const nodes: Array<[Value, string]> = [[ocsf, `${ref}.ocsf`],
      ...evidenceRows.map((row, index): [Value, string] => [row, `${ref}.ocsf.evidences[${index}]`])]
    function walk(node: Value, path: string) {
      for (const [key, value] of Object.entries(node)) {
        const child = `${path}.${key}`
        if (key === 'hashes' || key === 'hash') {
          for (const [index, hash] of (Array.isArray(value) ? value : [value]).entries()) {
            add('HASH', hash && typeof hash === 'object' ? hash.value : hash, `${child}[${index}]`)
          }
        } else if (key === 'url') add('URL', value && typeof value === 'object' ? value.url_string : value, child)
        else if (key === 'domain') add('DOMAIN', value, child)
        else if (children.has(key)) walk(object(value), child)
      }
    }
    for (const [node, path] of nodes) {
      for (const [endpoint, role] of [['src_endpoint', 'SRC_IP'], ['dst_endpoint', 'DEST_IP']]) {
        add('IP', node[endpoint]?.ip, `${path}.${endpoint}.ip`, role)
        add('DOMAIN', node[endpoint]?.domain, `${path}.${endpoint}.domain`)
      }
      walk(node, path)
    }
  }
  return rows
}

function cidr(value: string) {
  const [address, prefix, extra] = String(value).split('/')
  const family = isIP(address)
  const length = prefix === undefined ? family === 4 ? 32 : 128 : Number(prefix)
  if (!family || extra !== undefined || prefix !== undefined && !/^\d+$/u.test(prefix)) throw new Error('无效的名单网段')
  const type = family === 4 ? 'ipv4' : 'ipv6'
  const block = new BlockList()
  block.addSubnet(address, length, type)
  return (input: string) => isIP(input) === family && block.check(input, type)
}

export function classifyFast(incident: Value, alerts: Value[], whitelist: Value[], intel: Value[], queriedAt: string) {
  const matches: Value[] = []
  try {
    const observed = indicators(incident, alerts)
    for (const [base, list] of [['alert_whitelist', whitelist], ['intel', intel]] as const) {
      for (const row of list) {
        if (row?.enabled === false || row?.enabled === 0) continue
        if (row?.enabled !== true && row?.enabled !== 1) return
        const expiry = base === 'intel' ? row.validUntil : row.expiresAt
        if (expiry) {
          const time = String(expiry)
          // SOC 名单未标时区的时间按现行上海时区解释。
          const end = Date.parse(time + (/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(time) ? '' : '+08:00'))
          if (!Number.isFinite(end)) return
          if (end <= Date.parse(queriedAt)) continue
        }
        const source = base === 'alert_whitelist' ? base : row.disposition === 'BLACKLIST' ? 'intel_blacklist'
          : row.disposition === 'WHITELIST' ? 'intel_whitelist' : undefined
        if (!source && row.disposition === 'INDICATOR') continue
        const entry = row.whitelistId || row.id
        const scope = row.scopeRuleIds || []
        if (!source || entry === undefined || entry === null || !Array.isArray(scope)) return
        const kind = base === 'intel' ? row.iocType : row.type
        const raw = base === 'intel' ? row.iocValue : row.value
        const expected = roleKinds.includes(kind) ? 'IP' : kind
        const check = kind === 'IP_CIDR' ? cidr(raw) : ((target: string) => (value: string) => value === target)(normalize(expected, raw))
        const scopedTo = new Set(scope.map(String))
        const hits = new Map<string, Set<string>>()
        for (const item of observed) {
          if (item.kind !== expected || scopedTo.size && !scopedTo.has(String(item.rule)) ||
              base === 'alert_whitelist' && roleKinds.includes(kind) && item.role !== (kind === 'IP_CIDR' ? 'SRC_IP' : kind) ||
              !check(item.value)) continue
          const refs = hits.get(item.value) ?? new Set<string>()
          refs.add(item.ref)
          hits.set(item.value, refs)
        }
        for (const [entity_value, refs] of hits) matches.push({ source, entry_id: String(entry), entity_value,
          evidence_refs: [...refs].sort(), list_version: null, queried_at: queriedAt })
      }
    }
  } catch {
    return
  }
  const sides = new Set(matches.map(row => row.source === 'intel_blacklist'))
  if (sides.size === 1) return { verdict: sides.has(true) ? '真实告警' : '误报', matches }
}

export async function completeIntel(page: (num: number) => Promise<unknown>) {
  const rows: Value[] = [], ids = new Set<string>()
  let expected: number | undefined
  for (let num = 1; num <= 100; ++num) {
    const { total, rows: batch } = object(await page(num))
    if (!Number.isSafeInteger(total) || total < 0 || expected !== undefined && expected !== total || !Array.isArray(batch)) return
    expected = total
    for (const row of batch) {
      if (!row || row.id === undefined || row.id === null || ids.has(String(row.id))) return
      ids.add(String(row.id))
      rows.push(row)
    }
    if (rows.length === total) return rows
    if (!batch.length || rows.length > total) return
  }
}
