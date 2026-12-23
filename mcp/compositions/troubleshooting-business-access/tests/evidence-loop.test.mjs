import test from 'node:test'
import assert from 'node:assert/strict'
import { evidenceLoop } from '../src/evidence-loop.ts'

globalThis.fetch = () => { throw new Error('禁止上游网络') }
function fixture() {
 const shared = { diagnostic_loop: { round: 0, round_limit: 4, attempts: {}, pending: null }, scope: { requested: { source: 'fixture' }, time: { fault_started_at: null, query_window: null } }, assets: {}, facts: {}, receipts: {}, causes: [], rounds: [], request_count: 0 }
 const context = { runId: 'fixture-only', nodeId: 'execute', shared, progress(value) { shared.fixture_progress = value } }
 let calls = 0
 const components = { resolve() { calls++; shared.assets = { source: { assetId: 1 }, target: { assetId: 2 } }; shared.diagnostic_loop.staged.push({ fact: { id: 'f1', atoms: [], gaps: ['fixture-gap'] }, receipts: [] }); return { ready: true } }, sourceState() { calls++; return { status: 'unknown' } }, blockedResult() { return { status: 'incomplete' } } }
 const loop = evidenceLoop(components, { request_limit: 48 }, () => { shared.rounds.push({ fixture: true }) })
 return { shared, context, loop, calls: () => calls }
}
test('分步追加及候选更新发生在实际画布节点；规则回边不生成固定清单', async () => {
 const f=fixture();f.loop.loopFirst({}, {}, f.context)
 await f.loop.loopExecute({}, {}, f.context)
 assert.equal(Object.keys(f.shared.facts).length,0)
 f.loop.loopAppend({}, {}, f.context);assert.equal(Object.keys(f.shared.facts).length,1)
 assert.equal(f.shared.rounds.length,0)
 f.loop.loopCandidates({}, {}, f.context);assert.equal(f.shared.rounds.length,1)
 assert.equal(f.shared.fixture_progress.result.items.length,1)
 assert.equal(f.shared.fixture_progress.result.rounds.length,1)
 const decision=f.loop.loopDecision({}, {}, f.context);assert.equal(decision.route,'rule')
 f.loop.loopRule(decision,{},f.context);await f.loop.loopExecute({}, {}, f.context)
 assert.equal(f.loop.loopDecision({}, {}, f.context).route,'proposal')
 assert.equal((await f.loop.loopProposal({}, {}, f.context)).route,'stop')
 assert.equal(f.calls(),2)
})
test('重复、预算、证据冲突与充分条件明确且不请求上游', async () => {
 const f=fixture();f.loop.loopFirst({}, {}, f.context);await f.loop.loopExecute({}, {}, f.context)
 assert.equal(f.loop.loopRule({check:'identity'}, {},f.context).route,'stop')
 const b=fixture();b.shared.request_count=48;assert.equal(b.loop.loopFirst({}, {},b.context).route,'stop')
 const c=fixture();c.shared.causes=[{status:'conflict'}];assert.equal(c.loop.loopDecision({}, {},c.context).route,'proposal')
 c.shared.causes=[{status:'confirmed'}];assert.equal(c.loop.loopDecision({}, {},c.context).route,'sufficient')
})

function independentFixture() {
 const f=fixture(), calls=[]
 f.shared.scope.requested={source:{ip:'192.0.2.1'},target:{ip:'192.0.2.2'},protocol:'tcp',port:8834}
 f.shared.diagnostic_loop.round_limit=24
 f.shared.causes=['source-abnormal','target-offline','service-not-listening','policy-block','link-abnormal'].map(id=>({id,status:'unknown'}))
 const atomless = check => {
  calls.push(check)
  const id=`fixture:${f.shared.diagnostic_loop.round}`
  f.shared.diagnostic_loop.staged.push({fact:{id,check,status:'unknown',atoms:[],source_timezone:'DB_LOCAL',gaps:['观测时区未知']},receipts:[{id:`receipt:${id}`}]})
  return {status:'unknown'}
 }
 f.loop=evidenceLoop({
  resolve(){f.shared.assets={source:{assetId:1},target:{assetId:2}};atomless('identity');return {ready:true}},
  sourceState:()=>atomless('sourceState'),targetState:()=>atomless('targetState'),
  readonlyEvidence:input=>atomless(input.check),sourceAlerts:()=>atomless('sourceAlerts'),targetAlerts:()=>atomless('targetAlerts'),
 },{request_limit:48},(_context,fact)=>f.shared.rounds.push({id:fact.id,evidence_ids:[fact.id]}))
 return {...f,calls}
}
async function advance(f, choice) {
 if(choice) f.loop.loopRule(choice,{},f.context)
 await f.loop.loopExecute({}, {},f.context)
 f.loop.loopAppend({}, {},f.context);f.loop.loopCandidates({}, {},f.context)
 return f.loop.loopDecision({}, {},f.context)
}
test('fixture零上游：源状态时区未知不阻断独立目标、监听、策略和路由；无明确历史窗不查路径流量',async()=>{
 const f=independentFixture();f.loop.loopFirst({}, {},f.context)
 let choice=await advance(f)
 while(choice.route==='rule') choice=await advance(f,choice)
 assert.deepEqual(f.calls,['identity','sourceState','targetState','portEvidence','policyEvidence','routeEvidence'])
 assert.equal(choice.route,'proposal');assert.match((await f.loop.loopProposal({}, {},f.context)).reason,/无公开受控提议/)
 assert.equal(Object.keys(f.shared.facts).length,6);assert.equal(Object.keys(f.shared.receipts).length,6);assert.equal(f.shared.rounds.length,6)
 assert.equal(f.shared.fixture_progress.result.items.length,6)
 assert.equal(f.shared.scope.time.fault_started_at,null);assert.equal(f.shared.scope.time.query_window,null)
 assert.ok(Object.values(f.shared.facts).every(fact=>fact.atoms.length===0))
})
test('fixture零上游：规则按候选重算，首轮复用本Run已核身份，冲突/预算独立停转',async()=>{
 const f=independentFixture();f.shared.assets={source:{assetId:1},target:{assetId:2}}
 f.shared.facts.identity={id:'identity',check:'unique-endpoints',status:'observed'}
 f.shared.causes.find(c=>c.id==='source-abnormal').status='refuted'
 assert.equal(f.loop.loopFirst({}, {},f.context).check,'targetState')
 let choice=await advance(f);assert.equal(choice.check,'portEvidence')
 f.shared.causes.find(c=>c.id==='service-not-listening').status='refuted'
 assert.equal(f.loop.loopDecision({}, {},f.context).check,'policyEvidence')
 f.shared.causes[0].status='conflict';assert.equal(f.loop.loopDecision({}, {},f.context).check,'sourceState')
 f.shared.request_count=48;assert.match(f.loop.loopDecision({}, {},f.context).reason,/预算/)
 const raw=independentFixture();raw.shared.assets={source:{assetId:1},target:{assetId:2}}
 assert.equal(raw.loop.loopFirst({}, {},raw.context).check,'identity')
})

