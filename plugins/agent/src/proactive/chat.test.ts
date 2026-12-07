import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockContext, createMockSession } from '@qqbot/sdk/testing'
import { defaultConfig } from '../config/index.js'
import { proactiveDefaults } from './config.js'
import { combinedContext, isHuman, parseDecision, proactiveChat } from './chat.js'
import { makeObject } from '../do/agent-test-object.js'
vi.mock('../persona.js', async importOriginal => ({ ...await importOriginal<object>(), getPersonaBinding: vi.fn(async () => undefined) }))
vi.mock('../prompt-fragments.js', async importOriginal => ({ ...await importOriginal<object>(), listActiveFragments: vi.fn(async () => []) }))
afterEach(() => vi.restoreAllMocks())
function setup() {
  const c = { ...defaultConfig, proactive: { ...proactiveDefaults, enabled:true, groups:['g'] }, system_prompt:'猫猫人格' }
  const { obj, storage } = makeObject()
  // Serialize transactions exactly as the platform does; the old upstream in-memory helper does not.
  let tail = Promise.resolve<unknown>(undefined)
  const transaction = storage.transaction.bind(storage)
  storage.transaction = callback => {
    const result = tail.then(() => transaction(callback)); tail = result.catch(() => undefined); return result
  }
  Object.assign(storage, { getAlarm: async () => 1, setAlarm: async () => undefined })
  const chat = vi.fn(async () => ({text:JSON.stringify({speak:true,text:'喵，这个话题有意思。'}),finish_reason:'stop'}))
  const reply = vi.fn(async () => ({ok:true,status:200,raw:{}}))
  const session = createMockSession({scene:'group',event:'qq.group.message',rawType:'GROUP_MESSAGE_CREATE',
    raw:{timestamp:new Date().toISOString()},targetId:'g',userId:'human',botId:'bot',atMe:false,messageId:'m',content:'今天天气不错'})
  const ctx = createMockContext({name:'agent',defaultConfig:c})
  Object.assign(ctx, { durable:{ get:()=>obj }, service:()=>({chat}) })
  Object.assign(session,{reply,canReply:true})
  const log = vi.spyOn(ctx.logger, 'info')
  vi.spyOn(Math,'random').mockReturnValue(0)
  return {c, obj, storage, ctx, session, chat, reply, log}
}
describe('proactive worker and DO integration', () => {
  it('concurrent duplicate events make one model call and one passive plain-text reply', async () => {
    const x=setup()
    await Promise.all(Array.from({length:20},()=>proactiveChat(x.session,x.ctx,x.c,false)))
    expect(x.chat).toHaveBeenCalledTimes(1); expect(x.reply).toHaveBeenCalledTimes(1)
    expect(x.chat.mock.calls[0]).toBeDefined()
    expect(JSON.stringify(x.chat.mock.calls)).toContain('猫猫人格')
    expect(x.reply).toHaveBeenCalledWith('喵，这个话题有意思。')
    expect((await x.obj.history(30)).at(-1)?.content).toBe('喵，这个话题有意思。')
  })
  it('concurrent distinct events cannot exceed one call or send reservation', async () => {
    const x=setup()
    await Promise.all(Array.from({length:20},(_,i)=>proactiveChat({...x.session,messageId:String(i)},x.ctx,x.c,false)))
    expect(x.chat).toHaveBeenCalledTimes(1); expect(x.reply).toHaveBeenCalledTimes(1)
  })
  it('explicit wake observes but never calls a model on the proactive path', async () => {
    const x=setup(); await proactiveChat(x.session,x.ctx,x.c,true)
    expect(x.chat).not.toHaveBeenCalled();expect(x.reply).not.toHaveBeenCalled()
  })
  it('silence, malformed JSON, tools and excessive output do not speak', async () => {
    for(const text of ['{"speak":false}', 'not json','{"speak":true,"text":"https://example.com"}']) {
      const x=setup();x.chat.mockResolvedValue({text,finish_reason:'stop'})
      await proactiveChat(x.session,x.ctx,x.c,false);expect(x.reply).not.toHaveBeenCalled()
    }
    expect(parseDecision({text:'{"speak":true,"text":"hi"}', tool_calls:[{id:'x',name:'http',arguments:'{}'}]})).toBeNull()
    expect(parseDecision({text:'{"speak":true,"text":"hi"}',finish_reason:'length'})).toBeNull()
  })
  it('permissions denied consume reservation, do not write history, and pause group', async () => {
    const x=setup();x.reply.mockResolvedValue({ok:false,status:403,raw:{}})
    await proactiveChat(x.session,x.ctx,x.c,false)
    expect(await x.obj.history(30)).toHaveLength(0)
    const state=await x.storage.get<{sends:number;blockedUntil:number}>('proactive:group:g')
    expect(state?.sends).toBe(1);expect(state!.blockedUntil).toBeGreaterThan(Date.now()+3500000)
  })
  it('delivery timeout never retries or refunds the send reservation', async () => {
    const x=setup(); x.reply.mockRejectedValue(new Error('network timeout'))
    await proactiveChat(x.session,x.ctx,x.c,false)
    expect(x.reply).toHaveBeenCalledTimes(1)
    expect((await x.storage.get<{sends:number}>('proactive:group:g'))?.sends).toBe(1)
  })
  it('successful completion starts a full 60-second quiet period', async () => {
    const x=setup();await proactiveChat(x.session,x.ctx,x.c,false)
    expect((await x.storage.get<{nextSend:number}>('proactive:group:g'))!.nextSend).toBeGreaterThan(Date.now()+59900)
  })
  it('alarm removes old plaintext and stops when no cleanup is needed', async () => {
    const x=setup();await proactiveChat(x.session,x.ctx,x.c,true)
    const later=Date.now()+7200000;vi.spyOn(Date,'now').mockReturnValue(later)
    await x.obj.alarm()
    const state=await x.storage.get<{lines:unknown[];seen:unknown[]}>('proactive:group:g')
    expect(state?.lines).toEqual([]);expect(state?.seen).toEqual([])
  })
  it('revocation invalidates in-flight token; grant reopens only permission block', async () => {
    const x=setup()
    const r=await x.obj.proactiveObserve({group:'g',id:'1',text:'hey',at:Date.now(),candidate:true,sampled:true},x.c.proactive)
    await x.obj.proactivePermission('g',false)
    expect(await x.obj.proactiveAuthorize('g',r!.token,x.c.proactive)).toBe(false)
    await x.obj.proactivePermission('g',true)
    expect((await x.storage.get<{blockedUntil:number}>('proactive:group:g'))?.blockedUntil).toBe(0)
  })
  it('bot/self/ignored senders, non-whitelist, stale events and isolation never call model', async () => {
    for(const patch of [{userId:'bot'},{targetId:'else'},{timestamp:Date.now()-121000},{raw:{author:{bot:true}}}, {canReply:false},{messageId:undefined}]) {
      const x=setup();Object.assign(x.session,patch)
      await proactiveChat(x.session,x.ctx,x.c,false);expect(x.chat).not.toHaveBeenCalled()
    }
    const x=setup(); x.c.isolate_sessions=true
    await proactiveChat(x.session,x.ctx,x.c,false);expect(x.chat).not.toHaveBeenCalled()
    expect(isHuman(x.session,['human'])).toBe(false)
  })
  it('does not log credentials or model errors, or send an error reply', async () => {
    const x=setup();x.chat.mockRejectedValue(new Error('secret-token'))
    await proactiveChat(x.session,x.ctx,x.c,false);expect(x.reply).not.toHaveBeenCalled()
    expect(JSON.stringify(x.log.mock.calls)).not.toContain('secret-token')
  })
  it('merges shared conversation and ring to the last 30 messages without duplicated inbound IDs', () => {
    const history=Array.from({length:30},(_,i)=>({messageId:String(i),role:'user' as const,content:'history',createdAt:i,toolCallsJson:null}))
    const lines=Array.from({length:30},(_,i)=>({id:String(i+10),text:'ring',at:i+10}))
    const combined=combinedContext(history,lines,30)
    expect(combined).toHaveLength(30);expect(combined[0]?.at).toBe(10)
  })
})
