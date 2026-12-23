import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { injectJsonData } from './business-html.mjs'

const faultReportSource = 'business:security-operations-expert'
export const FAULT_REPORT_TEMPLATE_PATH = 'agents/security-operations-expert/dsh/workspace/.agents/skills/fault-analysis/assets/fault-diagnosis.html'
const rendererScript = /<script data-fault-renderer>([\s\S]*?)<\/script>/u
const runtimeScript = /<script data-fault-runtime>([\s\S]*?)<\/script>/u
const records = value => Array.isArray(value)
  ? value.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
  : []
const hash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding)
const secretKey = /password|passwd|token|api.?key|secret|private.?key|credential|authorization|cookie/i
// 保留现有排故报告投影字段，使迁移后的报告仍读取相同的业务和来源信息。
const fields = new Set(`
  observation_window source_query_window outside_window undated_count asset_sources firstSeen lastSeen updateTime
  kind status executionStatus execution_status completeness result_status conclusion business_conclusion
  business_status businessStatus run_id runId id node_id nodeId path check title name label description
  message reason error summary recommendation recommendations next_check recovery terminal
  active_checks_executed executed completed response_verified source_timezone recorded_at observed_at
  received_at started_at finished_at completed_at checked_at generated_at generatedAt frozen_at from to
  timestamp timeBasis evaluatedAt observedAt receivedAt validUntil expiresAt validity supportsOnline
  reasonCode type source connections connection_fingerprints graphConnection version publishedVersion
  report_id reportId source_sha256 snapshot_sha256 projection_sha256 content_sha256 templateId
  templateName templateVersion template_id template_name template_version reportTime report_time checkedAt
  checkTime check_time baselineType reportType reportSubject subject reportVersion baselineTemplateId
  baselineTemplateName baselineTemplateVersion baselineReportId template release_version items item_count
  count total totalGroups totalAlerts totalMembers affectedAssets findings vulnerabilities severity cve
  cveId riskLevel result normal abnormal unknown not_applicable failed partial incomplete unavailable
  observed unknown_count failed_count not_checked coverage passed_count failed_count checked_count
  unchecked_count not_applicable_count missing_report_count scope requested checks counts facts
  stateEvidence signals sourceEvidence input target asset observer assetId asset_id assetRef hostAssetId
  hostname asset_name assetName ip primary_ip srcIp dstIp sourceIp targetIp address vid uniqueKey
  assetType status source_id source_session_id parent_session_id user_message_id endpoint protocol port
  mode ruleId rule_id ruleName rule_name connectionId layerId networkTier deptId assetIds ips cidrs
  assetTypes layerIds networkTiers deptIds all online onlineBasis onlineWindowMinutes
  heartbeatWindowSeconds lastSeenAt lastProbeAt probeState current state applicable applicable_count
  passed failed normalCount abnormalCount unknownCount notApplicableCount failedCount totalCount
  coverageCount collection_count intakeMode collectionState collectionStatus collectionBindings
  collectionConfigs hasCollectionBinding groups modelId deviceId response observation response_status
  management_status binding_count plugins metrics ownershipVerified consistency addressIdentity
  execution_point services service raw_receipt_refs receipt_id run_id node_id operation operationId
  capability capability_version capabilityVersion observerAssetId targetAssetId sourceAssetId model
  evidence notes gaps resultGap sourceRef source_ref evidence_ref evidence_refs reference references
  reference_id original_ref snapshot_id snapshotId receipt_ref report_ref source_uri sourceUri authority
  identity source_type source_kind event_id issue_id impact priority owner assigned_to reviewed_at
  reviewed_by review review_status manual_review symptoms symptom symptom_id symptoms_count
  additional_anomalies additional_anomaly_count located_count partially_located_count pending_count
  recovery_passed_count diagnosis_count location_status recovery_status causes cause_id causeId hypotheses
  hypothesis support refutation supporting refuting conditions condition_groups conditionGroups
  conjunction logic field field_name fieldName operator expected actual expected_value actual_value value
  value_type valueType expected_type actual_type outcome explanation matched supported contradicted
  conflict cause status_label business_path businessPath business_paths path_nodes pathNodes nodes edges
  links path_scope receipt_ids collection_direction observer candidate_path sections steps fromPort toPort chains fault_chains faultChains correlations common_causes commonCauses topology dispositions
  disposition recovery_records recoveryRecords verifications verification actions action action_status
  advice suggestions records environment details_count normalized_status executionPoint code sourceTime
  source_time sourceTimeZone response_time observed_time execution_time report_generated_at blocked
  complete unverified skipped not_executed available execution_records process audit evidence_count
  evidenceCount asset_count assetCount evidence_until_utc receipt_hash_scope source_snapshot_sha256
  status_summary result_complete first_seen last_seen original_timezone raw_status rendered_at reviewed
  publication_version template_version snapshot_version releaseVersion business_result reported_state
  exact_matches member_count memberCount complete source_observations source_time_evidence
  groupMemberResponses located partially_located pending_verification support_conditions rebuttal
  rebuttal_conditions acceptance_records source_appendix report run readiness passFlag notCheckedReason
  templateScopeMatched applicableCount coverageReason itemId applicabilityReason conditionError
  consistency observations record vulnerabilityId sourceAssetIds sources errors ruleType via reachable
  verdict natApplied viaSrcIp viaDstIp routeOnlyPath policy hops policy_error path_observed_at
  policy_observed_at rules_frozen_at report_path saved_path unknownEvidence inconclusive
  active_probes_executed activeProbes unavailable successNoMatch endpoint_verification provider unified_conclusion conclusionVersion
  currentStatus currentStatusCode impactLevel basis businessCritical durationHours confirmedImpact note
  incidentSummary impactScope rootCause statusCode supportingFacts contradictingFacts
  primaryRecommendation followupRecommendations escalation required conditions trigger
  recommendationLifecycle stopStatus failed notExecuted noData partialFailures stopStatusCode
  verificationMethod evidenceRefs partialFailures sideChannelPolicy corroboration platformOnly
  recommendationId category completionCriteria stateLabel prerequisites authorization risk objects
  boundary text factId actionStatus evidenceStatus observedAt rawReceiptRefs
  interface ifIndex acl direction vlan usage applicability applied history_window analysis_scope path_relation configured_verdict observed_rule_id
  interface_name if_index predicate evidence_id binding_conflict observation_conflict exit_reason exit_event_id rejected
  service_observation listener evidence_ids returnObservations match observerIp dstPort srcPort eventTimeMs
`.trim().split(/\s+/u))
const checkNames = new Set(['status', 'baseline', 'vulnerabilities', 'reachability', 'routine', 'deep', 'soc-state', 'alerts', 'management'])
const chatLimit = 256 * 1024
const narrative = new Set(['message', 'reason', 'error', 'summary', 'description', 'note', 'text', 'title', 'explanation', 'conditions',
  'incidentSummary', 'verificationMethod', 'completionCriteria', 'risk', 'prerequisites', 'authorization'])