test('fixture：SOC401独立停点，不反复取证或替换身份', () => {
 const f=fixture();f.shared.facts.auth={id:'auth',message:'401 API Key 无效、过期、已撤销或不适用于当前服务'}
 const result=f.loop.loopDecision({}, {},f.context)
 assert.equal(result.route,'stop');assert.match(result.reason,/不自动重试/)
 assert.equal(f.shared.diagnostic_loop.blocker.retryable,false)
 assert.equal(f.calls(),0)
})

test('已核两端时，明确的图谱接口拒绝只停止该来源，其他独立检查继续', () => {
 const f = independentFixture()
 const config = { connections: { graph: 'ai-soc-graph', master: 'ai-soc-master' } }
 f.shared.assets = { source: { assetId: 1 }, target: { assetId: 2 } }
 f.shared.facts.denied = { id: 'denied', check: 'configuration-path', message: 'HTTP 403 权限拒绝',
   raw_receipt_refs: [{ run_id: f.context.runId, receipt_id: 'denied-receipt' }] }
 f.shared.receipts['denied-receipt'] = { id: 'denied-receipt', attempted: true, error: '权限拒绝', http_status: 403,
   serverId: 'ai-soc-graph', operation: 'get_graph_path_query' }
 const result = f.loop.loopDecision({}, config, f.context)
 assert.equal(result.route, 'rule')
 assert.equal(result.check, 'sourceState')
 assert.deepEqual(f.shared.diagnostic_loop.denied_sources, ['ai-soc-graph'])
 assert.equal(f.loop.loopRule({ check: 'routeEvidence' }, config, f.context).route, 'stop')
})

test('端点验证尝试过后，证据冲突仍可执行已有的独立只读规则', () => {
  const f = independentFixture()
  f.shared.assets = { source: { assetId: 1 }, target: { assetId: 2 } }
  f.shared.causes.find(cause => cause.id === 'policy-block').status = 'conflict'
  const decision = f.loop.loopDecision({}, {}, f.context)
  assert.equal(decision.route, 'rule')
  assert.ok(['sourceState', 'targetState', 'routeEvidence', 'policyEvidence'].includes(decision.check))
})

test('一个疑点已确认后仍核查独立疑点，不重复执行已确认的检查', async () => {
 const f=independentFixture()
 f.loop.loopFirst({}, {},f.context)
 f.shared.causes[0].status='confirmed'
 let choice=await advance(f)
 while(choice.route==='rule') choice=await advance(f,choice)
 assert.deepEqual(f.calls,['identity','targetState','portEvidence','policyEvidence','routeEvidence'])
 assert.equal(choice.route,'sufficient')
})

test('同一次运行的身份和路径随进度交付，候选页新增和重排均不改变设备',()=>{
 const {shared,context,loop}=fixture()
 const events=[]
 context.nodeId='root/candidates'
 context.progress=function(value){if(this.nodeId==='root/status')events.push(value.result.items[0])}
 const common={execution_status:'completed',run_id:context.runId}
 shared.facts.p={...common,id:'p',check:'configuration-path',path_scope:{receipt_ids:['g']},raw_receipts:['sensitive']}
 loop.loopCandidates({}, {},context)
 assert.equal(events.at(-1).route,undefined)
 shared.facts.a={...common,id:'a',check:'unique-endpoints',source:{ip:'192.0.2.1'},target:{ip:'192.0.2.4'}}
 loop.loopCandidates({}, {},context)
 assert.deepEqual(events.at(-1).route.map(r=>r.id),['a','p'])
 assert.doesNotMatch(JSON.stringify(events.at(-1)),/sensitive/)
 shared.facts.z={...common,id:'z',check:'logs',request_attempts:[{http_status:401}]}
 loop.loopCandidates({}, {},context)
 assert.equal(events.at(-1).route,undefined)
})
