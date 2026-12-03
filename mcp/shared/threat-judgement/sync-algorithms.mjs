import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [repository, mode, source, ...extra] = process.argv.slice(2)
if (!repository || !['--write', '--check'].includes(mode) || !/^(?:candidate|[0-9a-f]{40})$/.test(source ?? '') || extra.length) {
  throw new Error('用法：node mcp/shared/threat-judgement/sync-algorithms.mjs <业务仓> --write|--check candidate|<完整提交>')
}
const agent = 'agents/security-operations-expert'
const path = `${agent}/assets/threat-judgement`
const git = (...args) => execFileSync('git', ['-C', repository, ...args])
const head = git('rev-parse', 'HEAD').toString().trim()
// 旧冻结包的来源提交仍从迁移前的路径核对。
const sourcePath = source === 'candidate' || git('ls-tree', source, '--', path).length
  ? path : `${agent}/dsh/managed/threat-judgement`
const read = leaf => source === 'candidate' ? readFileSync(join(resolve(repository), sourcePath, leaf))
  : git('show', `${source}:${sourcePath}/${leaf}`)
const files = [
  'composition_pipeline.py', 'domain_projection.py', 'entity_references.py',
  'evidence_collection.py', 'fact_attributes.py', 'fast_classification.py', 'forced_output_contract.py',
  'fusion_contract.py', 'fusion_pipeline.py', 'incident_scope.py', 'mcp_gateway.py',
  'frozen_evidence.py', 'judgement_validation.py', 'model_input_compaction.py', 'report.css',
  'result_delivery.py', 'result_processing.py', 'result_storage.py', 'rule-review-policy.json', 'rule_gate.py',
  'rule_report.py', 'rule_response.py', 'rule_validation.py',
].sort()
const hash = createHash('sha256')
const entries = Object.fromEntries(files.map(name => {
  const bytes = read(name), text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Error(`源文件不是无损 UTF-8：${name}`)
  hash.update(name).update('\0').update(bytes)
  return [name, text]
}))
const packet = { source: 'business:security-operations-expert', base_commit: source === 'candidate' ? head : source,
  candidate: source === 'candidate', sha256: hash.digest('hex'), files: entries }
const content = JSON.stringify(packet) + '\n'
const output = new URL('./algorithms.generated.json', import.meta.url)
if (mode === '--write') writeFileSync(output, content)
else if (readFileSync(output, 'utf8') !== content) throw new Error('包内生成物与所选算法来源不一致')
console.log(JSON.stringify({ ...packet, files: files.length }))
