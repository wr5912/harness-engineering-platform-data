import test from 'node:test'
import assert from 'node:assert/strict'
import { create } from '../src/index.ts'
import { request, pathReply } from './phase-a-fixture.mjs'

const c = { id: 3, name: 'C', ip: '203.0.113.22' }, e = { id: 5, name: 'E', ip: '203.0.113.55' }
const from = Date.parse(request.from), end = Date.parse(request.to)
const original = { srcIp: request.source.ip, srcPort: 41877, dstIp: request.target.ip, dstPort: request.port, protocol: 'tcp' }
const translated = { ...original, srcIp: '192.0.2.190', srcPort: 54321 }
const forward = { ...original, eventTimeMs: from+2000, index: 'soc-index', id: 'forward-1', direction:'FORWARD', observerIp:c.ip, ruleId:'54', action:'pass' }
const reverse = { ...forward, id:'return-1', eventTimeMs: from+2500, direction:'RETURN', observerIp:e.ip, ruleId:'73', action:'block',
  srcIp:original.dstIp,srcPort:original.dstPort,dstIp:original.srcIp,dstPort:original.srcPort }

function translationRecord() {
  // 可选、独立的 NAT 映射原子。地址转换提示或设备配置都不能替代一条实际会话的映射。
  return { objectId:'pair:'+original.srcIp+'->'+original.dstIp, predicate:'nat-translation', applicability:'applicable',
    observedAt:new Date(from+1900).toISOString(), sourceId:'nat-session-source', validity:'VALID', value:{
      mappingId:'nat-log-1', deviceIp:'203.0.113.77', validUntil:new Date(end).toISOString(), eventRef:{index:reverse.index,id:reverse.id},
      original:{...original}, translated:{...translated} } }
}
async function run(change = () => {}) {
  const input = {...request,sourcePort:original.srcPort,includeEventDetail:true,faultStartedAt:new Date(from+1000).toISOString()}
  const route = {routeOnlyPath:[c],edges:[{source:'asset:1',target:'3',status:'UP',fromPort:'eth0',toPort:'port-5',vlan:20},
    {source:'3',target:'asset:4',status:'UP',fromPort:'port-6',toPort:'eth0',vlan:20}]}
  const acl = {deviceId:3,acl:'3100',interface:'port-5',direction:'in',vlan:20,applied:true,usage:'packet-filter',ruleId:'55',verdict:'DENY'}
  const data = structuredClone(pathReply.data)
  const events = [{...forward},{...reverse}]
  data.sameSessionConfirmed=true
  data.trafficEvidence.unassigned=events
  data.trafficEvidence.complete=true
  data.candidatePolicies=[]
  data.evidence={items:[]}
  const detail = {}
  change({input,events,route,acl,data,detail})
  const config={connections:{graph:'ai-soc-graph',event:'ai-soc-event',master:'ai-soc-master'}}
  const wf = create(async (_server,operation,args)=>{
    const ok = data => ({code:200,data})
    if(operation==='get_reachability_path_by_ip') return ok(route)
    if(operation==='get_graph_path_query') return ok({diagnosis:{sourceIp:original.srcIp,targetIp:original.dstIp,port:original.dstPort,protocol:original.protocol,verdict:'UNKNOWN'}})
    if(operation==='get_reachability_acl_hit') return ok({hops:[acl]})
    if(operation==='get_graph_path_evidence') return ok(data)
    if(operation==='get_event_by_id'){
      const observation=events.find(row=>row.id===args.id)
      const device=observation.observerIp===c.ip?c:e
      return ok({...args,found:true,source:{source_asset_id:device.id,time:observation.eventTimeMs,ocsf:{
        device:{ip:device.ip,interface_name:'port-5',...detail},time:observation.eventTimeMs,
        src_endpoint:{ip:observation.srcIp,port:observation.srcPort},dst_endpoint:{ip:observation.dstIp,port:observation.dstPort},
        firewall_rule:{uid:observation.ruleId},connection_info:{protocol_name:'TCP'},
        unmapped:{opnsense:{direction:'inbound',action:observation.action}},
      }}})
    }
    throw new Error('unexpected '+operation)
  })
  const shared=wf.prepare(input,config)
  shared.assets={source:{...input.source,assetId:1},target:{...input.target,assetId:4}}
  const ctx={shared,runId:'evidence-replay',nodeId:'flow',signal:new AbortController().signal,progress(){},call:fn=>fn()}
  // 实际调度可先读流量再读路径，不依赖某种固定顺序。
  await wf.components.readonlyEvidence({check:'pathEvidence'},config,ctx)
  await wf.components.path({},config,ctx)
  const report=wf.components.loopFinalReport({terminal:'fixture'},config,ctx)
  const path=report.items.find(item=>item.check==='configuration-path')
  return {report,summary:report.localized_findings,stored:Object.values(shared.facts).find(item=>item.check==='configuration-path'),rule:path.policy_checks?.[0]}
}

