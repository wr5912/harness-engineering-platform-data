import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import algorithm from './algorithms.generated.json' with { type: 'json' }

type Value = Record<string, any>
type Callback = (kind: 'soc' | 'model', value: Value, timeout: number) => Promise<unknown>
const MAX_FRAME = 16 * 1024 * 1024
export const algorithmSource = { source: algorithm.source, base_commit: algorithm.base_commit, candidate: algorithm.candidate, sha256: algorithm.sha256 }

export async function openWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'secops-judgement-'))
  // root 由 mkdtemp 原样返回，只清理这一次创建的目录，不接受业务参数路径。
  const close = () => rm(root, { recursive: true, force: true })
  try {
    const hash = createHash('sha256')
    for (const [name, text] of Object.entries(algorithm.files).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)) {
      if (!/^(?:prompts\/)?[a-zA-Z0-9_.-]+$/.test(name) || name.split('/').some(part => part === '..' || part === '.')) throw new Error('研判算法文件不属于固定包')
      const file = join(root, name)
      hash.update(name).update('\0').update(text)
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, text, { flag: 'wx', mode: 0o400 })
    }
    if (algorithm.sha256 !== hash.digest('hex')) throw new Error('被冻结的研判算法摘要不匹配')
    return { root, close }
  } catch (error) {
    await close()
    throw error
  }
}

export function startWorker(root: string, identity: { incident_id: string; run_id: string }, model: string, signal: AbortSignal, endpoint: Callback) {
  signal.throwIfAborted()
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || 'python3'
  const proc = spawn(python, ['-I', '-B', '-c', 'import runpy,sys; sys.path.insert(0,sys.argv[1]); runpy.run_module("composition_pipeline",run_name="__main__")', root], {
    cwd: root, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC' }, stdio: ['pipe', 'pipe', 'ignore'], signal,
  })
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()))
  let pending: { resolve(value: Value): void; reject(error: Error): void } | undefined
  function fail() {
    const current = pending
    pending = undefined
    current?.reject(new Error('案内阶段未返回；请按原运行核对，不重新认领或回写'))
  }
  const send = (value: Value) => {
    const data = JSON.stringify(value) + '\n'
    if (Buffer.byteLength(data) > MAX_FRAME) throw new Error('研判进程回执超过本次传输上限')
    if (!proc.stdin.writable) throw new Error('研判进程已停止')
    proc.stdin.write(data)
  }
  proc.once('error', fail)
  proc.once('close', fail)
  proc.stdin.on('error', fail)
  lines.on('line', (line: string) => { void receive(line).catch(() => { fail(); proc.kill() }) })
  async function receive(line: string) {
    signal.throwIfAborted()
    if (!pending || Buffer.byteLength(line) > MAX_FRAME) throw new Error('研判阶段回执无效')
    const frame = JSON.parse(line)
    if (frame.kind === 'stage') {
      const current = pending
      pending = undefined
      current.resolve(frame.value)
      return
    }
    if (!['soc', 'model'].includes(frame.kind) || !Number.isInteger(frame.value?.timeout) || frame.value.timeout < 1 || frame.value.timeout > 300) throw new Error('非法研判回调')
    const { payload, timeout } = frame.value
    try { send({ response: await endpoint(frame.kind, payload, timeout) }) }
    catch { signal.throwIfAborted(); send({ error: 'DEPENDENCY_FAILED' }) }
  }
  send({ ...identity, directory: root, model })
  return {
    step(phase: string, value?: Value) {
      signal.throwIfAborted()
      return new Promise<Value>((resolve, reject) => {
        if (pending) return reject(new Error('同一案内阶段正在运行'))
        pending = { resolve, reject }
        try { send({ phase, value }) } catch { fail() }
      })
    },
    async close() {
      proc.stdin.end()
      if (proc.exitCode === null && proc.signalCode === null) proc.kill()
      await closed
      lines.close()
    },
  }
}