function shortenNarrative(value, limit, key) {
  if (['root_causes', 'localized_findings', 'unified_conclusion'].includes(key)) return value
  if (typeof value === 'string' && narrative.has(key) && value.length > limit) {
    return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '') + '…'
  }
  if (Array.isArray(value)) return value.map(entry => shortenNarrative(entry, limit, key))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, shortenNarrative(entry, limit, name)]))
  }
  return value
}

// Keep the downloadable report independent of the transport budget for the chat card.
export function renderFaultChat(model, render) {
  // Leave space for observations appended after the initial SOC report.
  // Fall back to the hard cap before dropping any diagnostic fields.
  let fitsHardLimit
  const withinBudget = value => {
    const html = render(value)
    const bytes = Buffer.byteLength(html)
    if (bytes <= chatLimit) fitsHardLimit ??= html
    return bytes <= chatLimit - 8192 ? html : undefined
  }
  const full = withinBudget(model)
  if (full) return full
  const excerpt = (receipt, limit) => {
    const text = receipt.text ?? (typeof receipt.content === 'string' ? receipt.content : JSON.stringify(receipt.content, null, 2)) ?? ''
    return text.length <= limit && limit !== 0 ? receipt
      : { ...receipt, content: undefined, text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, ''), truncated: true }
  }
  const withExcerpts = limit => {
    const { live_review: review } = model.report
    return { report: review?.receipt ? { ...model.report, live_review: { ...review, receipt: excerpt(review.receipt, limit) } } : model.report,
      receipts: model.receipts.map(receipt => excerpt(receipt, limit)) }
  }
  for (const limit of [16_000, 8_000, 4_000, 2_000, 900, 0]) {
    const html = withinBudget(withExcerpts(limit))
    if (html) return html
  }

  if (fitsHardLimit) return fitsHardLimit
  const omitted = withExcerpts(0)
  const { evidenceRefs, recommendationLifecycle, partialFailures, ...conclusion } = omitted.report.unified_conclusion ?? {}
  const compact = { ...omitted, report: { ...omitted.report, unified_conclusion: conclusion } }
  const withoutIndex = withinBudget(compact)
  if (withoutIndex) return withoutIndex
  // Preserve the topology, every check and the decision. The full report keeps the audit metadata.
  const { incidentSummary, impactScope, rootCause, primaryRecommendation, followupRecommendations } = conclusion
  const visible = { ...compact, report: { ...compact.report,
    items: compact.report.items.map(({ execution_point, source, source_timezone, source_observations, business_result, recorded_at, node_id, candidate_path, gaps, ...item }) => ({
      ...item,
      ...(item.path_scope && { source }),
      ...(candidate_path && { candidate_path: { candidates: candidate_path.candidates } }),
      ...(Array.isArray(gaps) && { gaps: [...new Set(gaps.map(gap => typeof gap === 'string' ? gap : gap?.reason).filter(Boolean))] }),
    })),
    // 结论、反证和建议引用共同说明判定依据，不能仅保留标题。
    unified_conclusion: { incidentSummary, impactScope, rootCause, primaryRecommendation, followupRecommendations },
  } }
  const visibleOnly = withinBudget(visible)
  if (visibleOnly) return visibleOnly
  const path = visible.report.business_path
  const duplicatePath = path && visible.report.items.some(item => item.run_id === visible.report.run_id
    && JSON.stringify(item.business_path) === JSON.stringify(path))
  const evidenceIds = link => Array.isArray(link?.evidence_ids) ? { evidence_ids: link.evidence_ids } : undefined
  // 同一设备对同一服务的同方向、同规则、同动作流量可汇总。不同观察点或拒绝记录不能互相覆盖。
  const summarizeTraffic = traffic => Object.fromEntries(Object.entries(traffic).map(([key, rows]) => {
    const groups = new Map()
    for (const row of records(rows)) {
      const { eventTimeMs, srcPort, dstPort, count, ...context } = row
      const service = key === 'returnObservations' ? { srcPort } : { dstPort }
      const id = JSON.stringify([context, service])
      const summary = groups.get(id) ?? { ...context, ...service, count: 0 }
      summary.count += count ?? 1
      groups.set(id, summary)
    }
    return [key, [...groups.values()]]
  }))
  const compactTools = {
    ...visible,
    receipts: visible.receipts.map(receipt => receipt.text === '' ? { ...receipt, text: undefined } : receipt),
    report: {
      ...visible.report,
      ...(duplicatePath && { business_path: undefined }),
      causes: records(visible.report.causes).map(cause => ({
        id: cause.id, title: cause.title, status: cause.status, support: evidenceIds(cause.support),
        refutation: evidenceIds(cause.refutation), confirmation: evidenceIds(cause.confirmation ?? cause.confirm),
      })),
      items: visible.report.items.map(({ raw_receipt_refs, path_traffic, ...item }) => ({
        ...item, ...(path_traffic && { path_traffic: summarizeTraffic(path_traffic) }),
        raw_receipt_refs: records(raw_receipt_refs).map(({ receipt_id, run_id }) => ({ receipt_id, run_id })),
      })),
      field_checks: records(visible.report.field_checks).map(row => {
        if (row.tool !== 'owned-diagnostic' || !row.observation?.evidence) return row
        const { evidence, ...observation } = row.observation
        return { ...row, observation: { ...observation, evidenceInReport: true } }
      }),
    },
  }
  const accepted = withinBudget(compactTools)
  if (accepted) return accepted
  if (fitsHardLimit) return fitsHardLimit
  for (const limit of [768, 256, 96]) {
    const html = withinBudget(shortenNarrative(compactTools, limit))
    if (html) return html
  }
  return fitsHardLimit
}

