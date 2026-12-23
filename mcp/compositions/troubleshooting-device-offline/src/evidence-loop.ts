import { routeProgress } from './generated/fault-report/fault-report-artifacts.mjs'
import { unregisteredEventIp } from './device-evidence.ts'
import { canonical } from '@harness-platform/security-operations/diagnostic-context.ts'
type V=Record<string,any>

/** 每个方法对应一个原生画布节点，调度回边仅由LFX执行。 */
export function offlineEvidenceLoop(components:V,reassess:(context:any,fact:V)=>void){
 const loop=(c:V)=>c.shared.diagnostic_loop
 const publishStage=(c:V,stage:'checking'|'evaluating'|'summarizing',check?:string)=>{
  if(!['root/execute','root/candidates','root/report','root/stop'].includes(c.nodeId))return
  c.progress.call({...c,nodeId:'root/status'},{
   status:stage==='summarizing'?'completed':'running',
   result:{items:[{schema:'secops-fault-progress/v1',run_id:c.runId,stage,...(check&&{check}),
    ...routeProgress(c.runId,c.shared.facts),
    ...(Object.keys(c.shared.facts).length>0&&{evidence_node:'root/candidates'})}]},
  })
 }
 const out=(c:V,v:V={})=>({diagnostic_id:c.shared.diagnostic_id??c.runId,round:loop(c).round,...v})
 const stop=(c:V,reason:string)=>{loop(c).stop_reason=reason;return out(c,{route:'stop',reason})}
 const checks:V={
  identity:{component:'resolve',source:'master',reason:'核对设备地址和观察点',value:100},
  status:{component:'status',source:'master',reason:'查看设备在线记录和观测时间',value:90},
  management:{component:'management',reason:'核对设备管理地址的响应记录',value:80},
  capability:{component:'capability',source:'master',reason:'查看 SOC 可以采集哪些设备数据',value:75},
  bindings:{component:'bindings',source:'ingest',reason:'核对这台设备关联的采集任务',value:70},
  runState:{component:'runState',source:'ingest',reason:'查看采集任务运行记录',value:66},
  configState:{component:'configState',source:'ingest',reason:'核对采集配置',value:65},
  heartbeat:{component:'heartbeat',reason:'核对心跳记录',value:64},
  synchronization:{component:'synchronization',reason:'核对设备状态是否已同步',value:63},
  path:{component:'unknownPath',source:'graph',reason:'核对设备与采集节点之间的网络路径',value:62},
  deviceTraffic:{component:'deviceTraffic',source:'event',reason:'查找从这台设备的地址发出的流量',value:61},
  deviceLogs:{component:'deviceLogs',source:'event',reason:'查找这台设备上报的网络日志',value:60},
  alerts:{component:'alerts',source:'detect',reason:'核对同一时段的设备告警',value:59},
 }
 const key=(name:string,c:V)=>canonical([name,c.shared.scope.requested])
 function prereq(name:string,c:V){
  const source=checks[name]?.source, connection=c.shared.read_sources?.[source]
  if(source&&(!connection||c.shared.authentication_blocker?.services?.includes(connection)))return false
  if(name==='identity')return true
  if(name==='deviceTraffic'||name==='deviceLogs')return connection==='ai-soc-event'&&!!c.shared.scope.history_window
    &&!!(c.shared.scope.asset||unregisteredEventIp(c))
  if(!c.shared.scope.asset)return false
  if(name==='alerts')return !!c.shared.scope.history_window
  if(name==='path')return !!c.shared.scope.observer || !c.shared.scope.requested.observer && !c.shared.scope.time.query_window
    && Object.values<V>(c.shared.facts).some(f=>f.check==='collection-binding'&&f.devices?.length===1
      &&['pull','push'].includes(f.devices[0]?.collectionDirection)&&f.devices[0]?.collectorIp&&f.devices[0]?.collectorAssetId)
  if(name==='heartbeat'||name==='synchronization')return Object.values<V>(c.shared.facts).some(fact=>
    fact.run_id===c.runId&&['soc-state','collection-run-state'].includes(fact.check)&&(name==='heartbeat'
      ?!!fact.heartbeat_observation:fact.atoms?.some((atom:V)=>atom.predicate==='synchronization-state')))
  if(['runState','configState'].includes(name))return !!loop(c).binding?.deviceId
  return true
 }
 function select(c:V){return Object.keys(checks).filter(n=>n!=='identity'&&prereq(n,c)&&!loop(c).attempts[key(n,c)]).sort((a,b)=>checks[b].value-checks[a].value).map(check=>({check,reason:checks[check].reason}))[0]}
 function validate(v:V,c:V){
  if(!checks[v.check]||!prereq(v.check,c))return stop(c,'检查不在剧本或前置/执行点未核')
  if(c.shared.request_count>=48||loop(c).round>=24)return stop(c,'预算耗尽')
  const k=key(v.check,c);if(loop(c).attempts[k])return stop(c,'重复/未知检查已抑制；先核原执行，不自动重发')
  loop(c).pending={check:v.check,key:k,reason:v.reason??checks[v.check].reason}
  c.shared.rounds.at(-1)&&(Object.assign(c.shared.rounds.at(-1),{next_check:v.check,reason:loop(c).pending.reason}))
  c.progress({status:'completed',result:{kind:'diagnostic-selection',round:loop(c).round+1,pending:loop(c).pending}})
  return out(c,{validated:true,check:v.check})
 }
 const report=(c:V,config:V)=>{
  publishStage(c,'summarizing')
  return {...components.loopFinalReport({terminal:loop(c).stop_reason?'evidence-loop-stopped':'evidence-loop-report'},config,c),
   diagnostic_loop:structuredClone(loop(c)),stop_reason:loop(c).stop_reason}
 }
 return {
  loopAccept:(_v:V,_cfg:V,c:V)=>out(c,{scope:c.shared.scope}),
  loopContext:(_v:V,_cfg:V,c:V)=>out(c,{request_limit:48,round_limit:24}),
  loopFirst:(_v:V,_cfg:V,c:V)=>loop(c).stop_reason?stop(c,loop(c).stop_reason):select(c)||!c.shared.scope.asset?validate({check:c.shared.scope.asset?select(c).check:'identity'},c):stop(c,'已核原诊断，无新可执行检查；保留原事实不重发'),
  async loopExecute(_v:V,config:V,c:V){
   const s=loop(c),p=s.pending;if(!p||s.stop_reason)return stop(c,s.stop_reason??'无已校验检查')
   s.attempts[p.key]={status:'unknown',round:++s.round,node_id:c.nodeId};s.staged=[];s.defer_append=true
   c.progress({status:'completed',result:{kind:'diagnostic-attempt',diagnostic_loop:structuredClone(s)}})
   let result
   publishStage(c,'checking',p.check)
   try{result=await components[checks[p.check].component](p.check==='bindings'||p.check==='capability'?s.management??{}:['runState','configState','heartbeat','synchronization'].includes(p.check)?s.binding??{}:{},config,c)}finally{s.defer_append=false}
   if(p.check==='management')s.management=result
   if(p.check==='bindings')s.binding=result
   s.last={check:p.check,result,fact_ids:s.staged.map((x:V)=>x.fact.id)};s.attempts[p.key].status='returned';s.pending=null
   return out(c,s.last)
  },
  loopAppend:(_v:V,_cfg:V,c:V)=>{for(const {fact,receipts} of loop(c).staged??[]){c.shared.facts[fact.id]=fact;for(const r of receipts)c.shared.receipts[r.id]=r}return out(c,{facts:Object.values(c.shared.facts)})},
  loopCandidates:(_v:V,_cfg:V,c:V)=>{
   for(const {fact}of loop(c).staged??[])reassess(c,fact)
   loop(c).staged=[]
   c.progress({status:'completed',result:{kind:'fault-check',items:Object.values(c.shared.facts),rounds:c.shared.rounds,causes:c.shared.causes,diagnostic_loop:structuredClone(loop(c))}})
   publishStage(c,'evaluating')
   return out(c,{candidates:c.shared.causes})
  },
  loopDecision(_v:V,_cfg:V,c:V){
   const s=loop(c);if(s.stop_reason)return stop(c,s.stop_reason)
   if(c.shared.request_count>=48||s.round>=24)return stop(c,'预算耗尽')
   const rule=select(c)
   if(rule)return out(c,{route:'rule',...rule})
   if(!c.shared.scope.asset)return stop(c,'SOC 台账未能确定设备身份。')
   if(c.shared.causes.some((x:V)=>x.type==='root_cause'&&x.status==='confirmed'))return out(c,{route:'sufficient'})
   if(c.shared.authentication_blocker)return stop(c,'SOC 拒绝了部分查询，其他可做的检查已结束。')
   return out(c,{route:'proposal',reason:'已核对当前可用的记录'})
  },
  loopRule:(v:V,_cfg:V,c:V)=>validate(v,c),
  async loopProposal(_v:V,config:V,c:V){
   if(c.shared.request_count>=48||loop(c).round>=24)return stop(c,'预算耗尽')
   const available_checks=Object.keys(checks).filter(n=>n!=='identity'&&prereq(n,c)&&!loop(c).attempts[key(n,c)])
   try{const p=await components.controlledProposal({available_checks},config,c);return p?.check?validate(p,c):stop(c,p?.reason??'无可执行区分检查')}catch(e:any){const aborted=Boolean(c.signal?.aborted);loop(c).proposal_error={message:String(e?.message??e),aborted,at:new Date().toISOString()};return stop(c,aborted?'本轮在受控提议阶段被外部中止（实例重载或请求取消）；已保存事实保留，停止并输出 unknown 报告':'受控提议未通过：'+String(e?.message??e)+'；不执行不重试')}
  },
  loopReport:(_v:V,config:V,c:V)=>report(c,config),loopStop:(_v:V,config:V,c:V)=>report(c,config),
 }
}
