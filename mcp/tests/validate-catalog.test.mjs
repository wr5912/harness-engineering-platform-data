import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildManifest } from '../validate-catalog.mts'

const root = fileURLToPath(new URL('../', import.meta.url))
const put = (path, obj) => writeFileSync(path, JSON.stringify(obj))
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'zz-test-mcp-catalog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'compositions'))
  return dir
}

test('清单与当前登记、独立 CLI 和发布元数据逐对象一致', () => {
  const manifest = buildManifest(root)
  assert.deepEqual(manifest.errors, [])
  const index = JSON.parse(readFileSync(join(root, 'compositions.json'), 'utf8')).compositions
  const entries = new Map(manifest.compositions.map(item => [item.id, item]))
  assert.equal(entries.size, manifest.compositions.length)
  assert.deepEqual(new Set(index.map(item => item.id)), new Set(manifest.compositions.filter(item => item.registered).map(item => item.id)))
  for (const state of ['registered','published','draft','unregistered']) {
    assert.equal(manifest[state + '_count'], manifest.compositions.filter(c => state === 'unregistered' ? c.status === state : c[state]).length)
  }
  assert.equal(entries.has('inspection-status'), false)
  assert.equal(entries.get('xx-device-policy').status, 'draft')
  assert.equal(entries.get('asset-discovery').status, 'published')
  assert.deepEqual(entries.get('asset-discovery').external_dependencies, ['ai-soc-master'])
  assert.match(entries.get('inspection-baseline').closure_digest, /^sha256:[a-f0-9]{64}$/)
  const cli = spawnSync(process.execPath, [join(root, 'validate-catalog.mts'), '--json'], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.deepEqual(JSON.parse(cli.stdout), manifest)
})

test('闭包读取元数据和原始字节，嵌套依赖排序、孤儿待查和异常登记分别保留', t => {
  const dir = fixture(t), id = 'zz-test-ledger', base = join(dir, 'compositions', id)
  mkdirSync(join(base, 'src/sub'), { recursive: true })
  const metadata = { id, published: { publishedAt: '2026-12-07', connections: {b:'b',a:'a'}, options: {fixedDependencies:[{compositionId:'read',versionId:'v1'}]}, readonly: true }, versions: [1], publishedVersionId: 'v1' }
  put(join(base, 'composition.json'), metadata)
  writeFileSync(join(base, 'src/sub/β.ts'), 'throw new Error("源码不能被执行")\n')
  writeFileSync(join(base, 'flow.json'), '{}')
  const index = { id, path: 'compositions/' + id + '/composition.json' }
  put(join(dir, 'compositions.json'), {compositions:[index]})
  mkdirSync(join(dir, 'compositions', 'zz-test-orphan'))
  const manifest = buildManifest(dir)
  assert.equal(manifest.valid, true)
  const registered = manifest.compositions[0]
  assert.deepEqual(registered.external_dependencies, ['a','b','composition:read@v1'])
  assert.equal(registered.side_effects, 'read_only')
  const hash = createHash('sha256')
  for (const relative of ['composition.json','flow.json','src/sub/β.ts']) hash.update(id + '/' + relative + '\0').update(readFileSync(join(base, relative))).update('\0')
  assert.equal(registered.closure_digest, 'sha256:' + hash.digest('hex'))
  assert.equal(manifest.unregistered_count, 1)
  assert.equal(manifest.compositions[1].status, 'unregistered')
  put(join(dir, 'compositions.json'), {compositions:[index,index,{}, {id:'zz-missing',path:'compositions/zz-missing/composition.json'}]})
  assert.deepEqual(buildManifest(dir).errors, ['index_entry_invalid','zz-missing:composition_directory_missing',id+':duplicate_index_entry'].sort())
  writeFileSync(join(base, 'composition.json'), '{')
  assert.ok(buildManifest(dir).errors.includes(id + ':composition_invalid'))
  put(join(base, 'composition.json'), {id:'other',published:{}})
  rmSync(join(base, 'src'), {recursive:true})
  rmSync(join(base, 'flow.json'))
  const invalid=buildManifest(dir).compositions.find(item=>item.id===id)
  assert.deepEqual(invalid.errors,['composition_id_mismatch','runtime_source_missing','published_version_id_missing','published_at_missing'])
})

test('越出目录的入口和源码链接被拒绝，错误回执不携带 JSON 原文', t => {
  const dir = fixture(t)
  const root = join(dir, 'compositions/synthetic')
  mkdirSync(root)
  const external = join(dir, 'unrelated.json')
  writeFileSync(external, 'private-fixture-value')
  const index = join(dir, 'compositions.json')
  put(index, {compositions:[{id:'synthetic',path:'unrelated.json'}]})
  assert.deepEqual(buildManifest(dir).errors, ['synthetic:composition_source_outside_catalog'])
  put(index, {compositions:[{id:'synthetic',path:'compositions/synthetic/composition.json'}]})
  symlinkSync(external, join(root, 'composition.json'))
  assert.deepEqual(buildManifest(dir).errors, ['synthetic:composition_source_outside_catalog'])
  rmSync(join(root, 'composition.json'))
  writeFileSync(join(root, 'composition.json'), 'private-fixture-value')
  const invalid = buildManifest(dir)
  assert.deepEqual(invalid.errors, ['synthetic:composition_invalid'])
  assert.doesNotMatch(JSON.stringify(invalid), /private-fixture-value/)
  put(join(root, 'composition.json'), {id:'synthetic'})
  symlinkSync(dir, join(root, 'src'))
  assert.throws(() => buildManifest(dir), /composition_source_outside_catalog/)
})

test('当前冻结包可单独登记，仍在编辑的草稿须有源码', t => {
  const dir = fixture(t), id = 'zz-test-frozen', base = join(dir, 'compositions', id), digest = 'a'.repeat(64)
  const bundle = join(base, 'versions', digest, 'bundle.json')
  mkdirSync(join(bundle, '..'), { recursive: true })
  const metadata = { id, published: { engine: 'lfx', flowDigest: digest, publishedAt: '2026-12-14' }, publishedVersionId: 'v1' }
  put(join(dir, 'compositions.json'), { compositions: [{ id, path: `compositions/${id}/composition.json` }] })
  put(join(base, 'composition.json'), metadata)
  put(bundle, { fixture: 'current-frozen' })
  const current = buildManifest(dir)
  assert.equal(current.valid, true)
  assert.equal(current.draft_count, 0)
  put(bundle, { fixture: 'changed-bytes' })
  assert.notEqual(buildManifest(dir).compositions[0].closure_digest, current.compositions[0].closure_digest)
  put(join(base, 'composition.json'), { ...metadata, draft: { engine: 'lfx' } })
  assert.deepEqual(buildManifest(dir).errors, [id + ':runtime_source_missing'])
})
