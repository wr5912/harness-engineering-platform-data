import assert from 'node:assert/strict'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function faultReportScratch() {
  const temporary = fileURLToPath(new URL('../../../.tmp', import.meta.url))
  const scratch = join(temporary, 'work')
  for (const directory of [temporary, scratch]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    assert.equal(realpathSync(directory), directory, '离线工作目录不得经过软链接')
  }
  return scratch
}
