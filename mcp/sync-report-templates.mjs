#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const agent = 'security-operations-expert'
const owner = `business:${agent}`
const skills = `agents/${agent}/dsh-home/skills`
const sha256 = value => createHash('sha256').update(value).digest('hex')
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n')

function readTemplate(repository, commit, asset) {
  const path = `${skills}/${asset}`
  const bytes = execFileSync('git', ['--no-replace-objects', '-C', repository, 'show', `${commit}:${path}`], { timeout: 8_000 })
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { path, bytes, html, sha256: sha256(bytes) }
}

export function syncReportTemplates(dataRoot, repository, commit, mode = '--check') {
  if (!['--write', '--check'].includes(mode) || !/^[a-f0-9]{40}$/u.test(commit ?? '')) {
    throw new Error('报告模板投影需要完整业务提交和明确的写入或核对模式')
  }
  const resolved = execFileSync('git', ['--no-replace-objects', '-C', repository, 'rev-parse', '--verify', `${commit}^{commit}`],
    { encoding: 'utf-8', timeout: 8_000 }).trim()
  if (resolved !== commit) throw new Error('业务模板来源必须是固定 Git 提交')
  const inspection = readTemplate(repository, commit, 'security-inspection/assets/security-inspection.html')
  if (inspection.html.split('__SECURITY_INSPECTION_DATA__').length !== 2) throw new Error('巡检模板缺少唯一的数据入口')
  const fault = readTemplate(repository, commit, 'fault-analysis/assets/fault-diagnosis.html')
  const renderer = fault.html.match(/<script data-fault-renderer>([\s\S]*?)<\/script>/u)?.[1]
  if (!renderer || !fault.html.match(/<script data-fault-runtime>([\s\S]*?)<\/script>/u)) {
    throw new Error('排故模板缺少冻结的展示脚本')
  }
  const files = {
    'mcp/shared/inspection/report-template.json': json({ source: `${owner}@${commit}`, path: inspection.path, sha256: inspection.sha256, html: inspection.html }),
    'mcp/shared/diagnostic/fault-report.html': fault.bytes,
    'mcp/shared/diagnostic/fault-report-source.json': json({ source: owner, commit, path: fault.path, sha256: fault.sha256, rendererSha256: sha256(renderer) }),
  }
  for (const [name, content] of Object.entries(files)) {
    const output = join(dataRoot, name)
    if (mode === '--write') writeFileSync(output, content)
    else if (!readFileSync(output).equals(content)) throw new Error(`报告模板投影与同批业务提交不一致：${name}`)
  }
  return { commit, inspection: inspection.sha256, fault: fault.sha256 }
}

if (import.meta.main) {
  const [repository, mode, commit, ...extra] = process.argv.slice(2)
  if (!repository || !mode || extra.length) throw new Error('用法：node mcp/sync-report-templates.mjs <业务仓路径> --write|--check <完整业务提交>')
  const data = fileURLToPath(new URL('../', import.meta.url))
  console.log(JSON.stringify(syncReportTemplates(data, repository, commit, mode)))
}
