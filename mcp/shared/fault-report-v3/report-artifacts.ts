import { createHash } from 'node:crypto'
import { safeProjection } from '@harness-platform/security-operations/reports/common.ts'
import { faultTemplate, faultTemplateSource } from './fault-template.generated.ts'

type RecordValue = Record<string, any>
const records = (value: unknown): RecordValue[] => Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)) : []
const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
const hash = (value: string, encoding: 'hex' | 'base64') => createHash('sha256').update(value).digest(encoding)
const renderer = faultTemplate.match(/<script data-fault-renderer>([\s\S]*?)<\/script>/u)?.[1]
const runtime = faultTemplate.match(/<script data-fault-runtime>([\s\S]*?)<\/script>/u)?.[1]
if (!renderer || !runtime || hash(faultTemplate, 'hex') !== faultTemplateSource.sha256 || hash(renderer, 'hex') !== faultTemplateSource.rendererSha256) {
  throw new Error('排故模板快照与来源摘要或制品接线不一致')
}
const templateMetadata = `<meta name="fault-template-source" content="${faultTemplateSource.commit}"><meta name="fault-template-renderer-sha256" content="${faultTemplateSource.rendererSha256}">`
const scriptHashes = [renderer, runtime].map(source => `'sha256-${hash(source, 'base64')}'`).join(' ')
const standaloneCsp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptHashes}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`
const secret = /password|passwd|token|api.?key|secret|private.?key|credential|authorization|cookie/i
function scrub(value: any, depth = 0): any {
  if (depth > 24) return '[结构过深已省略]'
  if (Array.isArray(value)) return value.map(entry => scrub(entry, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, secret.test(key) ? '[已隐藏]' : scrub(entry, depth + 1)]))
  if (typeof value !== 'string') return value
  if (/^\s*[\[{]/u.test(value)) {
    try { return JSON.stringify(scrub(JSON.parse(value), depth + 1)) } catch { /* not a JSON payload */ }
  }
  return value.replace(/-----BEGIN [^-]*(?:PRIVATE KEY|SECRET)[^-]*-----[\s\S]*?-----END [^-]+-----/g, '[已隐藏]')
    .replace(/\b(Bearer\s+|Basic\s+)[^\s"'<>]+/gi, '$1[已隐藏]')
    .replace(/((?:password|passwd|token|api[_-]?key|secret|credential|cookie)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&<>]+)/gi, '$1[已隐藏]')
}

// Only the read-only fields used by the pinned browser template; full structured evidence remains in details.
function presentation(result: RecordValue) {
  const projected = safeProjection(result)
  const facts = records(result.items).filter(item => item.run_id === result.run_id)
  const items = facts.map(item => ({ ...safeProjection(item),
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
    // These fields are already computed from bounded inputs by this composition. Never pass unknown keys from raw SOC payloads here.
    ...(item.flow_summary ? { flow_summary: {
      count: item.flow_summary.count, passed_count: item.flow_summary.passed_count, failed_count: item.flow_summary.failed_count } } : {}),
    ...(item.business_path ? { business_path: safeProjection(item.business_path) } : {}),
    ...Object.fromEntries(['related_devices', 'link_checks', 'policy_checks', 'candidate_policy_checks'].filter(key => Array.isArray(item[key])).map(key => [key,
      records(item[key]).map(row => ({ ...safeProjection({ id: row.id, deviceId: row.deviceId, name: row.name, ip: row.ip, message: row.message, status: row.status, count: row.count, verdict: row.verdict, ruleId: row.ruleId }),
        ...(typeof row.interface === 'string' ? { interface: scrub(row.interface) } : {}),
        ...(typeof row.object === 'string' ? { object: scrub(row.object) } : {}) }))])),
  }))
  const wanted = new Set(facts.flatMap(item => records(item.raw_receipt_refs).filter(ref => ref.run_id === result.run_id).map(ref => ref.receipt_id)))
  const receipts = records(result.raw_receipts).filter(receipt => wanted.has(receipt.id)).map(receipt => {
    const raw = scrub(receipt.raw ?? receipt.receipt ?? { error: receipt.error ?? '未保存返回内容' })
    let content = raw?.structuredContent ?? raw
    const blocks = raw?.contents ?? raw?.content
    if (raw?.structuredContent === undefined && Array.isArray(blocks) && blocks.length === 1 && typeof blocks[0].text === 'string') {
      try { content = scrub(JSON.parse(blocks[0].text)) } catch { content = blocks[0].text }
    }
    return { id: receipt.id, content, truncated: false }
  })
  const causeSide = (value: any) => ({ ...safeProjection(value), evidence_ids: Array.isArray(value?.evidence_ids) ? value.evidence_ids.filter((id: any) => typeof id === 'string').map((id: string) => scrub(id)) : [] })
  const causes = records(result.causes).map(cause => ({ ...safeProjection(cause), support: causeSide(cause.support), refutation: causeSide(cause.refutation),
    confirmation: causeSide(cause.confirmation ?? { evidence_ids: cause.confirmation_evidence_ids }) }))
  const window = result.scope?.time?.query_window
  const factIndex = new Map(items.filter(item => typeof item.id === 'string' && item.id).map(item => [item.id, item]))
  const objectKinds = new Set(['policy_checks', 'candidate_policy_checks', 'link_checks'])
  const recommendation = (entry: RecordValue) => {
    const projectedEntry = safeProjection(entry)
    const evidenceRefs = [...new Set(Array.isArray(projectedEntry.evidenceRefs)
      ? projectedEntry.evidenceRefs.filter((id: unknown) => typeof id === 'string' && factIndex.has(id)) : [])]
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
  const report = { kind: projected.kind, run_id: projected.run_id,
    scope: { ...projected.scope, time: { query_window: window ? safeProjection({ from: window.from, to: window.to }) : null } },
    input: projected.input, items, causes, unified_conclusion: conclusion && { ...conclusion,
      primaryRecommendation: savedConclusion?.primaryRecommendation && recommendation(savedConclusion.primaryRecommendation),
      followupRecommendations: records(savedConclusion?.followupRecommendations).map(recommendation) }, business_path: safeProjection(result.business_path) }
  return { report, receipts }
}

function renderArtifact(model: ReturnType<typeof presentation>, title: string, standalone: boolean) {
  return faultTemplate.replace('<head>', () => `<head>${templateMetadata}${standalone ? standaloneCsp : ''}`)
    .replace('{{TITLE}}', title).replace('{{EVIDENCE_DATA}}', '[]')
    .replace('__FAULT_PRESENTATION_DATA__', () => json(model))
}

function renderChat(model: ReturnType<typeof presentation>, title: string) {
  // Preserve the full readable projection when adapting the native chat delivery limit; only raw receipts are excerpted.
  for (const receiptChars of [Infinity, 16_000, 8_000, 4_000, 2_000, 900, 0]) {
    const receipts = model.receipts.map(receipt => {
      const text = JSON.stringify(receipt.content, null, 2) ?? '未记录'
      return text.length <= receiptChars ? receipt : { id: receipt.id, text: text.slice(0, receiptChars), truncated: true }
    })
    const chat = renderArtifact({ ...model, receipts }, title, false)
    if (Buffer.byteLength(chat) <= 256 * 1024) return chat
  }
  throw new Error('排故聊天正文超过 256 KiB，未以截断业务结论交付')
}

export function faultReportArtifacts(result: RecordValue) {
  if (result.kind !== 'business-access' && result.kind !== 'device-offline') throw new Error('未知排故报告类型')
  const stem = result.kind
  const title = stem === 'device-offline' ? '设备不在线排查' : '业务访问故障排查'
  const enriched = { ...result, report_template: faultTemplateSource, generated_at: result.generated_at ?? new Date().toISOString() }
  const model = presentation(enriched)
  return [
    { id: 'report', filename: `${stem}-report.html`, contentType: 'text/html; charset=utf-8', body: renderArtifact(model, title, true) },
    { id: 'details', filename: `${stem}-details.json`, contentType: 'application/json', body: JSON.stringify(enriched, null, 2) },
    { id: 'chat', filename: `${stem}-report-chat.html`, contentType: 'text/html; charset=utf-8', body: renderChat(model, title) },
  ]
}
