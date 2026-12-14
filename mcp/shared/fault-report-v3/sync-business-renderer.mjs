#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const [repository, mode, commit, ...extra] = process.argv.slice(2)
if (!repository || !['--write', '--check'].includes(mode) || !/^[a-f0-9]{40}$/u.test(commit ?? '') || extra.length) {
  throw new Error('用法：node sync-business-renderer.mjs <business-agents 路径> --write|--check <完整业务提交>')
}
const resolved = execFileSync('git', ['-C', repository, 'rev-parse', '--verify', `${commit}^{commit}`], { encoding: 'utf8' }).trim()
if (resolved !== commit) throw new Error('业务来源必须是固定 Git 提交')
const path = 'agents/security-operations-expert/dsh/workspace/.agents/skills/fault-analysis/assets/fault-diagnosis.html'
const bytes = execFileSync('git', ['-C', repository, 'show', `${commit}:${path}`])
const template = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
const renderer = template.match(/<script data-fault-renderer>([\s\S]*?)<\/script>/u)?.[1]
if (!renderer || !template.match(/<script data-fault-runtime>([\s\S]*?)<\/script>/u)) throw new Error('排故模板缺少冻结的展示脚本')
const sha = value => createHash('sha256').update(value).digest('hex')
const source = { source: 'business:security-operations-expert', commit, path, sha256: sha(bytes), rendererSha256: sha(renderer) }
for (const [name, content] of Object.entries({ 'fault-report.html': bytes, 'fault-report-source.json': Buffer.from(JSON.stringify(source, null, 2) + '\n') })) {
  const output = new URL(`../diagnostic/${name}`, import.meta.url)
  if (mode === '--write') writeFileSync(output, content)
  else if (!readFileSync(output).equals(content)) throw new Error(`冻结报告资源与指定业务提交不一致：${name}`)
}
console.log(JSON.stringify(source))
