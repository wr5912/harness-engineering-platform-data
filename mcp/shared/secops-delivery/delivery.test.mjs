import test from 'node:test'
import assert from 'node:assert/strict'
import {create as offline} from '../../compositions/troubleshooting-device-offline/src/index.ts'
import {create as access} from '../../compositions/troubleshooting-business-access/src/index.ts'
const delivered=offline

const cfg = {connections:{master:'fixture', graph:'fixture', detect:'fixture'}}
const input = {asset:{ip:'192.0.2.1'}}
const make = shared => ({runId:'run-test', nodeId:'root/execute', signal:new AbortController().signal, shared, progress(){}, call:fn=>fn()})

test('丢失受理回执后复用同一次检查，同名节点下一轮不复用', async()=>{
  const w = delivered(async()=>{throw Error('不调用 SOC')})
  const ctx = make(w.prepare(input,cfg))
  let writes=0
  ctx.progress=()=>{writes++}
  const packet = {method:'loopFirst', deliveryId:'1'.repeat(32), value:{}}
  const first=w.components.deliver(packet,cfg,ctx)
  assert.equal(w.components.deliver(packet,cfg,ctx),first)
  await first
  assert.equal(writes,1)
  await w.components.deliver({...packet,deliveryId:'2'.repeat(32)},cfg,ctx)
  assert.equal(writes,2)
  ctx.signal=AbortSignal.abort()
  assert.throws(()=>w.components.deliver(packet,cfg,ctx), /abort/i)
})

for(const [label,create,check] of [['设备离线',offline,'deviceLogs'],['业务不通',access,'targetAlerts']]){
  function setup(error) {
    const w=create(async()=>{throw Error('不调用 SOC')})
    const shared={diagnostic_loop:{attempts:{},round:6,pending:{check,key:check}},facts:{preserved:{id:'preserved'}},receipts:{},evidence_sequence:1,input:{},scope:{},rounds:[]}
    const ctx=make(shared)
    w.components[check]=async()=>{throw error}
    return {ctx,steps:w.components}
  }
  test(label+'单项断连保留已有证据和失败记录，后续可以继续',async()=>{
    const {ctx,steps}=setup(Object.assign(Error('internal password=test'),{code:'ECONNRESET'}))
    await steps.loopExecute({},cfg,ctx)
    steps.loopAppend({},cfg,ctx)
    const state=ctx.shared.diagnostic_loop
    assert.equal(state.round,7)
    assert.equal(state.pending,null)
    assert.ok(ctx.shared.facts.preserved)
    const fact=ctx.shared.facts[state.last.fact_ids[0]]
    assert.equal(fact.execution_status,'failed')
    assert.equal(fact.status,'unknown')
    assert.doesNotMatch(JSON.stringify(fact),/password/)
    assert.equal(state.attempts[check].status,'failed')
  })
  test(label+'取消、存证异常与身份异常均不得吞掉',async()=>{
    for(const error of [new Error('身份不一致'),Object.assign(new Error('存储失败'), {persistenceFailure:true,code:'ECONNRESET'}),new DOMException('取消','AbortError')]){
      const {ctx,steps}=setup(error)
      await assert.rejects(steps.loopExecute({},cfg,ctx),e=>e===error)
    }
  })
}

test('重复回传不能跨运行复用，也不能在旧回执释放后再次执行',async()=>{
  const w=offline(async()=>{throw Error('不调用 SOC')})
  const ctx=make(w.prepare(input,cfg))
  let count=0
  ctx.progress=()=>{count++}
  const packet=i=>({method:'loopFirst',deliveryId:String(i).padStart(32,'0'),value:{}})
  for(let i=1;i<36;i++) await w.components.deliver(packet(i),cfg,ctx)
  assert.equal(count,35)
  assert.throws(()=>w.components.deliver(packet(1),cfg,ctx),/不能重复执行/)
  assert.throws(()=>w.components.deliver({...packet(42),method:'deliver'},cfg,ctx),/未登记/)
  await w.components.deliver(packet(1),cfg,{...ctx,runId:'run-other',shared:w.prepare(input,cfg)})
  assert.equal(count,36)
})
