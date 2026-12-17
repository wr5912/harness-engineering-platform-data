import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

type ObjectValue = Record<string, unknown>
const folder = dirname(fileURLToPath(import.meta.url))
const object = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))
const file = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true
const directory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

function inside(base: string, path: string) {
  const rel = relative(base, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith(sep)
}

function namedField(object: ObjectValue, first: string, second: string, fallback: unknown) {
  if (Object.hasOwn(object, first)) return object[first]
  return Object.hasOwn(object, second) ? object[second] : fallback
}

function sourceFiles(root: string): string[] {
  const items: string[] = []
  if (file(join(root, 'flow.json'))) items.push(join(root, 'flow.json'))
  const src = join(root, 'src')
  if (!directory(src)) return items
  if (!inside(realpathSync(root), realpathSync(src))) throw new Error('composition_source_outside_catalog')
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (entry.isFile() || entry.isSymbolicLink() && file(path)) items.push(path)
  }
  return items
}

function publicationFiles(dir: string, published: unknown): string[] {
  if (!object(published) || published.engine !== 'lfx' || typeof published.flowDigest !== 'string'
    || !/^[a-f0-9]{64}$/.test(published.flowDigest)) return []
  const fixed = join(dir, 'versions', published.flowDigest)
  return ['bundle.json', 'bundle.asset.json'].map(name => join(fixed, name)).filter(file)
}

/** 闭包由相对路径、NUL 和原文件字节按稳定次序构成，源码只作为字节读取。 */
function closureDigest(base: string, files: string[]): string | null {
  if (!files.length) return null
  const actualBase = realpathSync(base)
  const paths = files.map(path => {
    if (!inside(actualBase, realpathSync(path))) throw new Error('composition_source_outside_catalog')
    return [relative(base, path).split(sep).join('/'), path] as const
  })
  const hash = createHash('sha256')
  for (const [name, path] of paths.sort(([a], [b]) => compare(a, b))) {
    hash.update(name).update('\0').update(readFileSync(path)).update('\0')
  }
  return 'sha256:' + hash.digest('hex')
}

function dependencies(config: ObjectValue): string[] {
  const connections = object(config.connections) ? Object.values(config.connections) : []
  const ids = new Set(connections.filter((id): id is string => typeof id === 'string' && id.length > 0))
  const fixed = object(config.options) ? config.options.fixedDependencies : undefined
  for (const item of Array.isArray(fixed) ? fixed : []) {
    if (!object(item) || typeof item.compositionId !== 'string') continue
    const version = Object.hasOwn(item, 'versionId') ? item.versionId : 'unknown'
    ids.add(`composition:${item.compositionId}@${version}`)
  }
  return [...ids].sort(compare)
}

function describe(root: string, id: string, path: string | null) {
  const base = join(root, 'compositions')
  const dir = join(base, id)
  const source = path === null ? join(dir, 'composition.json') : resolve(root, path)
  if (!inside(base, dir) || !inside(base, source) || dir === base
    || directory(dir) && !inside(realpathSync(base), realpathSync(dir))
    || file(source) && !inside(realpathSync(base), realpathSync(source))) {
    return { id, path, status: 'invalid', errors: ['composition_source_outside_catalog'] }
  }
  const files = sourceFiles(dir)
  const missing = !directory(dir) ? 'composition_directory_missing' : !file(source) ? 'composition_file_missing' : undefined
  if (missing) return { id, path, status: 'unregistered', registered: false, published: false, draft: false,
    published_version_id: null, version_count: 0, requires_llm: 'unknown', external_dependencies: [], side_effects: 'unknown',
    load_status: 'not_loaded', verify_status: 'not_verified', closure_digest: closureDigest(base, files), errors: [missing] }
  let value: unknown
  try { value = read(source) } catch {
    return { id, path, status: 'invalid', errors: ['composition_invalid:invalid_json'] }
  }
  if (!object(value)) return { id, path, status: 'invalid', errors: ['composition_invalid:object_expected'] }
  const frozen = publicationFiles(dir, value.published)
  return { id, path, ...definitionFields(value, files.length > 0, frozen.length > 0, id), load_status: 'not_loaded', verify_status: 'not_verified',
    closure_digest: closureDigest(base, [source, ...files, ...frozen]) }
}

