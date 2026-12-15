import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { isDeepStrictEqual } from 'node:util'

type Value = Record<string, any>
export const factSources = ['graph', 'edr_detail', 'asset', 'threat_intel', 'history']
const verdicts = ['误报', '真实告警', '可疑']
const fields = ('unified_event_id verdict primary_claim secondary_findings confidence_score attack_stage technique technique_name verified_facts key_claims counter_evidence uncertainty_notes attack_chain_speculation rule_optimization_suggestions recommended_actions reasoning_summary').split(' ')
const forbidden = /172\.16\.138\.232|:18060|渗透攻击平台|penetration platform/i
const declaration = /研判目标|原始主张|事件主张|威胁事件声明|锚定规则|推理规则|规则命中|规则名称|规则描述|事件类型为/u
const internal = /(?<![A-Za-z0-9_])E\d+(?![A-Za-z0-9_]|-SEG-\d{3}(?![A-Za-z0-9_-]))/u
const guid = /(?<![\w-])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\w-])/giu
const literal = /[`"'“”‘’/\\]|命令|脚本|文件|路径|参数|进程|注册表|哈希|标识|编号|\b(?:cmdline|command|path|file|hash|id|url|uri)\b/iu
const explicit = new RegExp(`(?:内部实体|实体)\\s*[:：]?\\s*(${internal.source}(?:(?:\\s*[、,，]\\s*|\\s*(?:和|与|及)\\s*)${internal.source})*)`, 'dgu')
const nativeJoin = /[A-Za-z0-9_./\\:@-]/u
const object = (value: unknown): value is Value => !!value && typeof value === 'object' && !Array.isArray(value)
const rows = (value: unknown): Value[] => Array.isArray(value) ? value.filter(object) : []
const list = (value: unknown): any[] => Array.isArray(value) ? value : []
const withoutGuids = (value: string) => value.replace(guid, match => ' '.repeat(match.length))
const readable = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !internal.test(withoutGuids(value))
const unit = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1
const exact = (value: unknown, keys: string[]): value is Value =>
  object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

function requireRule(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export function resolveEvidence(root: unknown, field: unknown): unknown {
  if (typeof field !== 'string' || !/^[^.\[\]]+(?:\.[^.\[\]]+|\[\d+\])*$/.test(field)) return
  let current = root
  for (const [, key, offset] of field.matchAll(/([^.\[\]]+)|\[(\d+)\]/g)) {
    const part = offset ?? key
    if (!current || typeof current !== 'object' || (Array.isArray(current) ? !/^\d+$/.test(part) : offset !== undefined)) return
    const property = Array.isArray(current) ? Number(part) : part
    if (!Object.hasOwn(current, property)) return
    current = (current as Value)[property]
  }
  return current
}

export function verifyFrozen(snapshot: Value): Value {
  const raw = snapshot.files?.['five-source-output.json']
  requireRule(typeof raw === 'string' && createHash('sha256').update(raw).digest('hex') === snapshot.run?.input_sha256,
    '原取证快照的五源证据摘要无法核对，已保留 SOC 认领状态')
  const evidence = JSON.parse(raw)
  requireRule(object(evidence) && evidence.unified_event_id === snapshot.run.incident_id &&
    object(evidence.event_snapshot?.judgement_target) && object(evidence.enriched_context), '原取证快照的事件或冻结目标不符')
  return evidence
}

function observedEndpoints(evidence: Value) {
  const { asset, graph, edr_detail: edr } = evidence.enriched_context
  const identities: Value[] = []
  const ports = new Map<string, Set<number>>()
  const add = (value: Value) => {
    const endpoint: Value = {}
    for (const key of ['asset_id', 'host_name', 'ip']) {
      const item = value[key]
      if (typeof item === 'string' && item.trim()) endpoint[key] = item
      else if (key === 'asset_id' && Number.isSafeInteger(item) && item > 0) endpoint[key] = String(item)
    }
    if (endpoint.ip || endpoint.asset_id) identities.push(endpoint)
  }
  const port = (ip: unknown, value: unknown) => {
    if (typeof ip !== 'string' || !ip || !/^[1-9][0-9]{0,4}$/.test(String(value)) || Number(value) > 65535) return
    if (!ports.has(ip)) ports.set(ip, new Set())
    ports.get(ip)!.add(Number(value))
  }
  for (const entity of rows(evidence.event_snapshot.entities)) {
    const ips = [entity.ip, entity.entity_type === 'ip' && entity.value]
    const hosts = [entity.host_name || entity.hostname, entity.entity_type === 'hostname' && entity.value]
    for (const alias of rows(entity.aliases)) {
      if (alias.type === 'ip') ips.push(alias.value)
      if (alias.type === 'hostname') hosts.push(alias.value)
    }
    const ipValues = ips.filter(readable)
    const hostValues = hosts.filter(readable)
    for (const ip of ipValues.length ? ipValues : [undefined]) {
      for (const host_name of hostValues.length ? hostValues : [undefined]) add({ ip, host_name, asset_id: entity.asset_id })
    }
  }
  for (const row of [...rows(asset?.entities), ...rows(graph?.related_hosts)]) add({ ...row, host_name: row.host_name || row.hostname })
  for (const hint of rows(graph?.path_hints)) {
    for (const side of ['src', 'dst']) add({ ip: hint[side + '_ip'], asset_id: hint[side + '_asset_id'], host_name: hint[side + '_host'] })
    for (const value of list(hint.dst_ports)) port(hint.dst_ip, value)
  }
  const network = ['firewall_sessions', 'ids_probe_alerts', 'login_sequence'].flatMap(key => rows(graph?.[key]))
  for (const entity of [...rows(edr?.assets), ...rows(edr?.entities)]) {
    for (const segment of rows(entity.activity_segments)) network.push(...rows(segment.network_details))
  }
  for (const row of network) {
    for (const side of ['source', 'destination']) {
      const ip = row[side + '_ip']
      if (typeof ip === 'string' && ip) {
        add({ ip, host_name: row[side + '_host'] })
        port(ip, row[side + '_port'])
      }
    }
  }
  return { identities, ports }
}

export function observedTargetReferences(evidence: Value) {
  const { identities, ports } = observedEndpoints(evidence)
  const unique = new Map(identities.map(item => [JSON.stringify(item), item]))
  const result: Value[] = []
  for (const key of [...unique.keys()].sort()) {
    const identity = unique.get(key)!
    for (const port of [undefined, ...[...(ports.get(identity.ip) ?? [])].sort((a, b) => a - b)]) {
      result.push({ ref: `T${String(result.length + 1).padStart(3, '0')}`, ...identity, ...(port === undefined ? {} : { port }) })
      if (result.length === 100) return result
    }
  }
  return result
}

function edrLocation(evidence: Value, field: string) {
  const parts = /^(assets|entities)\[(\d+)\]\.activity_segments\[(\d+)\]\.(.+)$/
    .exec(field.replace(/\.(\d+)(?=\.|\[|$)/g, '[$1]'))
  if (!parts) return
  const [, collection, asset, offset, remainder] = parts
  const entity = evidence.enriched_context.edr_detail?.[collection]?.[Number(asset)]
  const segment = entity?.activity_segments?.[Number(offset)]
  if (object(entity) && object(segment)) return { entity, segment, remainder }
}

function primaryBehavior(evidence: Value, { source, field }: Value) {
  if (source !== 'edr_detail') return false
  const location = edrLocation(evidence, field)
  if (!location || !['anchor', 'linked', 'anchor_entity'].includes(location.segment.scope) ||
      !/^(process_activities|processes|file_operations|network_connections|network_details|authentication_activities|other_activities|other_events)(?=\.|\[|$)/.test(location.remainder)) return false
  const { entity } = location
  const { entities, judgement_target: { primary_entity: primary } } = evidence.event_snapshot
  const sameAsset = (value: unknown) => value !== undefined && value !== null && value !== '' &&
    entity.asset_id !== undefined && entity.asset_id !== null && entity.asset_id !== '' && String(value) === String(entity.asset_id)
  if (primary?.asset_id && entity.asset_id) return sameAsset(primary.asset_id)
  if (primary?.ip && rows(entity.activity_segments).some(segment => list(segment.entity_refs).includes(`ip:${primary.ip}`))) return true
  return rows(entities).some(anchor => anchor.role === 'anchor' &&
    ((entity.entity_ref && entity.entity_ref === anchor.entity_ref) || sameAsset(anchor.asset_id)))
}

function stableRelation(evidence: Value, { source, field }: Value) {
  if (source === 'graph') {
    const path = /^path_hints\[(\d+)\](?:\.|$)/.exec(field.replace(/\.(\d+)(?=\.|\[|$)/g, '[$1]'))
    const hint = path && evidence.enriched_context.graph?.path_hints?.[Number(path[1])]
    return hint?.relation && hint.basis
  }
  const location = source === 'edr_detail' ? edrLocation(evidence, field) : undefined
  return location?.segment.scope === 'linked' && location.remainder.startsWith('relation_basis') && location.segment.relation_basis
}

function normalizeEntities(output: Value, evidence: Value) {
  const displays = new Map<string, string | undefined>()
  for (const row of rows(evidence.event_snapshot.entities)) {
    if (/^E\d+$/.test(row.entity_ref)) displays.set(row.entity_ref,
      !displays.has(row.entity_ref) && readable(row.entity_display) ? row.entity_display : undefined)
  }
  const token = () => new RegExp(internal.source, 'gu')
  const expand = (parent: Value, key: string, field = key) => {
    const value = parent[key]
    if (typeof value !== 'string') return
    const text = withoutGuids(value)
    if (!internal.test(text)) return
    const allowed = new Set([...text.matchAll(explicit)].flatMap(item =>
      [...item[1].matchAll(token())].map(ref => item.indices![1]![0] + ref.index)))
    requireRule(!literal.test(value), `${field} 包含无法确定的内部实体引用`)
    parent[key] = value.replace(token(), (ref, offset) => {
      if (text[offset] !== 'E') return ref
      requireRule(allowed.has(offset) && !nativeJoin.test(value[offset - 1] ?? '') && !nativeJoin.test(value[offset + ref.length] ?? '') && displays.get(ref),
        `${field} 包含无法确定的内部实体引用`)
      return displays.get(ref)!
    })
  }
  const expandRows = (parent: Value, name: string, keys: string[]) => rows(parent[name]).forEach((row, index) => {
    for (const key of keys) expand(row, key, `${name}[${index}].${key}`)
  })
  for (const key of ['reasoning_summary', 'uncertainty_notes']) expand(output, key)
  for (const [name, keys] of Object.entries({ verified_facts: ['fact'], key_claims: ['claim'], counter_evidence: ['claim', 'fact'],
    recommended_actions: ['action', 'reason'] })) expandRows(output, name, keys)
  if (object(output.secondary_findings)) for (const key of ['type', 'description']) expand(output.secondary_findings, key, `secondary_findings.${key}`)
  if (object(output.attack_chain_speculation)) {
    const chain = output.attack_chain_speculation
    expand(chain, 'current_stage')
    expandRows(chain, 'observed_path', ['description'])
    expandRows(chain, 'possible_next_steps', ['description'])
  }
}

function declares(value: string, snapshot: Value, target: Value) {
  return declaration.test(value) || [snapshot.event_type, target.claim_type, target.anchor_rule?.name, target.anchor_rule?.description]
    .some(term => typeof term === 'string' && term.trim().length >= 4 && value.toLowerCase().includes(term.trim().toLowerCase()))
}

function normalizeAuthFact(fact: Value, evidence: Value, field: string) {
  if (fact.source !== 'edr_detail' || /[\r\n]/.test(fact.fact)) return
  const match = /^(同一\s*EDR\s*活动片段中记录了来自\s*([0-9A-Fa-f:.]+)\s*的认证活动)[，,]\s*事件类型为\s*([A-Z][A-Z0-9_]*)[，,]\s*(会话\s*ID\s*为\s*(\{[0-9A-Fa-f-]{36}\}|[A-Za-z0-9_-]{8,128})[。.]?)$/u.exec(fact.fact)
  if (!match || !isIP(match[2]) || declares(match[3], evidence.event_snapshot, evidence.event_snapshot.judgement_target)) return
  const segments: Value[] = []
  for (const collection of ['entities', 'assets']) {
    list(evidence.enriched_context.edr_detail?.[collection]).forEach((entity, i) => {
      list(entity?.activity_segments).forEach((segment, j) => {
        if (primaryBehavior(evidence, { source: 'edr_detail', field: `${collection}[${i}].activity_segments[${j}].authentication_activities` })) segments.push(segment)
      })
    })
  }
  requireRule(segments.length === 1, `${field} 的认证分类缺少唯一主实体活动段`)
  requireRule(rows(segments[0].authentication_activities).filter(row =>
    row.source_ip === match[2] && row.event_type === match[3] && row.session_id === match[5]).length === 1,
    `${field} 的认证分类缺少唯一同一条记录`)
  fact.fact = match[1] + '，' + match[4]
}

function validateSecondary(secondary: Value, verdict: string, references: Value[], claims: Value[], verify: (ref: Value, field: string, keys: string[]) => void) {
  const label = 'secondary_findings'
  requireRule(verdict === '真实告警', `${label} 只适用于真实告警；其他结论请省略该项`)
  requireRule(exact(secondary, ['type', 'description']) && readable(secondary.type) && readable(secondary.description),
    `${label} 的类型或说明无效；请写具体行为和判断依据`)
  requireRule(references.length, `${label} 缺少直接支持该发现的证据编号；请填写 secondary.evidence_refs`)
  for (const ref of references) {
    verify(ref, label, ['source', 'field', 'value'])
    requireRule(nonempty(ref.value) && !ref.field.split(/[.\[\]]+/u).some((key: string) => declarationKeys.test(key)),
      `${label} 的引用必须是非空观察证据，不能只引用规则、分类或结论字段`)
  }
  requireRule(claims.some(claim => references.every(ref => claim.evidence.some((cited: Value) =>
    cited.source === ref.source && cited.field === ref.field))),
  `${label} 的证据未对应同一条支持主张；请在描述该发现的 claims 项中引用这些编号`)
  requireRule(references.some(ref => ['graph', 'edr_detail', 'threat_intel'].includes(ref.source)),
    `${label} 自身的引用缺少关联图、终端明细或威胁情报证据`)
}

export function validateJudgement(input: Value, evidence: Value, secondaryEvidence: Value[] = []) {
  const output = structuredClone(input)
  const snapshot = evidence.event_snapshot
  const target = snapshot.judgement_target
  requireRule(exact(output, fields), '研判结论字段与合同不符')
  const { verdict, confidence_score: score, primary_claim: primary, secondary_findings: secondary } = output
  requireRule(output.unified_event_id === evidence.unified_event_id && verdicts.includes(verdict), '研判事件身份或结论不符')
  requireRule(unit(score) && !forbidden.test(JSON.stringify(output)), '置信度或内容来源不符')
  requireRule(exact(primary, ['type', 'result']) && readable(target.claim_type) && primary.type === target.claim_type &&
    ['支持', '反驳', '证据不足'].includes(primary.result) && (primary.result !== '支持' || verdict === '真实告警'), 'primary_claim 与冻结目标或结论不符')
  normalizeEntities(output, evidence)
  const { verified_facts: facts, key_claims: claims, counter_evidence: counter,
    attack_chain_speculation: chain, recommended_actions: actions } = output
  requireRule(Array.isArray(facts) && facts.length <= 8, 'verified_facts 必须是最多八项的数组')
  const factIds = new Set()
  for (const [i, fact] of facts.entries()) {
    const field = `verified_facts[${i}]`
    requireRule(exact(fact, ['id', 'fact', 'source']) && /^F\d{2,}$/.test(fact.id) && !factIds.has(fact.id) &&
      factSources.includes(fact.source) && readable(fact.fact), `${field} 的编号、来源或正文无效`)
    normalizeAuthFact(fact, evidence, field)
    requireRule(!declares(fact.fact, snapshot, target), `${field} 将事件或规则声明当成已验证事实`)
    factIds.add(fact.id)
  }
  const verify = (ref: Value, field: string, keys: string[]) => {
    requireRule(exact(ref, keys) && factSources.includes(ref.source), `${field} 的五源引用无效`)
    const observed = resolveEvidence(evidence.enriched_context[ref.source], ref.field)
    requireRule(observed !== undefined && observed !== null && observed !== '' &&
      (typeof observed !== 'object' || Object.keys(observed).length > 0) && isDeepStrictEqual(observed, ref.value),
      `${field} 的原值无法与本案冻结证据核对`)
  }
  requireRule(Array.isArray(claims), 'key_claims 必须是数组')
  const supporting: Value[] = []
  for (const [i, claim] of claims.entries()) {
    const field = `key_claims[${i}]`
    requireRule(exact(claim, ['claim', 'result', 'weight', 'evidence']) && readable(claim.claim) && claim.result === '支持' &&
      unit(claim.weight) && Array.isArray(claim.evidence) && claim.evidence.length, `${field} 缺少有效的支持证据或判断`)
    for (const ref of claim.evidence) verify(ref, field, ['source', 'field', 'value'])
    supporting.push(...claim.evidence)
  }
  if (secondary !== null) validateSecondary(secondary, verdict, secondaryEvidence, claims, verify)
  if (primary.result === '支持') {
    requireRule(supporting.some(ref => primaryBehavior(evidence, ref)), 'key_claims 缺少主实体锚点或关联活动段的行为证据')
    requireRule(target.claim_family !== 'entity_relation' || supporting.some(ref => stableRelation(evidence, ref)), 'key_claims 缺少具有稳定依据的实体关系证据')
  }
  requireRule(verdict !== '真实告警' || primary.result === '支持' || secondary !== null, '真实告警需要支持的原主张或独立次要发现。若两者均缺，请按同案证据在 decision 中将结论及摘要改为可疑或误报，并说明证据缺口')
  requireRule(exact(chain, ['current_stage', 'observed_path', 'possible_next_steps', 'supporting_evidence']) &&
    Array.isArray(chain.observed_path) && Array.isArray(chain.supporting_evidence), 'observed_path 结构不符合合同')
  requireRule(verdict === '误报' ? !chain.observed_path.length : chain.observed_path.length, 'observed_path 与研判结论不符')
  for (const [i, node] of chain.observed_path.entries()) {
    requireRule(exact(node, ['description', 'fact_refs']) && readable(node.description) && Array.isArray(node.fact_refs) &&
      node.fact_refs.length && node.fact_refs.every(ref => factIds.has(ref)), `observed_path[${i}] 缺少本案已验证的事实`)
  }
  requireRule(chain.supporting_evidence.every(ref => factIds.has(ref)), 'observed_path 引用了未核实的事实')
  const next = chain.possible_next_steps
  requireRule(Array.isArray(next) && (verdict === '真实告警' ? next.length >= 1 && next.length <= 3 : !next.length) &&
    next.every(step => exact(step, ['technique', 'technique_name', 'description']) && Object.values(step).every(readable)), 'possible_next_steps 与研判结论不符')
  requireRule(Array.isArray(counter), 'counter_evidence 必须是数组')
  for (const [i, ref] of counter.entries()) {
    const field = `counter_evidence[${i}]`
    verify(ref, field, ['claim', 'fact', 'source', 'field', 'value'])
    requireRule(readable(ref.claim) && readable(ref.fact), `${field} 缺少正文`)
  }
  requireRule(readable(output.reasoning_summary) && (output.uncertainty_notes === null || readable(output.uncertainty_notes)), '研判摘要或不确定性说明无效')
  requireRule(verdict !== '误报' || (score >= 0.6 && !(typeof evidence.data_completeness === 'number' && evidence.data_completeness < 1)) ||
    output.uncertainty_notes !== null, '置信度偏低或取证不全，误报结论需要说明不确定性')
  requireRule(Array.isArray(output.rule_optimization_suggestions) && !output.rule_optimization_suggestions.length, '基础校验只接受空规则建议')
  requireRule(Array.isArray(actions) && actions.length <= 2, 'recommended_actions 最多两项')
  const { identities, ports } = observedEndpoints(evidence)
  const warnings: string[] = []
  for (const [i, action] of actions.entries()) {
    const field = `recommended_actions[${i}]`
    requireRule(object(action) && readable(action.action) && readable(action.reason) && object(action.target), `${field} 缺少正文或处置目标`)
    const { port, ...endpoint } = action.target
    requireRule((readable(endpoint.ip) || readable(endpoint.asset_id)) && Object.entries(endpoint).every(([key, value]) =>
      ['host_name', 'ip', 'asset_id'].includes(key) && readable(value)) &&
      identities.some(identity => Object.entries(endpoint).every(([key, value]) => key === 'host_name'
        ? String(identity[key] ?? '').toLowerCase() === String(value).toLowerCase() : identity[key] === value) &&
        (port === undefined || ports.get(identity.ip)?.has(port))), `${field} 未在本案冻结证据中观察到同一目标和端口`)
    if (typeof action.priority === 'string' && action.priority && !['P1', 'P2', 'P3'].includes(action.priority)) warnings.push(`${field} 的优先级无效`)
  }
  return { result: output, validation: { status: warnings.length ? 'passed_with_warnings' : 'passed', warnings } }
}

const declarationKeys = /^(?:ruleid|rule_id|rule_ids|rulename|rule_name|ruletype|rule_type|event_type|eventtype|claim_type|verdict|confidence_score|data_completeness|classification|attack_stage|technique|technique_name)$/iu
const suggestionKey = (value: string) => value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase().replace(/[。；;！!]+$/u, '')
const placeholders = new Set(['暂无建议', '无建议', '没有建议', '没有优化建议', '暂无优化建议', '取证失败', '无法优化',
  '无法生成建议', '待确认', '提高准确率', '结合上下文', '增加白名单', '优化规则'])
const nonempty = (value: unknown) => value !== null && value !== undefined &&
  (typeof value === 'string' ? !!value.trim() : typeof value === 'object' ? Object.keys(value).length !== 0 : true)

export function ruleSuggestions(snapshot: Value, outcome: Value, evidence: Value, result: Value) {
  const input = outcome.suggestions
  if (!input) return
  const rawManifest = snapshot.files?.['manifest.json']
  let manifest
  try { if (typeof rawManifest === 'string') manifest = JSON.parse(rawManifest) } catch {}
  if (!unit(snapshot.threshold) || !(result.confidence_score < snapshot.threshold) ||
      manifest?.route !== 'five_source' || manifest.incident_id !== evidence.unified_event_id ||
      (manifest.five_source_file != null && manifest.five_source_file !== 'five-source-output.json') ||
      !factSources.every(source => Object.hasOwn(evidence.enriched_context, source))) {
    return { status: 'rejected', reason: 'rule_gate_closed' }
  }
  const { items, no_suggestion_reason: reason } = input
  if (!Array.isArray(items) || items.length > 2 || input.incident_id !== evidence.unified_event_id) {
    return { status: 'rejected', code: 'INVALID_ENVELOPE' }
  }
  if (!items.length) {
    if (!['data_insufficient', 'no_rule_issue', 'no_safe_adjustment'].includes(reason?.kind) || !readable(reason?.detail) ||
        !/[\u3400-\u9fff]/u.test(reason.detail) || new Set([...placeholders, '数据不足', '无问题', '没有合理改法']).has(suggestionKey(reason.detail))) {
      return { status: 'rejected', code: 'MISSING_SPECIFIC_EMPTY_REASON' }
    }
  } else if (reason != null) return { status: 'rejected', code: 'UNEXPECTED_NONEMPTY_REASON' }
  const accepted: number[] = [], rejected: number[] = []
  const directions = new Set<string>()
  const registry = new Map<string, Value>(rows(snapshot.references).map(ref => [ref.ref, ref]))
  const validRef = (ref: string) => {
    const registered = registry.get(ref)
    const field = registered?.field
    return registered && factSources.includes(registered.source) && typeof field === 'string' &&
      !field.split(/[.\[\]]+/u).some(key => declarationKeys.test(key)) &&
      nonempty(resolveEvidence(evidence.enriched_context[registered.source], field))
  }
  for (const [index, row] of items.entries()) {
    if (!exact(row, ['rule_level', 'suggestion', 'impact_scope', 'evidence_refs']) ||
        !['检测规则', '关联规则'].includes(row.rule_level) ||
        ![row.suggestion, row.impact_scope].every(text => readable(text) && !placeholders.has(suggestionKey(text))) ||
        directions.has(suggestionKey(row.suggestion)) ||
        !Array.isArray(row.evidence_refs) || !row.evidence_refs.length || new Set(row.evidence_refs).size !== row.evidence_refs.length ||
        !row.evidence_refs.every(validRef)) {
      rejected.push(index)
      continue
    }
    accepted.push(index)
    directions.add(suggestionKey(row.suggestion))
    const { evidence_refs: _privateRefs, ...publicFields } = row
    result.rule_optimization_suggestions.push(publicFields)
  }
  if (items.length && !accepted.length) return { status: 'rejected', code: 'ALL_ITEMS_REJECTED' }
  return { scope: 'natural_language_suggestions', status: rejected.length ? 'partial' : 'pass',
    candidate_count: items.length, accepted_count: accepted.length, rejected_count: rejected.length,
    accepted_item_indices: accepted, rejected_item_indices: rejected,
    public_fields: ['rule_level', 'suggestion', 'impact_scope'], values_preserved: true,
    semantic_review: 'requires_case_evidence_review_not_fully_automated' }
}
