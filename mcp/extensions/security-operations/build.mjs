import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { access, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const directory = dirname(fileURLToPath(import.meta.url))
const programRoot = process.env.HARNESS_PROGRAM_ROOT ? realpathSync(process.env.HARNESS_PROGRAM_ROOT) : undefined
if (!programRoot) throw new Error('构建扩展需要 HARNESS_PROGRAM_ROOT')
const assetRoot = process.env.HARNESS_ASSET_ROOT
if (!assetRoot) throw new Error('构建扩展需要 HARNESS_ASSET_ROOT')
const programRequire = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
function programModuleFile(owner, specifier) {
  const resolveFromOwner = createRequire(join(programRoot, 'packages/host', owner, 'package.json'))
  const file = realpathSync(resolveFromOwner.resolve(specifier))
  if (!file.startsWith(programRoot + sep)) throw new Error(`扩展依赖不属于当前程序根：${specifier}`)
  return file
}
if (process.argv.includes('--path')) {
  const managerHomeFile = programModuleFile('hep-context', '@harness-engineering-platform/hep-context/manager-home')
  const { managerHome } = await import(pathToFileURL(managerHomeFile).href)
  const sources = JSON.parse(await readFile(join(managerHome(assetRoot), 'profiles/harness-platform/harness-platform.sources.json'), 'utf8'))
  const records = (sources.extensions ?? []).filter(item => item?.id === 'security-operations-compositions')
  if (records.length !== 1 || typeof records[0].output !== 'string') throw new Error('组合扩展没有已构建制品记录；请先运行平台 prepare')
  const output = resolve(assetRoot, records[0].output), path = relative(assetRoot, output)
  if (!['.hep/state/build-cache/', '.hep/state/mcp/build-cache/'].some(prefix => path.startsWith(prefix))) throw new Error('组合扩展制品不属于当前数据工作区')
  await access(join(output, 'plugin.js'))
  process.stdout.write(output + '\n')
  process.exit(0)
}
const data = join(assetRoot, 'mcp')
const businessModuleFile = programModuleFile('hep-assets', '@harness-engineering-platform/hep-assets/business-module')
const { ASSET_ALERTS_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, REPORT_DOCUMENT_IMPORT, assertReportModuleImports,
  businessModule, reportModuleBindings } = await import(pathToFileURL(businessModuleFile).href)
const workflowImportsFile = programModuleFile('hep-mcp', '@harness-engineering-platform/hep-mcp/workflow-imports')
const { workflowImports, workflowSourceDirectory } = await import(pathToFileURL(workflowImportsFile).href)
const { modules, unresolved, aliases: reportAliases } = reportModuleBindings(assetRoot)
const extensionLeaves = [
  [ASSET_ALERTS_IMPORT, '资产告警'],
  [DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, '诊断提议提示词'],
]
  .map(([specifier, label]) => ({ specifier, label, ...businessModule(assetRoot, specifier) }))
if (unresolved.has(REPORT_DOCUMENT_IMPORT)) throw unresolved.get(REPORT_DOCUMENT_IMPORT)
const fixedSources = new Map([...modules.values(), ...extensionLeaves].map(entry => [entry.file, 'business/' + entry.path]))
const fixedRoots = Object.fromEntries([...fixedSources].map(([file, name]) => [name, file]))
const imports = workflowImports(programRoot, assetRoot)
const aliases = { ...imports.aliases, ...reportAliases }
const workflowFiles = new Set([...modules.values()].map(entry => entry.file))
const workflowCompilerInputs = [workflowImportsFile, ...imports.declarations]
const sourceRoots = { program: programRoot, 'data/mcp/extensions/security-operations': directory, data: assetRoot }
const sourceTreeDigestFile = programModuleFile('hep-context', '@harness-engineering-platform/hep-context/source-tree-digest')
const { sourceTreeDigest } = await import(pathToFileURL(sourceTreeDigestFile).href)
const { readCompositions } = await import(join(programRoot, 'packages/host/hep-mcp/contracts/composition-catalog.ts'))
async function digest(paths) {
  const hash = createHash('sha256')
  async function visit(path, name) {
    const entries = await readdir(path, { withFileTypes: true }).catch(error => error.code === 'ENOTDIR' ? null : Promise.reject(error))
    if (!entries) { hash.update(name).update('\0').update(await readFile(path)); return }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) await visit(join(path, entry.name), `${name}/${entry.name}`)
  }
  for (const path of paths) {
    const fixed = fixedSources.get(path)
    if (fixed) {
      await visit(path, fixed)
      continue
    }
    const origin = Object.entries(sourceRoots).find(([, root]) => path.startsWith(root + sep))
    if (!origin) throw new Error('扩展实现来源不在登记的程序或数据目录中')
    await visit(path, `${origin[0]}/${relative(origin[1], path)}`)
  }
  return hash.digest('hex')
}
const { catalog } = readCompositions(join(data, 'compositions.json'))
const { compositionProvider } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
const socSource = join(directory, 'src/soc.ts')
const workflowEntry = id => join(data, 'compositions', id, 'src', 'index.ts')
const ids = [...new Set(catalog.compositions.flatMap(entry => [entry.draft, entry.published,
  ...(entry.versions ?? []).filter(version => version.legacyContract).map(version => version.config)])
  .filter(config => config?.workflow && config.engine !== 'lfx' && (config.provider
    ? config.provider.namespace === compositionProvider.namespace && config.provider.id === compositionProvider.id
    : compositionProvider.lfxWorkflows.includes(config.workflow))).map(config => config.workflow))].sort()
