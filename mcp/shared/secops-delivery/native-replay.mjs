import {readFileSync as read} from 'node:fs'
import assert from 'node:assert/strict'
const {HARNESS_PROGRAM_ROOT:P, HARNESS_ASSET_ROOT:K}=process.env
const {lfxWorkflow}=await import(P+'/platform/plugin/src/mcp/lfx-runtime.ts')
const {default:sample}=await import(K+'/mcp/compositions/troubleshooting-business-access/tests/target-connection-fixture.mjs')
try{
for(const id of ['troubleshooting-device-offline','troubleshooting-business-access']){
 const {flowDigest,implementation,...config}=JSON.parse(read(K+'/mcp/compositions/'+id+'/composition.json')).published
 const fixture=(ip)=>({assetId:ip===sample.request.source.ip?1:2,ip,online:false})
 const invoked=[]
 const invoke=async(_c,op,args)=>{
   invoked.push(op)
   if(op==='list_soc_asset')return {code:200,rows:[fixture(args.ip)],total:1}
   if(op==='get_soc_asset_by_asset_id')return {code:200,data:fixture(args.assetId===1?sample.request.source.ip:sample.request.target.ip)}
   throw Error('403 没有业务访问权限')
 }
 const w=lfxWorkflow(K,id,{},invoke)
 const input=id.endsWith('offline')?{asset:{ip:sample.request.target.ip},observer:{ip:sample.request.source.ip}}:sample.request
 const signal=AbortSignal.timeout(100000)
 const shared=await w.prepare(input,config,signal)
 const calls=[], selected=[]
 const ctx={nodeId:'root',runId:'run-isolated',shared,call:fn=>fn(),signal,progress(v){ calls.push([this.nodeId,v.status]);if(v.result?.kind==='diagnostic-selection') selected.push(v.result.round)}}
 // 仅对内存中的回调响应注入一次断连，发生在 TypeScript 节点已经返回之后。
 const mod=shared.lfxBundle.modules
 mod.delivery=mod.delivery.replace('            return await self.client.post(url, json=json, **options)\n        except DISCONNECTED:',`            result = await self.client.post(url, json=json, **options)
            if json.get("input",{}).get("method")=="loopRule":
                count = current_run.get()["shared"].get("deliveries",0)+1
                current_run.get()["shared"]["deliveries"] = count
            if json.get("input",{}).get("method")=="loopRule" and count==${id.endsWith('offline')?6:1}:
                await self.client.post(url, json={"action":"progress","node_id":"test/lost","status":"running"}, **options)
                raise httpx.ReadError("模拟传输中断")
            return result
        except DISCONNECTED:`)
 assert.match(mod.delivery,/模拟传输中断/)
 try{
 const r=await w.execute(input,config,ctx)
 console.log(id,'result',r.kind,r.items?.length,r.rounds?.length,invoked.length,calls.length)
 assert.equal(calls.filter(([n])=>n==='test/lost').length,1)
 assert.equal(new Set(selected).size,selected.length)
 assert.ok(r.items.length>=2)
 if(id.endsWith('offline')) assert.ok(r.rounds.length >= 7)
 assert.ok(calls.some(([n,s])=>n==='root/rule'&&s==='completed'))
 assert.ok(calls.some(([n,s])=>['root/stop','root/report'].includes(n)&&s==='completed'))
 }catch(e){console.log(calls.slice(-12));throw e}
}
process.exit(0)
}catch(e){console.log('错误',String(e).slice(0,400));process.exit(1)}
