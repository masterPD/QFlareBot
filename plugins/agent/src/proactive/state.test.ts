import { describe, expect, it } from 'vitest'
import { proactiveConfig, proactiveDefaults as defaults, localDay } from './config.js'
import { authorize, emptyGroup, observe } from './state.js'
const c = { ...defaults, enabled: true, groups: ['g'] }
const start = Date.parse('2026-12-07T15:00:00Z')
function fixture() {
  const day = localDay(start, c.timezone)
  return { state: emptyGroup(day), global: { day, calls: 0 } }
}
const event = (now = start, id = 'id') => ({ group: 'g', id, text: 'hello', at: now, sampled: true, candidate: true })
describe('proactive admission', () => {
  it('disabled, empty whitelist and invalid config fail closed', () => {
    expect(proactiveConfig(undefined)).toBeNull()
    expect(proactiveConfig({ enabled: true })).toBeNull()
    for (const patch of [{probability: 1}, {cooldownSeconds: 0}, {contextLimit: 31}, {timezone:'invalid'}, {dailyLimit: NaN}]) {
      expect(proactiveConfig({...c, ...patch})).toBeNull()
    }
  })
  it('supports a bounded higher sampling rate and an optional fast model without changing existing defaults',()=>{
    expect(defaults.probability).toBe(0.05);expect(defaults.decisionModel).toBe('')
    for(const probability of [0,0.05,0.1,0.15,0.2])expect(proactiveConfig({...c,probability,decisionModel:'search'})).not.toBeNull()
    for(const patch of [{probability:0.201},{probability:Infinity},{decisionModel:42},{decisionModel:'a'.repeat(129)}]) {
      expect(proactiveConfig({...c,...patch})).toBeNull()
    }
  })
  it('Shanghai midnight differs from UTC and rolls over caps without dropping cooldown', () => {
    const {state, global}=fixture(); state.calls=200; state.sends=100; global.calls=200
    const midnight=Date.parse('2026-12-07T16:00:00Z')
    expect(observe(state,global,event(midnight),c,midnight,'t')).not.toBeNull()
    expect(state.calls).toBe(1); expect(state.sends).toBe(0)
    expect(localDay(midnight,c.timezone)).not.toBe(localDay(midnight-1,c.timezone))
    expect(authorize(state,'t',c,midnight)).toBe(true)
    expect(observe(state,global,event(midnight+1,'2'),c,midnight+1,'u')).toBeNull()
  })
  it('deduplicates both successful and unsampled events before sampling can be redrawn', () => {
    const {state,global}=fixture()
    expect(observe(state,global,{...event(),sampled:false},c,start,'t')).toBeNull()
    expect(observe(state,global,event(),c,start,'t')).toBeNull()
    expect(state.lines).toHaveLength(1); expect(global.calls).toBe(0)
  })
  it('ordinary context stays at 30 messages, text at 500 characters, expired events rejected', () => {
    const {state,global}=fixture()
    for(let i=0;i<40;i++) observe(state,global,{...event(start+i,String(i)),text:'x'.repeat(1000),sampled:false},c,start+i,'t')
    expect(state.lines).toHaveLength(30); expect(state.lines[0]!.text).toHaveLength(500)
    expect(observe(state,global,event(start-120001,'old'),c,start,'t')).toBeNull()
    expect(observe(state,global,event(start+10001,'future'),c,start,'t')).toBeNull()
  })
  it('one reservation, one send, no refund after unknown outcome, 60 second cooldown', () => {
    const {state,global}=fixture()
    expect(observe(state,global,event(),c,start,'t')).toBeTruthy()
    expect(observe(state,global,event(start+1,'other'),c,start+1,'u')).toBeNull()
    expect(authorize(state,'wrong',c,start)).toBe(false)
    expect(authorize(state,'t',c,start+1000)).toBe(true)
    expect(authorize(state,'t',c,start+1001)).toBe(false)
    expect(state.sends).toBe(1)
    expect(observe(state,global,event(start+60000,'third'),c,start+60000,'v')).toBeNull()
    expect(observe(state,global,event(start+81000,'fourth'),c,start+81000,'w')).toBeTruthy()
  })
  it('silence consumes call budget, group and global ceilings are independent', () => {
    const {state,global}=fixture()
    global.calls=c.globalDailyCalls
    expect(observe(state,global,event(),c,start,'t')).toBeNull()
    global.calls=0;state.calls=c.dailyCalls
    expect(observe(state,global,event(start,'new'),c,start,'t')).toBeNull()
    state.calls=0;state.sends=c.dailyLimit
    expect(observe(state,global,event(start,'new2'),c,start,'t')).toBeNull()
  })
  it('never permits more than 100 send attempts in one Shanghai day', () => {
    const begin=Date.parse('2026-12-07T01:00:00Z')
    const day=localDay(begin,c.timezone), state=emptyGroup(day), global={day,calls:0}
    let permitted=0
    for(let i=0;i<120;i++) {
      const now=begin+i*81000
      const r=observe(state,global,event(now,String(i)),c,now,String(i))
      if(r && authorize(state,r.token,c,now)) permitted++
    }
    expect(permitted).toBe(100);expect(state.sends).toBe(100)
  })
  it('suppresses unmarked echoes of attempted outgoing text', () => {
    const {state,global}=fixture()
    const r=observe(state,global,event(),c,start,'t')!
    authorize(state,r.token,c,start,'my reply')
    expect(observe(state,global,{...event(start+81000,'echo'),text:'my reply'},c,start+81000,'u')).toBeNull()
    expect(state.calls).toBe(1)
  })
  it('lease expiry stops stale results; dedupe overflow never evicts valid IDs', () => {
    const {state,global}=fixture()
    observe(state,global,event(),c,start,'t')
    expect(authorize(state,'t',c,start+20001)).toBe(false)
    state.seen=Array.from({length:2048},(_,i)=>({id:String(i),at:start}))
    expect(observe(state,global,event(start,'overflow'),c,start,'u')).toBeNull()
    expect(state.seen).toHaveLength(2048)
  })
})
