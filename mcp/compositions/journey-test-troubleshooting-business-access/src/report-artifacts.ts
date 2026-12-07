import { createHash } from 'node:crypto'
import { escapeHtml as e, safeProjection } from '@hep-extension/report-document'
import { renderFaultReport } from '@hep-extension/fault-report'
import { faultTemplate, faultTemplateSource } from './fault-template.generated.ts'

type RecordValue = Record<string, any>
const records = (value: unknown): RecordValue[] => Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)) : []
const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
const hash = (value: string, encoding: 'hex' | 'base64') => createHash('sha256').update(value).digest(encoding)
const renderer = faultTemplate.match(/<script data-fault-renderer>([\s\S]*?)<\/script>/u)?.[1]
if (!renderer || hash(renderer, 'hex') !== faultTemplateSource.rendererSha256) throw new Error('排故模板快照脚本与来源摘要不一致')
const templateMetadata = `<meta name="fault-template-source" content="${faultTemplateSource.commit}"><meta name="fault-template-renderer-sha256" content="${faultTemplateSource.rendererSha256}">`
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
    evidence: { ...safeProjection({ status: item.check === 'portEvidence' ? item.status_detail : item.evidence?.status, online: item.evidence?.online, stateEvidence: item.evidence?.stateEvidence }),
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
      records(item[key]).map(row => ({ ...safeProjection({ id: row.id, name: row.name, ip: row.ip, message: row.message, status: row.status, count: row.count }),
        ...(typeof row.interface === 'string' ? { interface: scrub(row.interface) } : {}),
        ...(typeof row.object === 'string' ? { object: scrub(row.object) } : {}) }))])),
  }))
  const wanted = new Set(facts.flatMap(item => records(item.raw_receipt_refs).filter(ref => ref.run_id === result.run_id).map(ref => ref.receipt_id)))
  const receipts = records(result.raw_receipts).filter(receipt => wanted.has(receipt.id)).map(receipt => {
    const raw = scrub(receipt.raw ?? { error: receipt.error ?? '未保存返回内容' })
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
  const initialWindow = result.scope?.time?.initial_log_window
  const report = { kind: projected.kind, run_id: projected.run_id,
    scope: { ...projected.scope, time: {
      query_window: window ? safeProjection({ from: window.from, to: window.to }) : null,
      ...(initialWindow ? { initial_log_window: safeProjection({ from: initialWindow.from, to: initialWindow.to }) } : {}),
    } },
    input: projected.input, items, causes, unified_conclusion: projected.unified_conclusion, business_path: safeProjection(result.business_path) }
  return { report, receipts }
}

function specifics(result: RecordValue) {
  const selected = result.endpoint_identities ?? {}
  const rows = (['source', 'target'] as const).flatMap(side => {
    const identity = selected[side], label = side === 'source' ? '源端' : '目标端'
    if (!identity) return []
    const candidates = records(identity.candidates)
    if (identity.status === 'resolved') return [`<li>${label}已核实：${e(identity.selected?.ip ?? identity.requested?.ip)} · 资产 ${e(identity.selected?.assetId)}${records(identity.ownership).map(relation => `；关联条目 ${e(relation.componentAssetId)} 归属资产 ${e(relation.hostAssetId)}`).join('')}</li>`]
    const options = candidates.length ? `<ul>${candidates.map(candidate => `<li>资产 ${e(candidate.assetId)} · ${e(candidate.hostname || '未记录名称')} · ${e(candidate.ip)} · ${e(candidate.assetType || '类型未知')}</li>`).join('')}</ul><p>请在对话中选择实际端点，并提供相应资产 ID。</p>` : ''
    return [`<li>${label} ${e(identity.requested?.ip)} ${identity.status === 'ambiguous' ? '有多个设备候选' : '身份尚未核实'}：${e(identity.reason)}${options}</li>`]
  })
  const unexecuted = records(result.unexecuted_checks)
  const specificChecks = new Set(['portEvidence', 'policyEvidence', 'pathEvidence', 'routeEvidence', 'configuration-path'])
  const reasons = records(result.items).filter(item => item.run_id === result.run_id && specificChecks.has(item.check))
    .flatMap(item => Array.isArray(item.gaps) ? item.gaps.map((gap: any) => typeof gap === 'string' ? gap : gap?.reason) : [])
    .filter(reason => typeof reason === 'string' && reason.trim())
  const gapRows = [...new Set(reasons)].map(reason => `<li>${e(reason)}</li>`)
  const sameRun = records(result.items).filter(item => item.run_id === result.run_id && item.execution_status === 'completed')
  const observations = sameRun.filter(item => ['source-soc-state', 'target-soc-state', 'policyEvidence', 'portEvidence'].includes(item.check) && item.message)
  const root = result.unified_conclusion?.rootCause
  const identity = rows.length ? `<h3>端点核对</h3><ul>${rows.join('')}</ul>` : ''
  const facts = observations.length ? `<h3>已确认的 SOC 记录</h3><ul>${observations.map(item => `<li>${e(item.message)}</li>`).join('')}</ul><p>这些是已取得的记录，不等于已验证报障会话。</p>` : ''
  const basis = root?.statusCode !== 'CONFIRMED' && root?.note ? `<h3>根因依据与边界</h3><p>${e(root.note)}</p>` : ''
  const blocked = unexecuted.length ? `<h3>因端点待确认而未执行</h3><ul>${unexecuted.map(check => `<li>${e(check.title)}：${e(check.reason)}</li>`).join('')}</ul>` : ''
  const gaps = gapRows.length ? `<h3>仍待取得的证据</h3><ul>${gapRows.join('')}</ul>` : ''
  return `<section class="answer-section" aria-label="具体缺口" id="business-access-gaps"><h2 class="reply-section-title">具体缺口与未执行检查</h2>${identity}${facts}${basis}${blocked}${gaps}<p>本次仅核对既有 SOC 记录；未从真实源端发起 TCP 连接、未验证业务认证、未执行任何处置。</p></section>`
}

function renderChat(model: ReturnType<typeof presentation>, gapSection: string) {
  // Preserve the full readable projection when adapting the native chat delivery limit; only raw receipts are excerpted.
  for (const receiptChars of [Infinity, 16_000, 8_000, 4_000, 2_000, 900, 0]) {
    const receipts = model.receipts.map(receipt => {
      const text = JSON.stringify(receipt.content, null, 2) ?? '未记录'
      return text.length <= receiptChars ? receipt : { id: receipt.id, text: text.slice(0, receiptChars), truncated: true }
    })
    const chat = faultTemplate.replace('<head>', () => '<head>' + templateMetadata)
      .replace('{{TITLE}}', '业务访问故障排查').replace('{{EVIDENCE_DATA}}', '[]')
      .replace('<template id="fault-mount"></template>', () => '<template id="fault-mount"></template>' + gapSection)
      .replace('__FAULT_PRESENTATION_DATA__', () => json({ report: model.report, receipts }))
    if (Buffer.byteLength(chat) <= 256 * 1024) return chat
  }
  throw new Error('排故聊天正文超过 256 KiB，未以截断业务结论交付')
}

function renderReport(result: RecordValue, model: ReturnType<typeof presentation>, gapSection: string) {
  const original = renderFaultReport(result)
  const styles = faultTemplate.match(/<style>([\s\S]*?)<\/style>/u)?.[1] ?? ''
  const runtime = faultTemplate.match(/<script data-fault-runtime>([\s\S]*?)<\/script>/u)?.[1]
  if (!runtime || !renderer) throw new Error('排故模板缺少交互入口')
  const scripts = [renderer, runtime].map(source => `'sha256-${hash(source, 'base64')}'`).join(' ')
  const parts = [...faultTemplate.matchAll(/<template data-fault-part="[a-z-]+">[\s\S]*?<\/template>/gu)].map(match => match[0]).join('')
  const html = `<div class="wrap"><template id="fault-mount"></template>${gapSection}</div><script id="fault-presentation-data" type="application/json">${json(model)}</script>${parts}`
  const reasoning = { causes: result.causes, rounds: result.rounds, diagnosis: result.diagnostic_loop?.stop_reason, run_id: result.run_id }
  const appendix = `<details class="wrap"><summary>本Run逐次事实、候选与下一检查记录</summary><pre>${e(JSON.stringify(safeProjection(reasoning), null, 2))}</pre></details>`
  return original.replace('<head>', () => `<head>${templateMetadata}<style>${styles}</style>`)
    .replace(/script-src (.*?);/u, (_match, old) => `script-src ${old} ${scripts};`)
    .replace(/<main class="wrap report-fault"/u, () => html + '<main class="wrap report-fault"')
    .replace(/(<script id="report-print-payload" type="application\/octet-stream">)([A-Za-z0-9+/=]+)(<\/script>)/u, (_match, open, payload, close) => {
      const print = Buffer.from(payload, 'base64').toString('utf8').replace(/<h1>[\s\S]*?<\/h1>/u, heading => heading + gapSection)
      return open + Buffer.from(print, 'utf8').toString('base64') + close
    })
    .replace('</body>', () => `${appendix}<script data-fault-renderer>${renderer}</script><script data-fault-runtime>${runtime}</script></body>`)
}

export function businessAccessArtifacts(result: RecordValue) {
  const enriched = { ...result, report_template: faultTemplateSource, generated_at: result.generated_at ?? new Date().toISOString() }
  const model = presentation(enriched), gapSection = specifics(enriched)
  return [
    { id: 'report', filename: 'business-access-report.html', contentType: 'text/html; charset=utf-8', body: renderReport(enriched, model, gapSection) },
    { id: 'details', filename: 'business-access-details.json', contentType: 'application/json', body: JSON.stringify(enriched, null, 2) },
    { id: 'chat', filename: 'business-access-report-chat.html', contentType: 'text/html; charset=utf-8', body: renderChat(model, gapSection) },
  ]
}
