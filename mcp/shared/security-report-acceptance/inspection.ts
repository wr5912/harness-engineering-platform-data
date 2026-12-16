import { boundedJson, dataIsland, jsonObject, oneArtifact, pinnedDocument, record, replaceBody, REPORT_LIMIT, type Artifact } from './document.ts'
import inspectionTemplate from './inspection-template.generated.json' with { type: 'json' }

const envelope = pinnedDocument(inspectionTemplate, 1)
const injection = dataIsland(inspectionTemplate.html, 'inspection-data')
if (injection.content !== '__SECURITY_INSPECTION_DATA__') throw new Error('固定巡检模板数据入口不一致')

export function renderArtifacts(result: unknown, existingArtifacts: readonly Artifact[]): Artifact[] {
  if (!record(result) || !['routine', 'deep'].includes(result.kind) || typeof result.run_id !== 'string' || !result.run_id) {
    throw new Error('缺少本 Run 的巡检结果')
  }
  const report = oneArtifact(existingArtifacts, 'report', 'text/html')
  const details = oneArtifact(existingArtifacts, 'details', 'application/json')
  const data = jsonObject(details.body, '巡检 details')
  if (data.run_id !== result.run_id || data.kind !== result.kind || !record(data.checks)) {
    throw new Error('巡检详情与本 Run 或流程类型不一致')
  }
  // The pinned business chat reads the SAME details and injects it in mode:chat.
  // Do not replace the existing public Markdown chat artifact or create a second print artifact.
  const body = envelope(injection.replace(boundedJson({ data, mode: 'report' }, 24 * 1024 * 1024)), true)
  if (Buffer.byteLength(body) > REPORT_LIMIT) throw new Error('巡检原报告超过 32MiB，未截断交付')
  return existingArtifacts.map(item => item.id === report.id ? replaceBody(item, body) : item)
}
