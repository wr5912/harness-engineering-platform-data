import { reportStyle } from './report-style.ts'

type Value = Record<string, any>

const empty = '本次结果未列出'
const sectionNote = (value: string) => '<p class="section-note">' + value + '</p>'
const present = (value: unknown) => value !== undefined && value !== null && value !== ''

function jsonText(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(jsonText).join(', ') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).map(([key, item]) => JSON.stringify(key) + ': ' + jsonText(item)).join(', ') + '}'
  }
  if (typeof value === 'number') return String(value).replace(/e([+-])(\d)$/u, 'e$10$2')
  return JSON.stringify(value) ?? 'null'
}

function text(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value && typeof value === 'object') return jsonText(value)
  return value == null ? '未提供' : String(value)
}

const escape = (value: unknown) => text(value).replace(/[&<>"']/gu, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' })[char]!)
const multiline = (value: unknown) => escape(value).replaceAll('\n', '<br>')
const heading = (value: string) => '<h2>' + value + '</h2>'
const field = (label: string, value: unknown) => '<p><strong>' + label + '：</strong> ' + escape(value) + '</p>'
const paragraph = (value: unknown) => '<p>' + multiline(value) + '</p>'

function table(headers: string[], rows: unknown[][], widths?: string[]) {
  if (!rows.length) return paragraph(empty)
  const cols = widths ? '<colgroup>' + widths.map(width => width ? '<col style="width:' + width + '">' : '<col>').join('') + '</colgroup>' : ''
  return '<div class="table-wrap"><table>' + cols + '<thead><tr>' +
    headers.map(header => '<th>' + escape(header) + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(row => '<tr>' + row.map(value => '<td>' + multiline(value) + '</td>').join('') + '</tr>').join('') +
    '</tbody></table></div>'
}

const color = (verdict: unknown) => verdict === '误报' ? 'benign' : verdict === '真实告警' ? 'danger' : 'uncertain'

function hero(run: Value, analyzedAt: string) {
  const raw = run.result
  const time = analyzedAt?.trim().replace(/\+00:00$/u, '').replaceAll('T', ' ').replaceAll('Z', '')
  const rows = [['研判结论', raw.verdict], ['研判时间', time ? time + ' UTC' : '未记录'],
    ['事件 ID', run.incident_id], ['置信度', raw.confidence_score]]
  return '<section class="hero ' + color(raw.verdict) + '"><div class="hero-meta">' +
    rows.map(([label, value]) => '<div class="kv-row"><span class="kv-label">' + label + '</span><span class="kv-value' +
      (label === '研判结论' ? ' verdict' : '') + '">' + escape(value) + '</span></div>').join('') +
    '</div><div class="hero-summary"><div class="verdict-label">推理摘要</div><p class="hero-summary-text">' +
    multiline(raw.reasoning_summary) + '</p></div></section>'
}

function metrics(run: Value) {
  const { verified_facts, key_claims, counter_evidence } = run.result
  const rows = [['已观察事实', verified_facts.length], ['研判主张', key_claims.length],
    ['反向证据', counter_evidence.length], ['证据引用', key_claims.reduce((count: number, row: Value) => count + row.evidence.length, 0)],
    ['取证来源', new Set(verified_facts.map((row: Value) => row.source).filter(Boolean)).size],
    ['MCP 调用', run.mcp_calls], ['MCP 失败', run.mcp_failures]]
  return '<section class="metrics">' + rows.map(([label, value]) =>
    '<div class="metric"><b>' + escape(value) + '</b><span>' + label + '</span></div>').join('') + '</section>'
}

function attackChain(raw: Value) {
  const chain = raw.attack_chain_speculation ?? {}
  const nodes: string[] = []
  const add = (kind: string, badge: string, description: unknown, refs: string) => {
    nodes.push('<div class="node ' + kind + '"><b>' + (nodes.length + 1) + ' · ' + badge + '</b><small>' +
      escape(description) + '</small>' + (refs ? '<small>' + escape(refs) + '</small>' : '') + '</div>')
  }
  for (const step of chain.observed_path ?? []) {
    add('observed', '事实', step.description, step.fact_refs?.length ? '引用 ' + step.fact_refs.join('、') : '')
  }
  for (const step of chain.possible_next_steps ?? []) {
    add('speculative', '推测', step.description, [step.technique, step.technique_name].filter(present).join(' · '))
  }
  const facts = new Map(raw.verified_facts.map((row: Value) => [row.id, row.fact]))
  const cards = (chain.supporting_evidence ?? []).map((ref: string) =>
    '<div class="action-card"><div class="action-title">攻击链依据 · ' + escape(ref) + '</div>' +
    (facts.has(ref) ? '<div class="action-reason">' + escape(facts.get(ref)) + '</div>' : '') + '</div>').join('')
  const path = nodes.length ? '<div class="path">' + nodes.join('<span class="arrow">➜</span>') +
    '</div><div class="chain-legend">蓝色：已观察事实　灰色虚线：可能的下一步（推测，尚未观察到）</div>' : sectionNote(empty)
  return path + (cards ? '<div class="action-list">' + cards + '</div>' : '')
}

function evidenceAppendix(claims: Value[]) {
  let index = 0
  const cards = claims.flatMap(claim => claim.evidence.map((row: Value) => {
    const title = '证据引用 ' + ++index + ' · ' + text(row.source) + ' · ' + text(row.field)
    const note = '关联主张：' + text(claim.claim) + (present(claim.result) ? '（判断：' + text(claim.result) + '）' : '')
    return '<div class="appendix-item"><div class="appendix-title">' + escape(title) +
      '</div><div class="evidence">' + escape(row.value) + '</div><p class="appendix-note">' + escape(note) + '</p></div>'
  }))
  return cards.length ? '<div class="appendix">' + cards.join('') + '</div>' : sectionNote(empty)
}

function actions(actions: Value[]) {
  if (!actions.length) return sectionNote(empty)
  const cards = actions.map(({ target, priority, action, reason }) => {
    const priorityClass = ['P1', 'P2', 'P3'].includes(priority) ? priority.toLowerCase() : 'unknown'
    const badges = target && typeof target === 'object' ? [
      target.host_name && '主机 ' + text(target.host_name),
      target.ip && text(target.ip) + (target.port ? ':' + text(target.port) : ''),
      target.asset_id && '资产ID ' + text(target.asset_id),
    ].filter(Boolean) : target ? [target] : []
    return '<div class="action-card"><div class="action-head"><span class="priority ' + priorityClass + '">' + escape(priority) +
      '</span><div class="action-title">' + escape(action) + '</div></div>' +
      (badges.length ? '<div class="target-badges">' + badges.map(badge => '<span class="badge">' + escape(badge) + '</span>').join('') + '</div>' : '') +
      (present(reason) ? '<div class="action-reason">' + escape(reason) + '</div>' : '') + '</div>'
  })
  return '<div class="action-list">' + cards.join('') + '</div>'
}

function ruleSuggestions(rows: Value[]) {
  if (!rows.length) return field('规则建议', '本轮未列出规则优化建议；不据此认定规则无需优化或建议阶段成功。')
  return rows.map(row => field('规则层级', row.rule_level) + field('优化建议', row.suggestion) +
    field('影响范围', row.impact_scope)).join('')
}

function fullView(raw: Value) {
  const secondary = raw.secondary_findings
  const stage = raw.attack_chain_speculation?.current_stage
  return heading('核心判断') + field('原始主张', raw.primary_claim?.type) + field('主张判断', raw.primary_claim?.result) +
    field('其他攻击发现', secondary == null ? '无' : text(secondary.type) + ' · ' + text(secondary.description)) +
    [['攻击阶段', raw.attack_stage], ['攻击技术', raw.technique], ['技术名称', raw.technique_name]]
      .map(([label, value]) => field(label, typeof value === 'string' && value.trim() ? value : '无')).join('') +
    heading('攻击链分析') + (present(stage) ? field('当前阶段', stage) : '') + attackChain(raw) +
    heading('已观察事实') + table(['事实 ID', '事实描述', '来源'], raw.verified_facts.map((row: Value) => [row.id, row.fact, row.source]), ['76px', '', '110px']) +
    heading('研判依据与缺口') + table(['主张', '判断', '权重'], raw.key_claims.map((row: Value) => [row.claim, row.result, row.weight])) +
    field('反向证据', raw.counter_evidence.length ? '见下表' : empty) +
    (raw.counter_evidence.length ? table(['受影响主张', '反向事实', '来源', '字段路径', '证据值'],
      raw.counter_evidence.map((row: Value) => [row.claim, row.fact, row.source, row.field, row.value])) : '') +
    field('不确定性', raw.uncertainty_notes) +
    heading('处置建议') + sectionNote('以下为研判建议，尚未执行任何处置。') + actions(raw.recommended_actions) +
    heading('规则优化建议') + ruleSuggestions(raw.rule_optimization_suggestions) +
    heading('证据引用明细') + evidenceAppendix(raw.key_claims) +
    paragraph('历史研判查询当前尚未接入；五源结构不表示每个来源都有实际证据。') +
    paragraph('置信度表示当前结论的可信程度，不是恶意概率。')
}

function fastView(run: Value, sources: Record<string, string>) {
  const raw = run.result
  return field('结论', raw.verdict) + field('快速研判', '是') + field('事件 ID', run.incident_id) + heading('名单命中依据') +
    table(['名单来源', '命中实体', '引用条数', '查询时间'],
      raw.matches.map((row: Value) => [sources[row.source], row.entity_value, row.evidence_refs.length, row.queried_at])) +
    paragraph('引用条数按每条命中分别统计，不代表独立告警数。该结论由名单规则生成，未进行完整行为研判。') +
    heading('名单及证据明细') + raw.matches.map((row: Value, index: number) =>
      field('命中序号', index + 1) + field('来源', row.source) + field('名单条目 ID', row.entry_id) +
      field('命中实体', row.entity_value) + field('名单版本', row.list_version) + field('查询时间', row.queried_at) +
      table(['引用序号', '证据引用'], row.evidence_refs.map((ref: string, offset: number) => [offset + 1, ref]))).join('')
}

export function reportHtml(run: Value, analyzedAt: string, sources: Record<string, string>) {
  const fast = run.route === 'fast_classification'
  const content = fast ? fastView(run, sources) : hero(run, analyzedAt) + metrics(run) + fullView(run.result)
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<title>威胁事件研判报告</title><style>' + reportStyle + '</style></head><body><main class="paper ' +
    color(run.result.verdict) + '"><h1>威胁事件' + (fast ? '快速' : '完整') + '研判报告</h1>' +
    content + field('事件编号', run.incident_id) + '</main></body></html>'
}
