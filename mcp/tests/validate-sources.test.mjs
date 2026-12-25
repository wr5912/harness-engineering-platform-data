import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { validate } from '../validate-sources.mts'

const entry = fileURLToPath(new URL('../validate-sources.mts', import.meta.url))
const put = (path, value) => writeFileSync(path, JSON.stringify(value))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-current-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = join(root, 'business'), data = join(root, 'data')
  mkdirSync(business)
  writeFileSync(join(business, 'manifest.yaml'), 'agents:\n- agent_id: sample\n')
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', business, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
  }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  mkdirSync(join(business, 'agents/sample'), { recursive: true })
  put(join(business, 'agents/sample/harness.yaml'), { agent: { id: 'sample' } })
  writeFileSync(join(business, 'agents/sample/evaluation.md'), '# 验收\n')
  git('add', '.')
  git('commit', '-m', 'business source')
  const commit = git('rev-parse', 'HEAD')
  for (const path of ['config', 'mcp', 'evolution/runs', 'evolution/evidence', 'evolution/decisions']) {
    mkdirSync(join(data, path), { recursive: true })
  }
  return { business, data, commit, git }
}

function run(data, business) {
  return spawnSync(process.execPath, [entry, '--data-root', data, '--business-root', business], { encoding: 'utf8', timeout: 10_000 })
}

test('生成物、依赖和测试会排除，当前数据的旧来源会报告', t => {
  const { business, data, commit } = fixture(t)
  for (const path of ['.hep/state/build-cache', 'node_modules/dependency', '.venv', '__pycache__', 'tests/fixtures']) {
    const directory = join(data, 'mcp', path)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'plugin.js'), 'const fixture = "experiment:old";\n')
  }
  assert.deepEqual(validate(data, business), { valid: true, business_commit: commit, agent_count: 1, errors: [] })
  const current = join(data, 'mcp/compositions/current/config.json')
  mkdirSync(join(data, 'mcp/compositions/current'), { recursive: true })
  put(current, { source: 'experiment:old' })
  assert.deepEqual(validate(data, business), { valid: false, business_commit: commit, agent_count: 1, errors: [`当前 data 输入仍引用旧来源: ${current}`] })
})

test('实际 CLI 保留通过和失败回执，核对固定业务来源和工作树实例', t => {
  const { business, data, commit, git } = fixture(t)
  const access = join(data, 'config/business-access.json')
  git('commit', '--allow-empty', '-m', '新工作树提交')
  const head = git('rev-parse', 'HEAD')
  put(access, { gateway: { instances: [
    { agentId: 'sample', instanceId: 'sample-dev', sourceId: 'business:sample', identityMode: 'development' },
    { agentId: 'sample', instanceId: 'sample-fixed', sourceId: `business:sample@${commit}` },
  ] } })
  const ready = run(data, business)
  assert.equal(ready.status, 0, ready.stderr)
  assert.deepEqual(JSON.parse(ready.stdout), { valid: true, business_commit: head, agent_count: 1, errors: [] })

  const stale = 'f'.repeat(40)
  put(access, { gateway: { instances: [{ agentId: 'sample', instanceId: 'sample-lab', sourceId: `business:sample@${stale}` },
    { agentId: 'sample', instanceId: 'sample-published', sourceId: 'business:sample', identityMode: 'published' }] } })
  const invalid = run(data, business)
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.deepEqual(JSON.parse(invalid.stdout), {
    valid: false, business_commit: head, agent_count: 1,
    errors: [
      '业务实例来源无效: sample-lab', '业务实例来源无效: sample-published'],
  })
  writeFileSync(join(business, 'manifest.yaml'), 'agents: [\n- agent_id: sample\n')
  const malformed = run(data, business)
  assert.equal(malformed.status, 1, malformed.stderr)
  assert.deepEqual(JSON.parse(malformed.stdout), { valid: false, errors: ['business manifest YAML 无效'] })
})
