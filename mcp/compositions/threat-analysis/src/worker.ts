import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import algorithm from './algorithms.generated.json' with { type: 'json' }

type Value = Record<string, any>
type Callback = (kind: 'soc' | 'model', value: Value, timeout: number, signal: AbortSignal) => Promise<unknown>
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

export function startWorker(root: string, identity: { incident_id: string; run_id: string }, model: string, parent: AbortSignal, endpoint: Callback, readConcurrency = 1) {
  const stop = new AbortController()
  const signal = AbortSignal.any([parent, stop.signal])
  signal.throwIfAborted()
  if (!Number.isInteger(readConcurrency) || readConcurrency < 1 || readConcurrency > 4) throw new Error('无效的取证并发上限')
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || 'python3'
  const proc = spawn(python, ['-I', '-B', '-c', 'import runpy,sys; sys.path.insert(0,sys.argv[1]); runpy.run_module("composition_pipeline",run_name="__main__")', root], {
    cwd: root, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC' }, stdio: ['pipe', 'pipe', 'ignore'], signal,
  })
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()))
  let pending: { phase: string; resolve(value: Value): void; reject(error: Error): void } | undefined
  let inFlight = 0, lastId = 0
  let chunks: Buffer[] = [], size = 0
  function fail() {
    const current = pending
    pending = undefined
    stop.abort()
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
  proc.stdout.on('error', fail)
  proc.stdin.on('error', fail)
  proc.stdout.on('data', (data: Buffer) => {
    if (signal.aborted) return
    for (let start = 0; start < data.length;) {
      const end = data.indexOf(10, start)
      const part = data.subarray(start, end === -1 ? data.length : end)
      size += part.length
      if (size + 1 > MAX_FRAME) return fail()
      chunks.push(part)
      if (end === -1) return
      const line = Buffer.concat(chunks, size).toString('utf8')
      chunks = []
      size = 0
      try { receive(line) } catch { return fail() }
      start = end + 1
    }
  })
  function receive(line: string) {
    signal.throwIfAborted()
    if (!pending) throw new Error('研判阶段回执无效')
    const frame = JSON.parse(line)
    if (frame.kind === 'stage') {
      if (inFlight !== 0) throw new Error('案内回调未完成')
      const current = pending
      pending = undefined
      current.resolve(frame.value)
      return
    }
    const { id, payload, timeout } = frame.value ?? {}
    if (!['soc', 'model'].includes(frame.kind) || !Number.isInteger(timeout) || timeout < 1 || timeout > 300
      || !Number.isSafeInteger(id) || id !== lastId + 1) throw new Error('非法研判回调')
    const parallelRead = frame.kind === 'soc' && ['basic', 'enrich'].includes(pending.phase)
    if (inFlight >= (parallelRead ? readConcurrency : 1)) throw new Error('超出案内回调并发上限')
    lastId = id
    inFlight++
    void replyToCallback(frame.kind, id, payload, timeout).catch(fail)
  }
  async function replyToCallback(kind: 'soc' | 'model', id: number, payload: Value, timeout: number) {
    let reply
    try { reply = { response: await endpoint(kind, payload, timeout, signal) } }
    catch { reply = { error: 'DEPENDENCY_FAILED' } }
    finally { inFlight-- }
    signal.throwIfAborted()
    send({ id, ...reply })
  }
  try { send({ incident_id: identity.incident_id, run_id: identity.run_id, directory: root, model, read_concurrency: readConcurrency }) }
  catch (error) { fail(); throw error }
  return {
    step(phase: string, value?: Value) {
      signal.throwIfAborted()
      return new Promise<Value>((resolve, reject) => {
        if (pending) return reject(new Error('同一案内阶段正在运行'))
        pending = { phase, resolve, reject }
        try { send({ phase, value }) } catch { fail() }
      })
    },
    async close() {
      fail()
      proc.stdin.end()
      await closed
    },
  }
}
