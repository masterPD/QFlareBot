import { describe, expect, it } from 'vitest'
import { proactiveConfig, proactiveDefaults, localDay } from './config.js'
import { observe, authorize, emptyGroup, openWindow, finish } from './state.js'
const c = { ...proactiveDefaults, enabled: true, groups: ['g'], followupEnabled: true }
const now = Date.parse('2026-12-08T01:00:00Z')
function setup() {
  const day = localDay(now, c.timezone), s = emptyGroup(day), g = { day, calls: 0 }
  openWindow(s, { userId: 'alice', messageId: 'wake', at: now }, c, now)
  return {s,g}
}
const event = (at: number, id: string, userId = 'alice') => ({ group:'g', id, text:'接着说', at, userId, candidate:true, sampled:false })
describe('bounded followup state machine', () => {
  it('is opt-in, validates settings, and keeps old stored configs compatible', () => {
    expect(proactiveDefaults.followupEnabled).toBe(false)
    expect(proactiveConfig({enabled:true,groups:['g']})?.followupSeconds).toBe(60)
    for (const patch of [{followupLimit:6},{followupSeconds:0},{followupIntervalSeconds:1},{followupEnabled:'yes'}]) {
      expect(proactiveConfig({...c,...patch})).toBeNull()
    }
  })
  it('same sender can continue without winning 5% sampling; another sender cannot', () => {
    const {s,g}=setup()
    expect(observe(s,g,event(now+10000,'b','bob'),c,now+10000,'bob')).toBeNull()
    expect(observe(s,g,event(now+10000,'a'),c,now+10000,'t')?.mode).toBe('followup')
  })
  it('preserves ten seconds after completion, caps at three rounds, and counts all daily budgets', () => {
    const {s,g}=setup(); let at=now+10000
    for(let i=0;i<3;i++) {
      const token=String(i), e=event(at,token)
      expect(observe(s,g,e,c,at,token)?.mode).toBe('followup')
      expect(authorize(s,token,c,at,'reply'+i)).toBe(true)
      finish(s,token,at+2000,false,c,{userId:'alice',messageId:e.id,at})
      expect(observe(s,g,event(at+11999,'too-fast'+i),c,at+11999,'blocked')).toBeNull()
      at+=12000
    }
    expect(s.window).toBeUndefined();expect(s.sends).toBe(3);expect(s.calls).toBe(3);expect(g.calls).toBe(3)
    expect(observe(s,g,{...event(at,'fourth'),sampled:true},c,at,'fourth')).toBeNull()
  })
  it('expired window never falls back to unsampled followup; random mode keeps its original cadence', () => {
    const {s,g}=setup()
    expect(observe(s,g,event(now+60000,'expired'),c,now+60000,'e')).toBeNull()
    expect(observe(s,g,{...event(now+60001,'random'),sampled:true},c,now+60001,'r')?.mode).toBe('random')
  })
  it('silence closes a window and consumes one judgment, but no send', () => {
    const {s,g}=setup();observe(s,g,event(now+10000,'a'),c,now+10000,'t')
    finish(s,'t',now+11000)
    expect(s.window).toBeUndefined();expect(g.calls).toBe(1);expect(s.sends).toBe(0)
  })
  it('duplicate events, concurrent reservations and capacity limits are shared with random mode', () => {
    const {s,g}=setup();const e=event(now+10000,'a')
    expect(observe(s,g,e,c,e.at,'t')).toBeTruthy()
    expect(observe(s,g,e,c,e.at,'t2')).toBeNull()
    expect(observe(s,g,event(e.at+1,'b'),c,e.at+1,'t3')).toBeNull()
    expect(s.window?.rounds).toBe(1)
    for(const cap of ['global','calls','sends']) {
      const f=setup();if(cap==='global')f.g.calls=c.globalDailyCalls
      if(cap==='calls')f.s.calls=c.dailyCalls
      if(cap==='sends')f.s.sends=c.dailyLimit
      expect(observe(f.s,f.g,e,c,e.at,'cap')).toBeNull()
    }
  })
  it('new explicit reply invalidates old model result and stale finish cannot close the new window', () => {
    const {s,g}=setup();observe(s,g,event(now+10000,'a'),c,now+10000,'t')
    openWindow(s,{userId:'bob',messageId:'new-wake',at:now+11000},c,now+11000)
    expect(authorize(s,'t',c,now+12000)).toBe(false)
    finish(s,'t',now+12000)
    expect(s.window?.userId).toBe('bob');expect(s.window?.rounds).toBe(0)
  })
  it('duplicate successful normal replies never reset the followup cap or window expiry', () => {
    const {s}=setup();s.window!.rounds=2
    expect(openWindow(s,{userId:'alice',messageId:'wake',at:now},c,now+50000)).toBe(false)
    expect(s.window?.rounds).toBe(2);expect(s.window?.until).toBe(now+60000)
  })
  it('permission failures close the window, and stale/disabled model results cannot send', () => {
    const {s,g}=setup();observe(s,g,event(now+10000,'a'),c,now+10000,'t')
    expect(authorize(s,'t',{...c,followupEnabled:false},now+11000)).toBe(false)
    finish(s,'t',now+11000,true)
    expect(s.window).toBeUndefined();expect(s.blockedUntil).toBe(now+3611000)
  })
  it('expired model result cannot authorize, and midnight resets the old followup window', () => {
    const {s,g}=setup();observe(s,g,event(now+59000,'a'),c,now+59000,'t')
    expect(authorize(s,'t',c,now+60000)).toBe(false)
    const midnight=Date.parse('2026-12-08T16:00:00Z')
    expect(observe(s,g,event(midnight,'next-day'),c,midnight,'midnight')).toBeNull()
    expect(s.window).toBeUndefined()
  })
  it('uncertain send outcomes keep the full SDK send budget plus cooldown and never refund', () => {
    const {s,g}=setup();observe(s,g,event(now+10000,'a'),c,now+10000,'t')
    authorize(s,'t',c,now+10000,'reply')
    expect(s.nextSend).toBe(now+90000);expect(s.window?.nextAt).toBe(now+40000)
    expect(authorize(s,'t',c,now+11000,'again')).toBe(false)
  })
})
