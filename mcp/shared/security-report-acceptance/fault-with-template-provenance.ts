import { jsonObject, oneArtifact, record, replaceBody, type Artifact } from './document.ts'
import { renderArtifacts as renderFixedFaultArtifacts } from './fault.ts'
import faultTemplate from './fault-template.generated.json' with { type: 'json' }

const { source, path, sha256 } = faultTemplate

/** Opt-in renderer for newly derived versions; the original fault entry keeps details byte-for-byte. */
export function renderArtifacts(result: unknown, existingArtifacts: readonly Artifact[]): Artifact[] {
  const artifacts = renderFixedFaultArtifacts(result, existingArtifacts)
  const details = oneArtifact(artifacts, 'details', 'application/json')
  const data = jsonObject(details.body, '排故 details')
  const base = data.report_template
  if (Object.hasOwn(data, 'base_report_template') || !record(base)
    || typeof base.source !== 'string' || !base.source || typeof base.path !== 'string' || !base.path
    || typeof base.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(base.sha256) || base.sha256 === sha256) {
    throw new Error('排故 details 缺少可留存且不同于实际渲染模板的基础模板元数据')
  }

  // The frozen producer pretty-prints details with two spaces. Replace its one top-level
  // metadata member without reserializing any evidence or changing the base metadata bytes.
  const member = (name: string, value: unknown) => JSON.stringify({ [name]: value }, null, 2).slice(1, -2)
  const baseMember = member('report_template', base)
  const field = '\n  "report_template": '
  const start = details.body.indexOf(field)
  const end = start + baseMember.length
  if (start < 0 || start !== details.body.lastIndexOf(field) || !details.body.startsWith(baseMember, start)
    || !(details.body.startsWith(',\n', end) || details.body.startsWith('\n}', end))) {
    throw new Error('排故 details 缺少唯一的基础模板元数据字段，未重写证据')
  }
  const body = details.body.slice(0, start) + member('report_template', { source, path, sha256 })
    + ',' + baseMember.replace('"report_template":', '"base_report_template":') + details.body.slice(end)
  if (!Object.hasOwn(jsonObject(body, '排故 details'), 'base_report_template')) {
    throw new Error('排故基础模板元数据不是顶层字段，未重写证据')
  }
  return artifacts.map(item => item === details ? replaceBody(details, body) : item)
}