function safeText(value) {
  return value
    .replace(/-----BEGIN [^-]*(?:PRIVATE KEY|SECRET)[^-]*-----[\s\S]*?-----END [^-]+-----/g, "[已隐藏敏感内容]")
    .replace(/\b(Bearer\s+)[^\s"'<>]+/gi, "$1[已隐藏]")
    .replace(/((?:password|passwd|access[_-]?token|refresh[_-]?token|token|api[_-]?key|secret)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&<>]+)/gi, "$1[已隐藏]")
}
function safeProjection(value) {
  const ancestors = new Set()
  const visit = (item, depth, parent = "") => {
    if (item === null) return null
    if (typeof item === "string") return safeText(item)
    if (typeof item === "boolean") return item
    if (typeof item === "number") return Number.isFinite(item) ? item : null
    if (typeof item !== "object") return undefined
    if (depth > 48 || ancestors.has(item)) return "[结构无法安全展开]"
    ancestors.add(item)
    let output
    if (Array.isArray(item)) {
      output = item.map(entry => visit(entry, depth + 1)).filter(entry => entry !== undefined)
    } else {
      output = Object.create(null)
      for (const [key, entry] of Object.entries(item)) {
        const authorizationText = key === "authorization" && typeof entry === "string" && !/Bearer\s|Basic\s|api[_-]?key|token|secret|password|credential|cookie/i.test(entry)
        if (secretKey.test(key) && !authorizationText) continue
        if (key === "identity" && typeof entry === "string" && /^[\s]*[\[{]/u.test(entry)) continue
        if (!(fields.has(key) || parent === "checks" && checkNames.has(key)
          || parent === "candidate_path" && key === "candidates")) continue
        const projected = visit(entry, depth + 1, key)
        if (projected !== undefined) output[key] = projected
      }
    }
    ancestors.delete(item)
    return output
  }
  return visit(value, 0)
}

function scrub(value, depth = 0) {
  if (depth > 24) return '[结构过深已省略]'
  if (Array.isArray(value)) return value.map(entry => scrub(entry, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, secretKey.test(key) ? '[已隐藏]' : scrub(entry, depth + 1)]))
  if (typeof value !== 'string') return value
  if (/^\s*[\[{]/u.test(value)) {
    try { return JSON.stringify(scrub(JSON.parse(value), depth + 1)) } catch { /* 普通文本继续脱敏。 */ }
  }
  return value.replace(/-----BEGIN [^-]*(?:PRIVATE KEY|SECRET)[^-]*-----[\s\S]*?-----END [^-]+-----/g, '[已隐藏]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[已隐藏]@')
    .replace(/\b(?:github_pat_[\w]+|ghp_[\w]+)\b/gu, '[已隐藏]')
    .replace(/\b(Bearer\s+|Basic\s+)[^\s"'<>]+/gi, '$1[已隐藏]')
    .replace(/((?:password|passwd|token|api[_-]?key|secret|credential|cookie)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&<>]+)/gi, '$1[已隐藏]')
}

export { scrub as scrubFaultReceipt }

function receiptContext(receipt) {
  const { operation, arguments: args, started_at: startedAt } = receipt
  const from = typeof args?.srcIp === 'string' && isIP(args.srcIp) ? args.srcIp : ''
  const host = args?.dstIp ?? args?.ip
  const port = args?.port
  const hasPort = Number.isInteger(port) && port > 0 && port <= 65535
  const family = typeof host === 'string' ? isIP(host) : 0
  const to = family && hasPort ? `${family === 6 ? '[' + host + ']' : host}:${port}` : family ? host : ''
  const address = [from, to].filter(Boolean).join(' → ')
  return {
    ...(typeof operation === 'string' && /^[a-z][a-z0-9_]{0,95}$/u.test(operation) && { operation }),
    ...(address && { address }),
    ...(typeof startedAt === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/u.test(startedAt) && { startedAt }),
  }
}

// A later policy failure does not invalidate the path read. Require the
// referenced graph calls themselves to have succeeded in this run.
export function scopedPathReturned(item) {
  const ids = item.path_scope?.receipt_ids
  return item.check === 'configuration-path' && Array.isArray(ids) && ids.length > 0
    && ids.every(id => typeof id === 'string' && id && records(item.raw_receipt_refs)
      .some(ref => ref.run_id === item.run_id && ref.receipt_id === id)
      && records(item.request_attempts).some(attempt => attempt.id === id
        && ['get_graph_path_query', 'get_reachability_path_by_ip'].includes(attempt.name)
        && attempt.status === 'completed' && attempt.response_received === true))
}

// HTML 只使用同次 Run 的展示字段和已引用回执，完整结构化证据保留在 details。
function presentation(result) {
  const projected = safeProjection(result)
  const sameRun = entry => typeof result.run_id === 'string' && result.run_id.trim() && entry.run_id === result.run_id
  const facts = records(result.items).filter(sameRun)
  const receiptRefs = refs => records(refs).filter(ref => sameRun(ref) && typeof ref.receipt_id === 'string' && ref.receipt_id.trim())
  const completed = new Set(facts.filter(item => item.execution_status === 'completed' && item.id).map(item => item.id))
  const partialPaths = new Set(facts.filter(item => item.execution_status === 'failed'
    && item.status === 'partial' && item.id && scopedPathReturned(item)).map(item => item.id))
  const supported = row => (row.run_id === undefined || sameRun(row)) && Array.isArray(row.evidence_ids)
    && row.evidence_ids.length && row.evidence_ids.every(id => completed.has(id))
  const traffic = rows => records(rows).filter(row => row.match === 'EXACT').map(row =>
    safeProjection({ direction: row.direction, match: row.match, action: row.action, observerIp: row.observerIp,
      ruleId: row.ruleId, srcIp: row.srcIp, dstIp: row.dstIp, srcPort: row.srcPort, dstPort: row.dstPort,
      protocol: row.protocol, eventTimeMs: row.eventTimeMs }))
  const items = facts.map(item => ({ ...safeProjection(item),
    raw_receipt_refs: safeProjection(receiptRefs(item.raw_receipt_refs)),
    ...(item.check === 'configuration-path' && item.execution_status === 'failed' && item.path_scope
      && { path_read_verified: scopedPathReturned(item) }),
    ...(item.path_traffic && { path_traffic: Object.fromEntries(['observations', 'returnObservations']
      .filter(key => Array.isArray(item.path_traffic[key])).map(key => [key, traffic(item.path_traffic[key])])) }),
    ...(item.check === 'unique-endpoints' ? { endpoint_identities: Object.fromEntries(['source', 'target']
      .filter(side => item.endpoint_identities?.[side]?.status === 'not_found')
      .map(side => [side, { status: 'not_found' }])) } : {}),
    observation_mode: item.observation_mode === 'SOC_LATEST' ? 'SOC_LATEST' : undefined,
    atoms: records(item.atoms).map(atom => ({ ...safeProjection(atom),
      object_id: typeof atom.object_id === 'string' ? scrub(atom.object_id) : undefined,
      predicate: typeof atom.predicate === 'string' ? scrub(atom.predicate) : undefined,
      applicability: atom.applicability === 'applicable' ? 'applicable' : undefined,
      provenance_verified: atom.provenance_verified === true,
      observation_mode: atom.observation_mode === 'SOC_LATEST' ? 'SOC_LATEST' : undefined })),
    evidence: { ...safeProjection({ status: item.check === 'portEvidence' ? item.status_detail ?? item.evidence?.status : item.evidence?.status ?? item.status_detail,
      online: item.evidence?.online ?? (result.kind === 'device-offline' && item.check === 'soc-state' ? item.reported_state : undefined), stateEvidence: item.evidence?.stateEvidence }),
      candidates: Array.isArray(item.evidence?.candidates) ? item.evidence.candidates.map(() => ({})) : undefined,
      groups: Array.isArray(item.evidence?.groups) ? item.evidence.groups.map(() => ({})) : undefined,
      sameSessionConfirmed: item.evidence?.sameSessionConfirmed === true,
      trafficEvidence: Array.isArray(item.evidence?.trafficEvidence?.hops) ? { hops: item.evidence.trafficEvidence.hops.map(() => ({})) } : undefined,
      candidatePolicies: Array.isArray(item.evidence?.candidatePolicies) ? item.evidence.candidatePolicies.map(() => ({})) : undefined },
    request_attempts: records(item.request_attempts).filter(attempt => attempt.status === 'failed'
      || item.check === 'configuration-path' && attempt.status === 'completed').map(attempt => ({
      id: typeof attempt.id === 'string' ? scrub(attempt.id) : undefined,
      ...(attempt.response_received === true && { response_received: true }),
      status: attempt.status, name: typeof attempt.name === 'string' ? scrub(attempt.name) : undefined,
      error: typeof attempt.error === 'string' ? scrub(attempt.error) : undefined,
      http_status: Number.isInteger(attempt.http_status) ? attempt.http_status : undefined,
      error_code: typeof attempt.error_code === 'string' ? scrub(attempt.error_code) : Number.isInteger(attempt.error_code) ? attempt.error_code : undefined,
    })),
    // 这几项来自组合已归纳的结果，原始 SOC 对象不直接进入展示。
    ...(item.flow_summary ? { flow_summary: {
      count: item.flow_summary.count, passed_count: item.flow_summary.passed_count, failed_count: item.flow_summary.failed_count } } : {}),
    ...(item.business_path ? { business_path: safeProjection(item.business_path) } : {}),
    ...Object.fromEntries(['related_devices', 'link_checks', 'policy_checks', 'candidate_policy_checks'].filter(key => Array.isArray(item[key])).map(key => [key,
      records(item[key]).filter(row => row.verdict !== 'ALLOW_OBSERVED' || supported(row)).map(row => ({ ...safeProjection({ id: row.id, deviceId: row.deviceId, name: row.name, ip: row.ip, message: row.message, status: row.status, count: row.count, verdict: row.verdict, ruleId: row.ruleId, ruleName: row.ruleName,
        from: row.from, to: row.to, direction: row.direction, vlan: row.vlan, acl: row.acl, applied: row.applied,
        binding_conflict: row.binding_conflict, observation_conflict: row.observation_conflict,
        ...(row.verdict === 'ALLOW_OBSERVED' && { configured_verdict: row.configured_verdict, observed_rule_id: row.observed_rule_id,
          evidence_ids: row.evidence_ids, observed_at: row.observed_at }),
        usage: row.usage, applicability: row.applicability, scope: row.scope }),
        ...(typeof row.firewallIp === 'string' && isIP(row.firewallIp) && { firewallIp: row.firewallIp }),
        ...(typeof row.log_check?.enabled === 'boolean' && { log_check: {
          enabled: row.log_check.enabled, ...safeProjection({ observed_at: row.log_check.observed_at, evidence_id: row.log_check.evidence_id }) } }),
        ...(row.log_check?.source === 'SOC' && row.log_check?.origin === 'original' && { log_check: {
          ...(typeof row.log_check.enabled === 'boolean' && { enabled: row.log_check.enabled }),
          origin: 'original', ...safeProjection({ source: row.log_check.source, state: row.log_check.state,
            from: row.log_check.from, to: row.log_check.to, reason: row.log_check.reason }),
          ...(row.log_check.independent_state === 'unavailable' && { independent_state: 'unavailable' }),
        } }),
        ...(typeof row.interface === 'string' ? { interface: scrub(row.interface) } : {}),
        ...(typeof row.object === 'string' ? { object: scrub(row.object) } : {}) }))])),
  }))
  const wanted = new Set(facts.flatMap(item => receiptRefs(item.raw_receipt_refs).map(ref => ref.receipt_id)))
  const receipts = records(result.raw_receipts).filter(receipt => wanted.has(receipt.id) && (receipt.run_id === undefined || sameRun(receipt))).map(receipt => {
    const raw = scrub(receipt.raw ?? receipt.receipt ?? { error: receipt.error ?? '未保存返回内容' })
    let content = raw?.structuredContent ?? raw
    const blocks = raw?.contents ?? raw?.content
    if (raw?.structuredContent === undefined && Array.isArray(blocks) && blocks.length === 1 && typeof blocks[0].text === 'string') {
      try { content = scrub(JSON.parse(blocks[0].text)) } catch { content = blocks[0].text }
    }
    if (receipt.error) content = {
      source: receipt.serverId, operation: receipt.operation, error: scrub(receipt.error),
      ...(receipt.arguments && { arguments: scrub(receipt.arguments) }),
      ...(typeof receipt.stage === 'string' && { stage: scrub(receipt.stage) }),
      ...(Number.isInteger(receipt.mcp_status) && { mcp_status: receipt.mcp_status }),
      http_status: receipt.http_status ?? null, error_code: scrub(receipt.error_code ?? null),
      response: receipt.raw == null && receipt.receipt == null ? null : content,
    }
    return { id: receipt.id, ...receiptContext(receipt), content, truncated: false }
  })
  const causeSide = value => ({ ...safeProjection(value), evidence_ids: Array.isArray(value?.evidence_ids) ? value.evidence_ids.filter(id => typeof id === 'string').map(id => scrub(id)) : [] })
  const causes = records(result.causes).map(cause => ({ ...safeProjection(cause), support: causeSide(cause.support), refutation: causeSide(cause.refutation),
    confirmation: causeSide(cause.confirmation ?? { evidence_ids: cause.confirmation_evidence_ids }) }))
  const window = result.scope?.time?.query_window
  const initialWindow = result.scope?.time?.initial_log_window
  const factIndex = new Map(items.filter(item => typeof item.id === 'string' && item.id).map(item => [item.id, item]))
  const objectKinds = new Set(['policy_checks', 'candidate_policy_checks', 'link_checks'])
  const recommendation = entry => {
    const projectedEntry = safeProjection(entry)
    const evidenceRefs = [...new Set(Array.isArray(projectedEntry.evidenceRefs)
      ? projectedEntry.evidenceRefs.filter(id => typeof id === 'string' && factIndex.has(id)) : [])]
    const evidenceObjects = records(entry.evidenceObjects).flatMap(({ factId, kind, object }) => {
      if (typeof factId !== 'string' || typeof object !== 'string' || !objectKinds.has(kind)) return []
      const id = scrub(factId), label = scrub(object)
      if (!evidenceRefs.includes(id) || !records(factIndex.get(id)?.[kind]).some(row => row.object === label)) return []
      return [{ factId: id, kind, object: label }]
    })
    const { conditions, trigger, prerequisites } = projectedEntry
    return { ...projectedEntry, evidenceRefs, ...(evidenceObjects.length ? { evidenceObjects } : {}),
      conditions: conditions ?? trigger ?? (Array.isArray(prerequisites)
        ? prerequisites.filter(value => typeof value === 'string' && value.trim()).join('；') || undefined : prerequisites) }
  }
  const conclusion = projected.unified_conclusion, savedConclusion = result.unified_conclusion
  const rootCauses = records(result.root_causes).filter(supported)
  const localized = records(result.localized_findings).filter(row => supported(row)
    || row.scope === 'interface' && (row.run_id === undefined || sameRun(row)) && Array.isArray(row.evidence_ids)
      && row.evidence_ids.length && row.evidence_ids.every(id => completed.has(id) || partialPaths.has(id)))
  // 聊天会精简原始报文。先按当次资产查询、IP 和资产 ID 固定名称，让聊天和预览共用。
  const names = {}
  for (const key of result.kind === 'business-access' ? ['source', 'target'] : ['asset']) {
    const endpoint = { ...projected.input?.[key], ...projected.scope?.[key] }
    if (!endpoint.ip || endpoint.assetId == null || endpoint.name || endpoint.hostname) continue
    const identity = items.findLast(item => item.check === (key === 'asset' ? 'resolve' : 'unique-endpoints'))
    const ids = new Set(records(identity?.raw_receipt_refs).map(ref => ref.receipt_id))
    const matches = new Set(receipts.filter(row => ids.has(row.id) && row.operation === 'list_soc_asset' && row.address === endpoint.ip)
      .flatMap(row => records(row.content?.rows)).filter(row => row.ip === endpoint.ip && row.assetId === endpoint.assetId
        && typeof row.hostname === 'string' && row.hostname.trim()).map(row => row.hostname.trim()))
    if (matches.size === 1) names[key] = { ...projected.scope?.[key], hostname: [...matches][0] }
  }
  const report = { kind: projected.kind, run_id: projected.run_id,
    ...(localized.length && { localized_findings: safeProjection(localized) }),
    ...(rootCauses.length && { root_causes: rootCauses.map(({ id, title, message, evidence_ids }) =>
      safeProjection({ id, title, message, evidence_ids })) }),
    field_checks: [],
    generated_at: projected.generated_at,
    scope: { ...projected.scope, ...names, time: {
      query_window: window ? safeProjection({ from: window.from, to: window.to }) : null,
      ...(result.kind === 'business-access' && initialWindow
        ? { initial_log_window: safeProjection({ from: initialWindow.from, to: initialWindow.to }) } : {}),
    } },
    input: projected.input, items, causes, unified_conclusion: conclusion && { ...conclusion,
      ...(Array.isArray(conclusion.evidenceRefs) && { evidenceRefs: records(conclusion.evidenceRefs)
        .filter(ref => ref.runId === undefined || ref.runId === result.run_id)
        .map(ref => ref.rawReceiptRefs ? { ...ref, rawReceiptRefs: receiptRefs(ref.rawReceiptRefs) } : ref) }),
      primaryRecommendation: savedConclusion?.primaryRecommendation && recommendation(savedConclusion.primaryRecommendation),
      followupRecommendations: records(savedConclusion?.followupRecommendations).map(recommendation) }, business_path: safeProjection(result.business_path) }
  return { report, receipts }
}

// 调用者从指定 Git 提交读取模板原文，再生成随组合版本冻结的来源。
export function describeFaultReportTemplate(template, commit) {
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error('排故模板来源必须使用完整业务提交')
  const renderer = template.match(rendererScript)?.[1]
  if (!renderer || !template.match(runtimeScript)?.[1]) throw new Error('排故模板缺少渲染或运行脚本')
  return Object.freeze({
    source: faultReportSource,
    commit,
    path: FAULT_REPORT_TEMPLATE_PATH,
    sha256: hash(template),
    rendererSha256: hash(renderer),
  })
}

export function createFaultReportArtifacts(template, templateSource) {
  const renderer = template.match(rendererScript)?.[1]
  const runtime = template.match(runtimeScript)?.[1]
  if (!renderer || !runtime || !/^[a-f0-9]{40}$/u.test(templateSource?.commit ?? '')
    || hash(template) !== templateSource.sha256 || hash(renderer) !== templateSource.rendererSha256) {
    throw new Error('排故模板快照与来源摘要或制品接线不一致')
  }

  const source = Object.freeze({ ...templateSource })
  const templateMetadata = `<meta name="fault-template-source" content="${source.commit}">`
    + `<meta name="fault-template-renderer-sha256" content="${source.rendererSha256}">`
    + `<meta name="report-template-source" content="${faultReportSource}@${source.commit}">`
    + `<meta name="report-template-sha256" content="${source.sha256}">`
  const scriptHashes = [renderer, runtime].map(script => `'sha256-${hash(script, 'base64')}'`).join(' ')
  const standaloneCsp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptHashes}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`
  // The fixed styles in the chat use the same rules, without whitespace around rule delimiters.
  const chatTemplate = template.replace(/(<style>)([\s\S]*?)(<\/style>)/u, (_, open, css, close) =>
    open + css.replace(/("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|[\t \r\n]*([{};])[\t \r\n]*/gu,
      (_match, quoted, delimiter) => quoted ?? delimiter) + close)

  function renderHtml(model, title, standalone) {
    const view = standalone ? template.replace('<html ', '<html data-fault-view="report" ') : chatTemplate
    const document = view.replace('<head>', () => `<head>${templateMetadata}${standalone ? standaloneCsp : ''}`)
      .replace('{{TITLE}}', title).replace('{{EVIDENCE_DATA}}', '[]')
    return injectJsonData(document, '__FAULT_PRESENTATION_DATA__', model)
  }

  return function faultReportArtifacts(result) {
    if (result.kind !== 'business-access' && result.kind !== 'device-offline') throw new Error('未知排故报告类型')
    const stem = result.kind
    const title = stem === 'device-offline' ? '设备不在线排查' : '业务访问故障排查'
    const enriched = { ...result, report_template: source, generated_at: result.generated_at ?? new Date().toISOString() }
    const model = presentation(enriched)
    const artifacts = [
      { id: 'report', filename: `${stem}-report.html`, contentType: 'text/html; charset=utf-8', body: renderHtml(model, title, true) },
      { id: 'details', filename: `${stem}-details.json`, contentType: 'application/json', body: JSON.stringify(enriched, null, 2) },
    ]
    const chat = renderFaultChat(model, compact => renderHtml(compact, title, false))
    if (chat) artifacts.push({ id: 'chat', filename: `${stem}-report-chat.html`, contentType: 'text/html; charset=utf-8', body: chat })
    return artifacts
  }
}

// Progress pages may be reordered while a workflow appends facts. Deliver the
// two bound receipts together. Keep raw evidence in the full report only.
export function routeProgress(runId, facts) {
  const all = Object.values(facts ?? {})
  const ids = all.filter(r => ['unique-endpoints','resolve'].includes(r?.check))
  const paths = all.filter(r => r?.check === 'configuration-path')
  if (!runId || ids.length !== 1 || paths.length !== 1) return {}
  const [identity] = ids, [path] = paths
  if (!path.path_scope || path.translated || path.access_no_probe || path.access_read_only
    || [identity,path].some(r => r.execution_status !== 'completed' || r.conflicts?.length || !r.id)
    || Object.values(identity.endpoint_identities ?? {}).some(r => r?.secondary_address_conflicts?.length)
    || all.some(r => r?.run_id !== runId || r.authentication_blocker || r.identity_blocker ||
      records(r.request_attempts).some(a => /\b40[13]\b|forbidden|unauthorized|权限拒绝/iu.test(
        [a.http_status,a.error,a.error_code].join(' '))))) return {}
  const fields = (r, keys) => Object.fromEntries(keys.filter(k => ['string','number','boolean'].includes(typeof r?.[k])).map(k => [k,r[k]]))
  const end = r => fields(r,['id','assetId','ip'])
  const common = r => fields(r,['check','id','run_id','execution_status','protocol','port'])
  const link = r => ({from:end(r?.from),to:end(r?.to),evidence:!!r?.evidence,
    ...fields(r,['direction','scope']),binding_conflict:!!r?.binding_conflict,observation_conflict:!!r?.observation_conflict,
    candidate:!!r?.candidate,non_forwarding:!!r?.non_forwarding})
  const list = value => Array.isArray(value) ? value : []
  const scope = path.path_scope
  if (!Array.isArray(scope.receipt_ids) || !scope.receipt_ids.every(id => typeof id === 'string')) return {}
  const resolved = identity.check === 'resolve'
    ? {ready:identity.ready === true,exact_matches:fields(identity.exact_matches,['asset']),
        candidates:{asset:list(identity.candidates?.asset).map(end)}}
    : {identity:fields(identity.identity,['source','target']),source:end(identity.source),target:end(identity.target)}
  const route = [{...common(identity),...resolved},{...common(path),...fields(path,['collection_direction']),
    source:end(path.source),target:end(path.target),observer:end(path.observer),translation_unresolved:!!path.translation_unresolved,
    path_scope:{source:end(scope.source),target:end(scope.target),receipt_ids:scope.receipt_ids},
    request_attempts:records(path.request_attempts).filter(a => scope.receipt_ids.includes(a.id))
      .map(a => fields(a,['id','status','response_received','name','http_status'])),
    business_path:{...fields(path.business_path,['complete']),nodes:list(path.business_path?.nodes).map(end)},
    link_checks:list(path.link_checks).map(link),
    ...(path.candidate_path && {candidate_path:{candidates:records(path.candidate_path.candidates).map(c => ({
      sections:records(c.sections).map(s => ({steps:list(s.steps).map(link)}))}))}})}]
  return Buffer.byteLength(JSON.stringify(route)) <= 16384 ? {route} : {}
}
