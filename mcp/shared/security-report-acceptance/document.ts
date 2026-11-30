import { createHash } from 'node:crypto'

export type Artifact = { id: string; filename: string; contentType: string; body: string }
type JsonRecord = Record<string, any>
type Template = { source: string; path: string; sha256: string; html: string }
export const CHAT_LIMIT = 256 * 1024
export const REPORT_LIMIT = 32 * 1024 * 1024
const digest = (value: string, encoding: 'hex' | 'base64') => createHash('sha256').update(value).digest(encoding)
export const record = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value)
export function oneArtifact(artifacts: readonly Artifact[], id: string, media: string): Artifact {
  const matches = artifacts.filter(item => item.id === id)
  if (matches.length !== 1 || matches[0].contentType.split(';', 1)[0].trim() !== media || typeof matches[0].body !== 'string' || !matches[0].body) {
    throw new Error(`缺少同 Run 唯一的 ${id}（${media}）产物`)
  }
  return matches[0]
}

export function jsonObject(content: string, label: string): JsonRecord {
  let value: unknown
  try { value = JSON.parse(content) } catch { throw new Error(`${label} 不是有效 JSON`) }
  if (!record(value)) throw new Error(`${label} 不是 JSON 对象`)
  return value
}

const escapeJson = (value: unknown) => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
export function boundedJson(data: unknown, limit: number): string {
  const json = escapeJson(data)
  if (Buffer.byteLength(json) > limit) throw new Error('报告完整展示数据超过限制，未截断交付')
  return json
}

export function dataIsland(html: string, id: string) {
  const pattern = new RegExp(`(<script\\b(?=[^>]*\\sid=["']${id}["'])(?=[^>]*\\stype=["']application/json["'])[^>]*>)([\\s\\S]*?)(</script>)`, 'giu')
  const islands = [...html.matchAll(pattern)]
  if (islands.length !== 1) throw new Error(`模板需要唯一的数据入口 ${id}`)
  return { content: islands[0][2], replace: (json: string) => html.replace(pattern, (_all, open, _content, close) => open + json + close) }
}

/** Assemble only a document envelope; the fixed executable scripts and stylesheet stay byte-for-byte. */
export function pinnedDocument(template: Template, expectedScripts: number) {
  if (digest(template.html, 'hex') !== template.sha256) throw new Error('报告模板内容与固定来源摘要不一致')
  const scripts = [...template.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)]
    .filter(([, attrs]) => !/\btype=["']application\/json["']/iu.test(attrs))
  if (scripts.length !== expectedScripts || scripts.some(([, attrs, body]) => /\bsrc\s*=/iu.test(attrs) || !body || body.includes('\r'))) {
    throw new Error('固定报告模板的可执行脚本合同不一致')
  }
  const hashes = scripts.map(([, , body]) => `'sha256-${digest(body, 'base64')}'`).join(' ')
  const provenance = `<meta name="report-template-source" content="${template.source}"><meta name="report-template-sha256" content="${template.sha256}">`
  return function envelope(html: string, standalone: boolean) {
    if (!/<head>/iu.test(html)) throw new Error('报告模板缺少唯一 head')
    const csp = standalone ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hashes}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">` : ''
    return html.replace(/<head>/iu, head => head + csp + provenance)
  }
}

export function replaceBody(artifact: Artifact, body: string): Artifact {
  // Some workflow producers attach cached metadata. Never return stale bytes/digest after re-enveloping.
  return { id: artifact.id, filename: artifact.filename, contentType: artifact.contentType, body }
}
