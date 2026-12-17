import { boundedJson, CHAT_LIMIT, dataIsland, jsonObject, oneArtifact, pinnedDocument, record, replaceBody, REPORT_LIMIT, type Artifact } from './document.ts'
import faultTemplate from './fault-template.generated.json' with { type: 'json' }

const envelope = pinnedDocument(faultTemplate, 2)
const oldProjectionId = 'fault-presentation-data'
const evidence = dataIsland(faultTemplate.html, 'evidence-data')
const presentation = dataIsland(faultTemplate.html, oldProjectionId)
if (evidence.content !== '{{EVIDENCE_DATA}}' || presentation.content !== '__FAULT_PRESENTATION_DATA__') {
  throw new Error('固定排故模板数据入口不一致')
}
const templateWithEvidence = evidence.replace('[]')
const injection = dataIsland(templateWithEvidence, oldProjectionId)

function projection(artifact: Artifact, runId: string, kind: string) {
  const value = jsonObject(dataIsland(artifact.body, oldProjectionId).content, `排故 ${artifact.id} 安全投影`)
  if (!record(value.report) || value.report.run_id !== runId || value.report.kind !== kind
    || !Array.isArray(value.report.items) || value.report.items.some((item: unknown) => !record(item) || item.run_id !== runId)
    || !Array.isArray(value.receipts) || value.receipts.some((receipt: unknown) => !record(receipt) || typeof receipt.id !== 'string')) {
    throw new Error(`排故 ${artifact.id} 安全投影与本 Run 或流程类型不一致`)
  }
  return { report: value.report, receipts: value.receipts }
}

export function renderArtifacts(result: unknown, existingArtifacts: readonly Artifact[]): Artifact[] {
  if (!record(result) || !['business-access', 'device-offline'].includes(result.kind) || typeof result.run_id !== 'string' || !result.run_id) {
    throw new Error('缺少本 Run 的排故结果')
  }
  const report = oneArtifact(existingArtifacts, 'report', 'text/html')
  const chat = oneArtifact(existingArtifacts, 'chat', 'text/html')
  const details = jsonObject(oneArtifact(existingArtifacts, 'details', 'application/json').body, '排故 details')
  if (details.run_id !== result.run_id || details.kind !== result.kind) throw new Error('排故详情与本 Run 或流程类型不一致')

  // Consume the existing artifacts from the fixed execution package, never raw result or a worktree projector.
  const full = projection(report, result.run_id, result.kind)
  const compact = projection(chat, result.run_id, result.kind)
  if (JSON.stringify(full.report) !== JSON.stringify(compact.report)
    || JSON.stringify(full.receipts.map(item => item.id)) !== JSON.stringify(compact.receipts.map(item => item.id))) {
    throw new Error('本 Run 排故原报告与聊天投影不一致')
  }

  const title = result.kind === 'device-offline' ? '设备不在线排查' : '业务访问故障排查'
  const document = (data: typeof full, standalone: boolean) => {
    const body = injection.replace(boundedJson(data, REPORT_LIMIT)).replace('{{TITLE}}', title)
    return envelope(body, standalone)
  }
  const original = document(full, true)
  if (Buffer.byteLength(original) > REPORT_LIMIT) throw new Error('排故原报告超过 32MiB，未截断交付')
  let embedded = document(compact, false)
  if (Buffer.byteLength(embedded) > CHAT_LIMIT) {
    for (const limit of [16_000, 8_000, 4_000, 2_000, 900, 0]) {
      const receipts = compact.receipts.map(receipt => {
        const text = typeof receipt.text === 'string' ? receipt.text : JSON.stringify(receipt.content, null, 2) ?? '未记录'
        return text.length <= limit ? receipt : { id: receipt.id, text: text.slice(0, limit), truncated: true }
      })
      embedded = document({ report: compact.report, receipts }, false)
      if (Buffer.byteLength(embedded) <= CHAT_LIMIT) break
    }
  }
  if (Buffer.byteLength(embedded) > CHAT_LIMIT) throw new Error('排故聊天正文超过 256 KiB，未以截断业务结论交付')
  return existingArtifacts.map(item => item.id === report.id ? replaceBody(item, original) : item.id === chat.id ? replaceBody(item, embedded) : item)
}
