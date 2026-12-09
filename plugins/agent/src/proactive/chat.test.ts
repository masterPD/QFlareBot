import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockContext, createMockSession } from '@qqbot/sdk/testing'
import { defaultConfig } from '../config/index.js'
import { proactiveDefaults } from './config.js'
import { combinedContext, isHuman, parseDecision, proactiveChat, recordDirectReply } from './chat.js'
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
  Object.assign(ctx, { botId:'bot', durable:{ get:()=>obj }, service:()=>({chat}) })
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
  it('uses the configured fast model only on implicit chatter, with sampling still enforced',async()=>{
    const x=setup();x.c.proactive.probability=0.15;x.c.proactive.decisionModel='search'
    vi.spyOn(Math,'random').mockReturnValue(0.1)
    await proactiveChat(x.session,x.ctx,x.c,false)
    expect(x.chat.mock.calls[0]).toBeDefined()
    const request=vi.mocked(x.chat).mock.calls[0] as unknown as [{model:string;messages:Array<{role:string;content:string}>}]
    expect(request[0].model).toBe('search')
    expect(JSON.stringify(request[0].messages)).toContain('不必等别人@你')
    expect(x.c.model).toBe(defaultConfig.model)
    const y=setup();y.c.proactive.probability=0.15
    vi.spyOn(Math,'random').mockReturnValue(0.16)
    await proactiveChat(y.session,y.ctx,y.c,false)
    expect(y.chat).not.toHaveBeenCalled()
  })
  it('concurrent distinct events cannot exceed one call or send reservation', async () => {
    const x=setup()
    await Promise.all(Array.from({length:20},(_,i)=>proactiveChat({...x.session,messageId:String(i)},x.ctx,x.c,false)))
    expect(x.chat).toHaveBeenCalledTimes(1); expect(x.reply).toHaveBeenCalledTimes(1)
  })
  it('recordDirectReply fails closed for old queued records, bots, disabled features and stale replies', async () => {
    const x=setup();x.c.proactive.followupEnabled=true
    const message={conversation:'group:g',scene:'group' as const,targetId:'g',userId:'human',userName:'',
      text:'hello',displayText:'hello',attachments:[],receivedAt:Date.now(),passiveMessageId:'wake',followupEligible:true}
    for(const patch of [{followupEligible:undefined},{followupEligible:false},{userId:'bot'}, {receivedAt:Date.now()-121000}]) {
      await recordDirectReply(x.ctx,x.c,{...message,...patch})
      expect((await x.storage.get<{window?:unknown}>('proactive:group:g'))?.window).toBeUndefined()
    }
    await recordDirectReply(x.ctx,x.c,message)
    expect((await x.storage.get<{window?:{userId:string}}>('proactive:group:g'))?.window?.userId).toBe('human')
  })
  it('model silence ends followup, logs a decision without content, and does not send', async () => {
    const x=setup();x.c.proactive.followupEnabled=true
    const earlier=Date.now()-11000
    await x.obj.proactiveOpenWindow('g',{userId:'human',messageId:'wake',at:earlier},x.c.proactive)
    const state=await x.storage.get<{window:{nextAt:number}}>('proactive:group:g');state!.window.nextAt=earlier
    await x.storage.put('proactive:group:g',state)
    x.chat.mockResolvedValue({text:'{"speak":false}',finish_reason:'stop'})
    vi.spyOn(Math,'random').mockReturnValue(0.99)
    await proactiveChat(x.session,x.ctx,x.c,false)
    expect(x.chat).toHaveBeenCalledTimes(1);expect(x.reply).not.toHaveBeenCalled()
    expect((await x.storage.get<{window?:unknown}>('proactive:group:g'))?.window).toBeUndefined()
    expect(JSON.stringify(x.log.mock.calls)).toContain('followup')
    expect(JSON.stringify(x.log.mock.calls)).not.toContain(x.session.content)
  })
  it('model context attributes speakers without leaking user identifiers', () => {
    const data=combinedContext([], [{id:'1',text:'hi',at:1,userId:'private-alice'},{id:'2',text:'yo',at:2,userId:'private-bob'}],30,'private-alice')
    expect(data.map(x=>x.speaker)).toEqual(['current_user','other_user'])
    expect(JSON.stringify(data)).not.toContain('private-')
  })
  it('failed history persistence after delivery does not cause a permission backoff or repeat send', async () => {
    const x=setup();vi.spyOn(x.obj,'proactiveRemember').mockRejectedValue(new Error('db unavailable'))
    await proactiveChat(x.session,x.ctx,x.c,false)
    expect(x.reply).toHaveBeenCalledOnce()
    expect((await x.storage.get<{blockedUntil:number}>('proactive:group:g'))?.blockedUntil).toBe(0)
  })
  it('quoted replies on an at-message event can follow an open window but never start random chatter', async () => {
    const x=setup();x.c.proactive.followupEnabled=true
    const earlier=Date.now()-11000
    await x.obj.proactiveOpenWindow('g',{userId:'human',messageId:'wake',at:earlier},x.c.proactive)
    const state=await x.storage.get<{window:{nextAt:number}}>('proactive:group:g');state!.window.nextAt=earlier
    await x.storage.put('proactive:group:g',state)
    Object.assign(x.session,{event:'qq.group.at_message'})
    vi.spyOn(Math,'random').mockReturnValue(0.99)
    await proactiveChat(x.session,x.ctx,x.c,false)
    expect(x.reply).toHaveBeenCalledOnce()
    const y=setup();Object.assign(y.session,{event:'qq.group.at_message'})
    await proactiveChat(y.session,y.ctx,y.c,false)
    expect(y.chat).not.toHaveBeenCalled()
  })
  it('a permission rejection before the first message blocks opening a window', async () => {
    const x=setup();x.c.proactive.followupEnabled=true
    await x.obj.proactivePermission('g',false)
    expect(await x.obj.proactiveOpenWindow('g',{userId:'human',messageId:'wake',at:Date.now()},x.c.proactive)).toBe(false)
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
