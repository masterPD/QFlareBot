import {afterEach,describe,it,expect,vi} from 'vitest'
import {createMockContext} from '@qqbot/sdk/testing'
import plugin,{run} from './index.js'
import {defaults} from './config.js'
import {DDL,reserve,release} from './quota.js'
import {createTestDb} from '../../agent/src/store/sqlite-test-db.js'
const close:Array<()=>void>=[]
afterEach(()=>{close.splice(0).forEach(fn=>fn());vi.restoreAllMocks()})
function setup(){
 const store=createTestDb({plugin:'google-ai',schema:'none'});close.push(()=>store.close())
 const native={googleSearch:vi.fn(async()=>({text:'answer',sources:[{title:'source',url:'https://example.com'}],suggestions:[],searched:true})),
 generateImage:vi.fn(async()=>({base64:'valid-native-base64',mimeType:'image/png',byteSize:123}))}
 const ctx=createMockContext(plugin,{config:{...defaults,enabled:true,groups:['g'],imageEnabled:true},db:store.db,services:{llm:native}})
 const call={ctx,input:{prompt:'一只猫',query:'最新信息'},actor:{scene:'group' as const,targetId:'g',userId:'u',memberRole:'member' as const,isBotAdmin:false},signal:new AbortController().signal,deadline:Date.now()+22000,idempotencyKey:'call-1'}
 return {store,native,ctx,call}
}
describe('Google tools and real SQLite quota',()=>{
 it('defaults to disabled, with separate image switch and no credential configuration',()=>{
  expect(defaults.enabled).toBe(false);expect(defaults.imageEnabled).toBe(false)
  expect(JSON.stringify(plugin.configSchema)).not.toMatch(/apiKey|api_key/)
 })
 it('delivers an image artifact through a declared tool, without putting image data in model text',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  const r=await run('image',x.call)
  expect(r.status).toBe('success');expect(r.artifacts?.[0]?.type).toBe('image')
  expect(JSON.stringify(r.output)).not.toContain('base64')
  expect(x.native.generateImage).toHaveBeenCalledOnce()
 })
 it('search returns real provider sources and search suggestions',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  const r=await run('search',x.call);expect(r.status).toBe('success')
  expect(JSON.stringify(r.output)).toContain('https://example.com')
 })
 it('blocks disabled features, unlisted groups, anonymous senders and non-group scenes before billing',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  for(const actor of [{...x.call.actor,targetId:'else'},{...x.call.actor,userId:''},{...x.call.actor,scene:'c2c' as const}]) expect((await run('image',{...x.call,actor})).status).toBe('permission_denied')
  x.ctx.config.imageEnabled=false;expect((await run('image',x.call)).status).toBe('failed')
  expect(x.native.generateImage).not.toHaveBeenCalled()
 })
 it('requires patched LLM methods, never attempting fallback HTTP with exposed credentials',async()=>{
  const x=setup();await x.ctx.db.exec(DDL);Object.assign(x.ctx,{service:()=>({})})
  expect((await run('image',x.call)).error?.code).toBe('upgrade_llm')
 })
 it('deduplicates recovery, never repeating a billed generation even after a failed result',async()=>{
  const x=setup();await x.ctx.db.exec(DDL);x.native.generateImage.mockRejectedValue(Object.assign(new Error('sensitive upstream token'),{code:'timeout'}))
  expect((await run('image',x.call)).error?.code).toBe('timeout')
  expect((await run('image',x.call)).error?.code).toBe('duplicate_call')
  expect(x.native.generateImage).toHaveBeenCalledOnce()
 })
 it('all group/user/global budgets and concurrency use one conditional SQL reservation',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  const caps={global:2,group:1,user:1},now=Date.now()
  const first=await reserve(x.ctx.db,'image','u','g','one',caps,now)
  await expect(reserve(x.ctx.db,'image','v','h','concurrent',caps,now)).rejects.toThrow('quota_or_busy')
  await release(x.ctx.db,'image',first)
  await expect(reserve(x.ctx.db,'image','u','h','same-user',caps,now+1)).rejects.toThrow('quota_or_busy')
  await expect(reserve(x.ctx.db,'image','v','g','same-group',caps,now+1)).rejects.toThrow('quota_or_busy')
  const second=await reserve(x.ctx.db,'image','v','h','two',caps,now+2);await release(x.ctx.db,'image',second)
  await expect(reserve(x.ctx.db,'image','w','j','global',caps,now+3)).rejects.toThrow('quota_or_busy')
 })
 it('parallel requests cannot both acquire a lease; stale release cannot unlock a newer request',async()=>{
  const x=setup();await x.ctx.db.exec(DDL);const now=Date.now(),caps={global:10,user:10,group:10}
  const outcomes=await Promise.allSettled(['one','two'].map(k=>reserve(x.ctx.db,'image','u','g',k,caps,now)))
  expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1)
  const token=(outcomes.find(x=>x.status==='fulfilled') as PromiseFulfilledResult<string>).value
  const next=await reserve(x.ctx.db,'image','u','g','next',caps,now+26000)
  await release(x.ctx.db,'image',token)
  await expect(reserve(x.ctx.db,'image','u','g','late',caps,now+26001)).rejects.toThrow('quota_or_busy')
  await release(x.ctx.db,'image',next)
 })
 it('unknown upstream errors never expose keys or response bodies',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  x.native.generateImage.mockRejectedValue(new Error('secret-token-123'))
  expect(JSON.stringify(await run('image',x.call))).not.toContain('secret-token-123')
 })
 it('shows only allowlisted image failure reasons and logs elapsed time without raw error data',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  const info=vi.spyOn(x.ctx.logger,'info')
  x.native.generateImage.mockRejectedValue(Object.assign(new Error('secret response payload'),{code:'bad_response',detail:'image_too_large'}))
  const result=await run('image',x.call)
  expect(result.error?.message).toContain('1.2 MB')
  expect(info).toHaveBeenCalledWith('Google 能力调用未完成',expect.objectContaining({kind:'image',code:'bad_response',reason:'image_too_large',elapsed_ms:expect.any(Number)}))
  const y=setup();await y.ctx.db.exec(DDL)
  const log=vi.spyOn(y.ctx.logger,'info')
  y.native.generateImage.mockRejectedValue(Object.assign(new Error('secret response payload'),{code:'bad_response',detail:'secret-key-in-detail'}))
  expect(JSON.stringify(await run('image',y.call))).not.toMatch(/secret|payload/)
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|payload/)
 })
 it('Shanghai midnight resets daily counters but cannot bypass an in-flight lease',async()=>{
  const x=setup();await x.ctx.db.exec(DDL)
  const before=Date.parse('2026-12-08T15:59:59Z'),caps={global:1,user:1,group:1}
  const token=await reserve(x.ctx.db,'image','u','g','before',caps,before)
  await expect(reserve(x.ctx.db,'image','u','g','midnight',caps,before+1001)).rejects.toThrow('quota_or_busy')
  await release(x.ctx.db,'image',token)
  await expect(reserve(x.ctx.db,'image','u','g','after',caps,before+2000)).resolves.toBeTruthy()
 })
 it('cancelled calls and insufficient time never start generation',async()=>{
  const x=setup();await x.ctx.db.exec(DDL);const a=new AbortController();a.abort()
  expect((await run('image',{...x.call,signal:a.signal})).status).toBe('cancelled')
  expect((await run('image',{...x.call,deadline:Date.now()+1000})).error?.code).toBe('budget')
  expect(x.native.generateImage).not.toHaveBeenCalled()
 })
})