test('18 回程拒绝定位到实际设备与方向，不把不同观察点拼接出去程路径，也不计入去程阻断',async()=>{
  for (const [ip,relation] of [[c.ip,'same-observer'],[e.ip,'different-observer'],[null,'unknown']]) {
    const {summary,report}=await run(({events})=>{ if(ip) events[1].observerIp=ip; else events.shift() })
    assert.equal(summary.length,1)
    const denial=summary[0]
    assert.equal(denial.scope,'return')
    assert.equal(denial.kind,'policy-deny')
    assert.equal(denial.ip,ip??e.ip)
    assert.equal(denial.ruleId,'73')
    assert.equal(denial.direction,'in')
    assert.equal(denial.path_relation,relation)
    assert.match(denial.message,/回程/)
    assert.equal(denial.acl,undefined)
    assert.ok(denial.evidence_ids.every(id=>report.items.some(item=>item.id===id)))
    assert.equal(report.path_traffic.flowSummary.denied,0)
    assert.equal(report.path_traffic.policyBlock.status,'UNKNOWN')
    assert.ok(report.business_path.devices.every(device=>device.ip!==e.ip))
    assert.notEqual(report.conclusion,'confirmed')
  }
})
test('18 缺同次关联、来源矛盾、已知去程拒绝和错误返回端口都不能定为该请求的回程问题',async()=>{
  for(const delta of [f=>{delete f.input.sourcePort},f=>{f.data.sameSessionConfirmed=false},f=>{f.detail.ip='192.0.2.77'},
    f=>{f.events[0].action='block'},f=>{f.events[1].dstPort=44321},f=>{f.events[1].direction='UNKNOWN'},
    f=>{f.events[1].eventTimeMs=from+100},f=>{f.events[1].eventTimeMs=from+1500},
    f=>{f.route.natApplied=true},f=>{f.route.reason='nat_snapshot_pending'}]){
    assert.deepEqual((await run(delta)).summary,[])
  }
})
test('18 独立、唯一、尚有效且逐字段一致的转换记录才能关联回程。原始事件仍保留线上地址',async()=>{
  const exercise=mutate=>run(f=>{
    f.route.natApplied=true
    f.route.viaSrcIp=translated.srcIp
    Object.assign(f.events[1],{dstIp:translated.srcIp,dstPort:translated.srcPort})
    const mapping=translationRecord()
    f.data.evidence.items.push(mapping)
    mutate(f,mapping)
  })
  const hit=await exercise(()=>{})
  assert.equal(hit.summary[0].scope,'return')
  assert.equal(hit.summary[0].mapping_id,'nat-log-1')
  assert.equal(hit.report.path_traffic.returnObservations[0].dstIp,translated.srcIp)
  assert.equal(hit.report.path_traffic.returnObservations[0].dstPort,translated.srcPort)
  for(const delta of [f=>{f.data.evidence.items=[]},(f,m)=>{f.data.evidence.items.push({...m,value:{...m.value,mappingId:'other'}})},
    (f,m)=>{m.value.original.srcPort++},(f,m)=>{m.value.translated.srcPort++},(f,m)=>{m.value.original.protocol='udp'},
    (f,m)=>{m.sourceId=''},(f,m)=>{m.value.mappingId=reverse.id},(f,m)=>{m.value.eventRef.id='other'},
    (f,m)=>{m.value.validUntil=new Date(from+2400).toISOString()},(f,m)=>{m.objectId='pair:other'},
    f=>{f.route.reason='vip_unresolved'},f=>{f.route.viaSrcIp='192.0.2.77'}]){
    assert.equal((await exercise(delta)).summary.length,0,delta.toString())
  }
})
test('16 同一次、同设备、同接口的放行原文消除静态拒绝的异常标记，配置与原始事实仍可追溯',async()=>{
  const exercise=change=>run(f=>{f.events.pop();change(f)})
  const {rule,stored}=await exercise(()=>{})
  assert.equal(rule.status,'normal')
  assert.equal(rule.verdict,'ALLOW_OBSERVED')
  assert.equal(rule.configured_verdict,'DENY')
  assert.equal(rule.observed_rule_id,'54')
  assert.equal(rule.applicability,'superseded')
  assert.equal(stored.policy_checks[0].verdict,'DENY')
  for(const delta of [f=>{f.data.sameSessionConfirmed=false},f=>{f.events[0].observerIp=e.ip},f=>{f.events[0].eventTimeMs=from+400},
    f=>{f.detail.interface_name='port-8'},f=>{f.acl.direction='out'},f=>{f.events[0].srcPort++},
    f=>{f.events.push({...f.events[0],id:'conflict',action:'deny'})}]){
    assert.notEqual((await exercise(delta)).rule?.verdict,'ALLOW_OBSERVED',delta.toString())
  }
})
