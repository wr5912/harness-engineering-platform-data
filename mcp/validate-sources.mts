import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseDocument } from 'yaml'

type Mapping = Record<string, unknown>
type Report = { valid: boolean; errors: string[]; business_commit?: string; agent_count?: number }
const sourceId = /^business:([a-z0-9]+(?:-[a-z0-9]+)*)@([0-9a-f]{40})$/
const historical = /(?:experiment:|source_experiment|active_experiment|candidate_root|evolution\/experiments)/
const generatedDirectories = new Set(['.git', '.local', '.hep', '.tmp', '.venv', 'venv', 'node_modules', '__pycache__', '.pytest_cache', 'tests'])
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const currentTool = fileURLToPath(import.meta.url)
const isMap = (value: unknown): value is Mapping => value !== null && typeof value === 'object' && !Array.isArray(value)
const failed = (message: string): Report => ({ valid: false, errors: [message] })
const stat = (path: string) => statSync(path, { throwIfNoEntry: false })
const readText = (path: string) => decoder.decode(readFileSync(path))
const display = (value: unknown) => value == null ? 'None' : String(value)

function readYaml(path: string): unknown {
  const document = parseDocument(readText(path), { version: '1.1', uniqueKeys: false, logLevel: 'silent' })
  if (document.errors.length) throw new Error('YAML 无效')
  return document.toJS()
}

function canonicalPath(path: string) {
  try { return realpathSync(path) }
  catch { return resolve(path) }
}

function manifestAgents(path: string): Set<string> {
  if (!stat(path)?.isFile()) throw new Error(`缺少 business manifest: ${path}`)
  let manifest: unknown
  try { manifest = readYaml(path) }
  catch { throw new Error('business manifest YAML 无效') }
  if (!isMap(manifest) || !Array.isArray(manifest.agents)) throw new Error('business manifest agents 无效')
  return new Set(manifest.agents.filter(isMap).flatMap(row => typeof row.agent_id === 'string' ? [row.agent_id] : []))
}

function currentCommit(root: string) {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 4096,
    }).trim()
  } catch { throw new Error(`无法读取 business commit: ${root}`) }
}

function layout(root: string, errors: string[]) {
  for (const name of ['agents', 'deliverables', 'visual-validation']) {
    if (existsSync(join(root, name))) errors.push(`data 不得保留旧业务数据目录: ${name}`)
  }
  const evolution = join(root, 'evolution')
  if (existsSync(join(evolution, 'experiments'))) errors.push('evolution 不得恢复旧 experiments 资产目录')
  for (const name of ['runs', 'evidence', 'decisions']) {
    if (!stat(join(evolution, name))?.isDirectory()) errors.push(`evolution 缺少当前评测运行目录: ${name}`)
  }
}

function fixedAsset(repository: string, source: unknown, agent: string) {
  if (typeof source !== 'string') return false
  const match = sourceId.exec(source)
  if (!match || match[0] !== source || match[1] !== agent) return false
  return ['harness.yaml', 'evaluation.md'].every(file => {
    const object = `${match[2]}:agents/${agent}/${file}`
    try {
      return execFileSync('git', ['--no-replace-objects', '-C', repository, 'cat-file', '-t', object], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 4096,
      }).trim() === 'blob'
    } catch { return false }
  })
}

function access(root: string, business: string, expected: Set<string>, errors: string[]) {
  const path = join(root, 'config', 'business-access.json')
  if (!stat(path)?.isFile()) return
  let value: unknown
  try { value = JSON.parse(readText(path)) }
  catch { errors.push(`业务接入配置 JSON 无效: ${path}`); return }
  const gateway = isMap(value) ? value.gateway : undefined
  if (!isMap(gateway) || !Array.isArray(gateway.instances)) return
  for (const row of gateway.instances) {
    if (!isMap(row) || typeof row.agentId !== 'string' || !expected.has(row.agentId) || !matchesGatewaySource(row, business, row.agentId)) {
      errors.push(`业务实例来源无效: ${display(isMap(row) ? row.instanceId : undefined)}`)
    }
  }
}

function matchesGatewaySource(row: Mapping, business: string, agent: string) {
  return row.identityMode === 'development' && row.sourceId === `business:${row.agentId}`
    || fixedAsset(business, row.sourceId, agent)
}

function* currentInputs(root: string): Generator<string> {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (!entry.isDirectory()) yield path
    else if (!generatedDirectories.has(entry.name)) yield* currentInputs(path)
  }
}

function hasHistoricalSource(path: string) {
  if (['.json', '.js'].includes(extname(path)) && basename(path).includes('bundle')) return false
  try {
    return stat(path)?.isFile() && realpathSync(path) !== currentTool && historical.test(readText(path))
  } catch { return false }
}

export function validate(dataRoot: string, businessRoot: string): Report {
  let expected: Set<string>, commit: string
  try {
    expected = manifestAgents(join(businessRoot, 'manifest.yaml'))
    commit = currentCommit(businessRoot)
  } catch (error) { return failed((error as Error).message) }
  const errors: string[] = []
  layout(dataRoot, errors)
  access(dataRoot, businessRoot, expected, errors)
  for (const root of [join(dataRoot, 'config'), join(dataRoot, 'mcp')]) {
    if (!stat(root)?.isDirectory()) continue
    for (const path of currentInputs(root)) {
      if (hasHistoricalSource(path)) errors.push(`当前 data 输入仍引用旧来源: ${path}`)
    }
  }
  return { valid: errors.length === 0, business_commit: commit, agent_count: expected.size, errors }
}

function main() {
  const { values } = parseArgs({ options: {
    'data-root': { type: 'string', default: fileURLToPath(new URL('../', import.meta.url)) },
    'business-root': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    process.stdout.write('用法：node mcp/validate-sources.mts [--data-root DATA_ROOT] --business-root BUSINESS_ROOT\n')
    return 0
  }
  if (!values['business-root']) throw new Error('缺少必选参数 --business-root')
  const report = validate(canonicalPath(values['data-root']), canonicalPath(values['business-root']))
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  return report.valid ? 0 : 1
}

if (import.meta.main) {
  try { process.exitCode = main() }
  catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 2
  }
}