const { build } = programRequire('esbuild')
const workflowDigests = Object.fromEntries(await Promise.all(ids.map(async id => {
  const own = workflowSourceDirectory(data, id)
  const compiled = await build({ absWorkingDir: data, entryPoints: [workflowEntry(id)], bundle: true,
    write: false, platform: 'node', target: 'node24', format: 'esm', packages: 'external', metafile: true, logLevel: 'silent',
    alias: aliases, external: [...unresolved.keys()] })
  assertReportModuleImports(compiled.metafile, unresolved)
  const paths = Object.keys(compiled.metafile.inputs).map(path => resolve(data, path)).sort()
  for (const path of paths) {
    const file = realpathSync(path)
    if (!workflowFiles.has(file) && !imports.permits(file, own, true)) {
      throw new Error('LFX TypeScript 依赖超出本编排或平台 MCP 框架，业务模块只允许已登记业务导出')
    }
  }
  return [id, sourceTreeDigest({ ...sourceRoots, ...fixedRoots },
    [...paths, ...workflowCompilerInputs, socSource, fileURLToPath(import.meta.url)])]
})))
const frameworkInputs = ['packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml', relative(programRoot, sourceTreeDigestFile),
  'packages/host/hep-mcp/src/workflow-graph.ts']
const compositionContracts = ['composition-catalog.ts', 'composition-config.ts', 'composition-contract.ts',
  'composition-definition.ts', 'composition-queries.ts', 'composition-runtime.ts', 'connections.ts', 'json-canonical.ts']
  .map(file => join(programRoot, 'packages/host/hep-mcp/contracts', file))
const sourceDigest = await digest([
  ...fixedSources.keys(),
  businessModuleFile,
  join(directory, 'src'),
  ...ids.map(id => join(data, `compositions/${id}/src`)),
  fileURLToPath(import.meta.url),
  ...workflowCompilerInputs,
  join(directory, 'package.json'),
  ...frameworkInputs.map(path => join(programRoot, path)),
  ...compositionContracts,
  join(programRoot, 'packages/host/hep-evaluation/contracts/model-attempt.ts'),
])
const output = join(assetRoot, '.hep/state/mcp/build-cache', sourceDigest)
const pluginFile = join(output, 'plugin.js')
const define = { __MCP_BUILD_DIGEST__: JSON.stringify(sourceDigest), __WORKFLOW_DIGESTS__: JSON.stringify(workflowDigests),
  __COMPOSITION_PROVIDER__: JSON.stringify(compositionProvider) }
const compiled = await build({ absWorkingDir: programRoot, entryPoints: [join(directory, 'src/index.ts')], outfile: pluginFile,
  bundle: true, write: false, metafile: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external', logLevel: 'silent',
  alias: { ...aliases, ...Object.fromEntries(extensionLeaves.map(({ specifier, file }) => [specifier, file])) },
  define,
  plugins: [{ name: 'mcp-contract', setup(builder) {
    builder.onResolve({ filter: /^@mcp\/workflows$/ }, () => ({ path: 'workflows', namespace: 'registered-workflows' }))
    builder.onLoad({ filter: /.*/, namespace: 'registered-workflows' }, () => ({ contents:
      ids.map((id, index) => `import { create as workflow${index} } from ${JSON.stringify(workflowEntry(id))}`).join('\n')
      + `\nexport default {${ids.map((id, index) => `${JSON.stringify(id)}:workflow${index}`).join(',')}}`, resolveDir: directory }))
  } }],
})
const compiledInputs = new Map(Object.entries(compiled.metafile.inputs).map(([path, input]) => [resolve(programRoot, path), input]))
const platformManifest = programRequire('./package.json')
const platformDependencies = new Set(['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
  .flatMap(field => Object.keys(platformManifest[field] ?? {})))
for (const { path, external } of Object.values(compiled.metafile.outputs).flatMap(entry => entry.imports)) {
  if (!external || isBuiltin(path)) continue
  const packageName = path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/')
  if (!platformDependencies.has(packageName)) throw new Error(`安全运营扩展引用了未声明的外部依赖：${path}；组合内部模块应随制品打包`)
}
const virtualDefines = new Set(Object.keys(define).map(name => `<define:${name}>`))
for (const { file, label } of extensionLeaves) {
  const input = compiledInputs.get(file)
  if (!input || input.imports.some(entry => !virtualDefines.has(entry.path))) {
    throw new Error(`${label}业务模块必须为无依赖的固定导出`)
  }
}
await mkdir(output, { recursive: true })
await writeFile(pluginFile, compiled.outputFiles[0].contents)
const { name, version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
await writeFile(join(output, 'package.json'), JSON.stringify({ type: 'module', name, version }))
try { await symlink(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(output, 'node_modules'), 'dir') } catch (error) { if (error.code !== 'EEXIST') throw error }
process.stdout.write(output + '\n')