function publicationErrors(value: ObjectValue, published: ObjectValue | undefined, hasFrozen: boolean) {
  if (!published) return []
  const errors: string[] = []
  if (published.engine === 'lfx' && !hasFrozen) errors.push('published_asset_missing')
  if (!value.publishedVersionId) errors.push('published_version_id_missing')
  if (typeof published.publishedAt !== 'string') errors.push('published_at_missing')
  return errors
}

/** 对象元数据独立于包含它的磁盘目录与字节摘要。 */
function definitionFields(value: ObjectValue, hasSource: boolean, hasFrozen: boolean, id: string) {
  const published = object(value.published) ? value.published : undefined
  const draft = object(value.draft) ? value.draft : undefined
  const config = published ?? draft ?? {}
  const errors: string[] = []
  if (value.id !== id) errors.push('composition_id_mismatch')
  if (!hasSource && (draft || !hasFrozen)) errors.push('runtime_source_missing')
  errors.push(...publicationErrors(value, published, hasFrozen))
  const defaultEffect = config.readonly === true ? 'read_only' : config.readonly === false ? 'write' : 'unknown'
  return { status: published ? 'published' : draft ? 'draft' : 'registered', registered: true,
    published: Boolean(published), draft: Boolean(draft), published_version_id: value.publishedVersionId ?? null,
    version_count: Array.isArray(value.versions) ? value.versions.length : 0, tool_name: config.toolName ?? null,
    kind: config.kind ?? null, requires_llm: namedField(config, 'requires_llm', 'requiresLlm', 'unknown'),
    external_dependencies: dependencies(config), side_effects: namedField(config, 'side_effects', 'sideEffects', defaultEffect),
    errors }
}

export function buildManifest(root = folder) {
  const base = join(root, 'compositions')
  const entries: ReturnType<typeof describe>[] = []
  const errors: string[] = []
  const indexed = new Set<string>()
  function add(id: string, path: string | null) {
    const entry = describe(root, id, path)
    entries.push(entry)
    if (path !== null || entry.status !== 'unregistered') errors.push(...entry.errors.map(error => id + ':' + error.split(':', 1)[0]))
  }
  let index: unknown
  try { index = read(join(root, 'compositions.json')) } catch { throw new Error('index_invalid') }
  if (!object(index) || index.compositions !== undefined && !Array.isArray(index.compositions)) throw new Error('index_invalid')
  for (const item of index.compositions ?? []) {
    if (!object(item) || typeof item.id !== 'string' || typeof item.path !== 'string') { errors.push('index_entry_invalid'); continue }
    if (indexed.has(item.id)) errors.push(item.id + ':duplicate_index_entry')
    indexed.add(item.id)
    add(item.id, item.path)
  }
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (directory(join(base, entry.name)) && !indexed.has(entry.name)) add(entry.name, null)
  }
  entries.sort((a, b) => compare(a.id, b.id))
  return { schema_version: 'mcp-catalog/v1', source: 'mcp/compositions.json plus composition runtime assets',
    generated_by: 'mcp/validate-catalog.mts', compositions: entries, registered_count: entries.filter(item => item.registered).length,
    published_count: entries.filter(item => item.published).length, draft_count: entries.filter(item => item.draft).length,
    unregistered_count: entries.filter(item => item.status === 'unregistered').length, errors: errors.sort(compare), valid: !errors.length }
}

function cli(args: string[]) {
  if (args.includes('--help') || args.includes('-h')) { console.log('用法：node mcp/validate-catalog.mts [--json]'); return 0 }
  if (args.some(arg => arg !== '--json')) { console.error('不支持的参数'); return 2 }
  const value = buildManifest()
  if (args.includes('--json')) console.log(JSON.stringify(value, null, 2))
  else {
    console.log(`MCP catalog: registered=${value.registered_count} published=${value.published_count} draft=${value.draft_count} unregistered=${value.unregistered_count}`)
    for (const error of value.errors) console.log('ERROR ' + error)
  }
  return value.valid ? 0 : 1
}

if (import.meta.main) {
  try { process.exitCode = cli(process.argv.slice(2)) }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
