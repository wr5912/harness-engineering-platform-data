import { createHash } from 'node:crypto'

type Value = Record<string, any>
type Section = { title: string; headers: string[]; rows: unknown[][] }
const limit = 1024 * 1024
const sourceNames: Record<string, string> = {
  alert_whitelist: '告警白名单', intel_whitelist: '情报白名单', intel_blacklist: '情报黑名单',
  graph: '关联图谱', edr_detail: '终端行为', asset: '资产', threat_intel: '威胁情报', history: '历史事件',
}
const plain = (value: unknown) => typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '—')
const escapeHtml = (value: unknown) => plain(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
const escapeMarkdown = (value: unknown) => escapeHtml(value).replace(/[\r\n]+/g, ' ').replace(/[\\|`*_\[\]]/g, '\\$&')

function htmlTable({ title, headers, rows }: Section) {
  return `<h2>${escapeHtml(title)}</h2>` + (rows.length ? '<table><thead><tr>' +
    headers.map(label => `<th>${escapeHtml(label)}</th>`).join('') + '</tr></thead><tbody>' +
    rows.map(row => '<tr>' + row.map(value => `<td>${escapeHtml(value)}</td>`).join('') + '</tr>').join('') +
    '</tbody></table>' : '<p>无</p>')
}

function markdownTable({ title, headers, rows }: Section) {
  const row = (cells: unknown[]) => `| ${cells.map(escapeMarkdown).join(' | ')} |`
  return `#### ${title}\n\n` + (rows.length ? [row(headers), row(headers.map(() => '---')), ...rows.map(row)].join('\n') : '无')
}

function terminal(run: Value, reading: { fast?: boolean; synopsis: string; sections: Section[]; appendices: Section[]; summary: Value }, analyzedAt: string) {
  const { incident_id, run_id, route, llm_invoked, validation } = run
  const { verdict, confidence_score } = run.result
  const { fast, synopsis, sections, appendices, summary } = reading
  const title = `威胁事件${fast ? '快速' : '完整'}研判报告`
  const heading = `事件编号 ${incident_id} · 结论 ${verdict}`
  const reportHtml = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    `<title>${title}</title><style>body{font:16px/1.6 system-ui,sans-serif;margin:0;background:#f2f5fa;color:#172438}` +
    'main{max-width:64rem;margin:auto;padding:1.5rem;background:#fff}table{border-collapse:collapse;width:100%}' +
    'th,td{text-align:left;padding:.5rem;border:1px solid #ccd6e3;overflow-wrap:anywhere;white-space:pre-wrap}th{background:#eef3f8}</style>' +
    `</head><body><main><h1>${title}</h1><p>${escapeHtml(heading)}</p><p>研判时间 ${escapeHtml(analyzedAt)}</p><p>${escapeHtml(synopsis)}</p>` +
    [...sections, ...appendices].map(htmlTable).join('') + '</main></body></html>'
  const { delivery: _delivery, ...result } = run
  const resultJson = { ...result, schema_version: '1.0' }
  const bytes = Buffer.byteLength(reportHtml)
  if (bytes > limit || Buffer.byteLength(JSON.stringify(resultJson)) > limit) {
    throw new Error('研判报告或 SOC 结果超过单项 1 MiB 上限')
  }
  const lead = `事件 ${incident_id}，${fast ? '快速' : '完整'}研判结论：${verdict}。`
  const text = lead + ([...lead, ...synopsis].length <= 500 ? synopsis : '完整研判依据与建议见报告。')
  const body = { runId: run_id, route, llmInvoked: llm_invoked, verdict, validationStatus: validation.status,
    summary: text, reportHtml, resultJson, schemaVersion: '1.0', agentName: 'threat-analysis',
    ...(fast ? {} : { confidence: confidence_score }), ...(run.model ? { model: run.model } : {}) }
  const markdown = [`### 威胁事件研判摘要\n\n${heading}`, escapeMarkdown(synopsis), ...sections.map(markdownTable)].join('\n\n')
  const report = { status: 'saved', file_name: `${incident_id}-${run_id}.html`, size_bytes: bytes,
    sha256: createHash('sha256').update(reportHtml).digest('hex') }
  return {
    body,
    finish(summaryStorage: Value) {
      const delivery = { markdown, analyzed_at: analyzedAt, summary: { unified_event_id: incident_id, run_id, verdict, is_fast: !!fast,
        validation, ...summary }, storage: { summary: summaryStorage, report } }
      return { phase: 'done', result: { ...resultJson, claim_status: 'claimed', delivery }, report_html: reportHtml }
    },
  }
}

export function fastTerminal(snapshot: Value, analyzedAt = new Date().toISOString()) {
  const run = snapshot.run
  const verdict = run?.result?.verdict
  const matches: Value[] = run?.result?.matches
  if (snapshot.route !== 'fast' || run?.status !== 'completed' || run.route !== 'fast_classification' || run.llm_invoked !== false ||
      run.validation?.status !== 'not_applicable_fast_classification' || !['误报', '真实告警'].includes(verdict) ||
      !Array.isArray(matches) || !matches.length || matches.some(match => !match ||
        !Object.hasOwn(sourceNames, match.source) || (match.source === 'intel_blacklist') !== (verdict === '真实告警') ||
        typeof match.entry_id !== 'string' || typeof match.entity_value !== 'string' || typeof match.queried_at !== 'string' ||
        !Array.isArray(match.evidence_refs) || !match.evidence_refs.length || match.evidence_refs.some((ref: unknown) => typeof ref !== 'string'))) {
    throw new Error('冻结的名单结论和证据不一致，请核对原取证记录')
  }
  const synopsis = `命中 ${matches.length} 条名单记录。结论由名单规则生成，未进行完整行为研判。`
  const sections = [{ title: '名单命中依据', headers: ['名单来源', '命中实体', '引用条数', '查询时间'],
    rows: matches.map(match => [sourceNames[match.source], match.entity_value, match.evidence_refs.length, match.queried_at]) }]
  const appendices = [{ title: '名单及证据明细', headers: ['名单来源', '名单条目 ID', '命中实体', '名单版本', '查询时间', '证据引用'],
    rows: matches.flatMap(match => match.evidence_refs.map((ref: string) =>
      [sourceNames[match.source], match.entry_id, match.entity_value, match.list_version, match.queried_at, ref])) }]
  const summary = { matches: matches.map(match => ({ source: match.source, entity_value: match.entity_value,
    evidence_refs_nums: match.evidence_refs.length, queried_at: match.queried_at })) }
  return terminal(run, { fast: true, synopsis, sections, appendices, summary }, analyzedAt)
}

export function fullTerminal(run: Value, analyzedAt = new Date().toISOString()) {
  const raw = run.result
  const { observed_path, possible_next_steps } = raw.attack_chain_speculation
  const key_claims = raw.key_claims.map(({ claim, result }: Value) => ({ claim, result }))
  const sections: Section[] = [
    { title: '主张与结论', headers: ['研判目标', '主张结论', '置信度', '攻击阶段', '技术', '次要发现'],
      rows: [[raw.primary_claim.type, raw.primary_claim.result, raw.confidence_score, raw.attack_stage,
        [raw.technique, raw.technique_name].filter(Boolean).join(' '), raw.secondary_findings?.description]] },
    { title: '已验证事实', headers: ['编号', '事实', '来源'],
      rows: raw.verified_facts.map(({ id, fact, source }: Value) => [id, fact, sourceNames[source]]) },
    { title: '已观察路径', headers: ['事实编号', '描述'],
      rows: observed_path.map(({ fact_refs, description }: Value) => [fact_refs.join('、'), description]) },
    { title: '可能后续行为', headers: ['技术', '名称', '推测'],
      rows: possible_next_steps.map(({ technique, technique_name, description }: Value) => [technique, technique_name, description]) },
    { title: '支持证据', headers: ['主张', '来源', '字段'],
      rows: raw.key_claims.flatMap(({ claim, evidence }: Value) => evidence.map(({ source, field }: Value) => [claim, sourceNames[source], field])) },
    { title: '反证与取证限制', headers: ['主题', '说明'],
      rows: [...raw.counter_evidence.map(({ claim, fact }: Value) => [claim, fact]),
        ...(raw.uncertainty_notes ? [['不确定性', raw.uncertainty_notes]] : [])] },
    { title: '推荐处置', headers: ['优先级', '动作', '已观察目标', '理由'],
      rows: raw.recommended_actions.map(({ priority, action, target, reason }: Value) => [priority, action, target, reason]) },
    { title: '规则优化建议', headers: ['层级', '建议', '影响范围'],
      rows: raw.rule_optimization_suggestions.map(({ rule_level, suggestion, impact_scope }: Value) => [rule_level, suggestion, impact_scope]) },
  ]
  const appendices = [{ title: '同案原始证据', headers: ['引用', '五源来源', '字段', '冻结原值'],
    rows: [...(run.fact_evidence ?? []).map(({ id, source, field, value }: Value) => [id, sourceNames[source], field, value]),
      ...raw.key_claims.flatMap(({ claim, evidence }: Value) => evidence.map(({ source, field, value }: Value) => [claim, sourceNames[source], field, value])),
      ...raw.counter_evidence.map(({ claim, source, field, value }: Value) => [claim, sourceNames[source], field, value])] },
    { title: 'SOC 取证回执', headers: ['阶段或来源', '操作', '原因'],
      rows: (run.evidence_gaps ?? []).map(({ source, operation, reason }: Value) => [source, operation, reason]) }]
  const { reasoning_summary, verified_facts, primary_claim, confidence_score, attack_stage, technique, technique_name, secondary_findings,
    uncertainty_notes, rule_optimization_suggestions, recommended_actions } = raw
  const summary = { reasoning_summary, verified_facts, primary_claim, confidence_score, attack_stage, technique, technique_name, secondary_findings,
    uncertainty_notes, rule_optimization_suggestions, recommended_actions, key_claims }
  return terminal(run, { synopsis: raw.reasoning_summary, sections, appendices, summary }, analyzedAt)
}
