import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Normalize visible timestamps while preserving the source clock reading. */
export function displayBusinessTime(value) {
  return String(value ?? '').replace(/\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s+UTC)?(?!\d)/gu, '$1 $2')
}

/** Read an owned business template; callers supply the fixed relative path. */
export function readBusinessTemplate(relative) {
  const root = process.env.STANDALONE_ROOT
  const local = import.meta.url.startsWith('file:') ? dirname(fileURLToPath(import.meta.url)) : null
  const workspaces = [
    ...(root ? [resolve(root, 'assets/workspace'), resolve(root, 'dsh/workspace')] : []),
    '/work/harness/workspace',
    ...(local ? [resolve(local, '../workspace')] : []),
  ]
  for (const workspace of new Set(workspaces)) {
    try { return readFileSync(resolve(workspace, relative), 'utf8') }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error }
  }
  throw new Error('业务固定模板未装载，请核对工作区挂载路径')
}

/** JSON data islands must not terminate their script or introduce markup. */
export function injectJsonData(template, placeholder, data) {
  const marker = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const island = new RegExp(`(<script\\b(?=[^>]*\\btype=["']application/json["'])[^>]*>\\s*)${marker}(\\s*</script>)`, 'gi')
  if ([...template.matchAll(island)].length !== 1) throw new Error('固定模板数据入口无效')
  const json = JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, c => ({
    '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029',
  }[c]))
  return template.replace(island, (_match, opening, closing) => opening + json + closing)
}
