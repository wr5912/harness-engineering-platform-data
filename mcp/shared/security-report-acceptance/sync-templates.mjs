#!/usr/bin/env node
// Import exact business Git blobs at build time. No business checkout is needed at runtime.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const commit = '8b3ae70acbac876cb7605bcea6f5ba6fe287c96f'
const base = 'agents/security-operations-expert/dsh/workspace/.agents/skills'
const targets = [
  ['inspection-template.generated.json', 'security-inspection/assets/security-inspection.html', '2c20bbe7ba24092127f5333e7101dd1093291dff15fa7ebf0aa2e4ad830d9dae'],
  ['fault-template.generated.json', 'fault-analysis/assets/fault-diagnosis.html', '66bd9f4f368912d7ba2a63cd5fa9d3e0b52b0aad3fc16c692f40b888c1497168'],
]
const [repository, mode, extra] = process.argv.slice(2)
if (!repository || extra !== undefined || mode !== undefined && mode !== '--check') {
  throw new Error('用法：node sync-templates.mjs <business-agents 路径> [--check]')
}
const digest = value => createHash('sha256').update(value).digest('hex')
for (const [filename, suffix, sha256] of targets) {
  const path = `${base}/${suffix}`
  const raw = execFileSync('git', ['-C', repository, 'show', `${commit}:${path}`])
  const html = raw.toString('utf8')
  if (!raw.equals(Buffer.from(html)) || digest(raw) !== sha256) throw new Error(`固定业务模板不是预期的 UTF-8 文件：${path}`)
  const source = `business:security-operations-expert@${commit}`
  const content = JSON.stringify({ source, path, sha256, html }, null, 2) + '\n'
  const output = new URL(filename, import.meta.url)
  if (mode === '--check') {
    if (readFileSync(output, 'utf8') !== content) throw new Error('报告模板快照与固定业务提交不一致')
  } else writeFileSync(output, content)
  console.log(`${sha256}  ${source}:${path}`)
}
