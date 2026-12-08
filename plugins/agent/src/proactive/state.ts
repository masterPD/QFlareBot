import type { ProactiveConfig } from './config.js'
import { localDay } from './config.js'
export interface Line { id: string; text: string; at: number; userId?: string }
export interface FollowupWindow {
  id: string; userId: string; until: number; nextAt: number; rounds: number
}
export interface GroupState {
  day: string; calls: number; sends: number; nextCall: number; nextSend: number
  lease?: {
    token: string; until: number; sending?: boolean; cooldownMs?: number
    mode?: 'random' | 'followup'; windowId?: string; userId?: string
  }
  window?: FollowupWindow
  lastAnchor?: { id: string; at: number }
  outgoing?: Array<{ text: string; at: number }>
  seen: Array<{ id: string; at: number }>; lines: Line[]; blockedUntil: number
}
export interface GlobalState { day: string; calls: number }
export function emptyGroup(day: string): GroupState {
  return { day, calls: 0, sends: 0, nextCall: 0, nextSend: 0, seen: [], lines: [], blockedUntil: 0 }
}
export interface ReplyAnchor { userId: string; messageId: string; at: number }
export function openWindow(s: GroupState, anchor: ReplyAnchor, c: ProactiveConfig, now: number): boolean {
  if (!c.followupEnabled || !anchor.userId || c.botUsers.includes(anchor.userId) || !anchor.messageId ||
    !Number.isFinite(anchor.at) || now - anchor.at > 120_000 || anchor.at > now + 10_000 || s.blockedUntil > now ||
    s.lastAnchor?.id === anchor.messageId || s.lastAnchor && anchor.at < s.lastAnchor.at) return false
  s.lastAnchor = { id: anchor.messageId, at: anchor.at }
  s.window = { id: anchor.messageId, userId: anchor.userId, until: now + c.followupSeconds * 1000,
    nextAt: now + c.followupIntervalSeconds * 1000, rounds: 0 }
  return true
}
export interface Observe {
  group: string; id: string; text: string; at: number; candidate: boolean; sampled: boolean; userId?: string
}
// Called only inside one DO transaction. Both modes share the same lease and daily budgets.
export function observe(s: GroupState, global: GlobalState, e: Observe, c: ProactiveConfig, now: number, token: string) {
  const day = localDay(now, c.timezone)
  if (s.day !== day) { s.day = day; s.calls = 0; s.sends = 0; delete s.window }
  if (global.day !== day) { global.day = day; global.calls = 0 }
  if (e.at > now + 10_000 || now - e.at > 120_000 || !e.id || e.id.length > 256) return null
  s.seen = s.seen.filter(x => now - x.at < 300_000)
  if (s.seen.some(x => x.id === e.id) || s.seen.length >= 2048) return null
  s.seen.push({ id: e.id, at: now })
  s.outgoing = (s.outgoing ?? []).filter(x => now - x.at < 300_000)
  if (s.outgoing.some(x => x.text === e.text)) return null
  s.lines = [...s.lines.filter(x => now - x.at < 3600_000),
    { id: e.id, text: e.text.slice(0, 500), at: e.at, ...(e.userId ? { userId: e.userId } : {}) }]
    .sort((a, b) => a.at - b.at).slice(-c.contextLimit)
  if (s.window && (s.window.until <= now || !c.followupEnabled || s.window.rounds >= c.followupLimit)) delete s.window
  const window = s.window
  const followup = !!window && !!e.userId && e.userId === window.userId
  if (!e.candidate || s.lease && s.lease.until > now || s.blockedUntil > now ||
    s.calls >= c.dailyCalls || global.calls >= c.globalDailyCalls || s.sends >= c.dailyLimit) return null
  if (followup ? now < window.nextAt : !e.sampled || now < Math.max(s.nextCall, s.nextSend)) return null
  const mode = followup ? 'followup' as const : 'random' as const
  s.calls++; global.calls++
  s.nextCall = now + Math.max(60_000, c.cooldownSeconds * 1000)
  if (followup) { window.rounds++; window.nextAt = now + c.followupIntervalSeconds * 1000 }
  s.lease = { token, until: now + 20_000, mode, userId: e.userId, ...(followup ? { windowId: window.id } : {}) }
  return { token, lines: s.lines, mode }
}
export function authorize(s: GroupState, token: string, c: ProactiveConfig, now: number, text = ''): boolean {
  const lease = s.lease
  if (s.day !== localDay(now, c.timezone) || lease?.token !== token || lease.until <= now || lease.sending ||
    s.sends >= c.dailyLimit || s.blockedUntil > now) return false
  if (lease.mode === 'followup') {
    if (!c.followupEnabled || !s.window || s.window.id !== lease.windowId || s.window.userId !== lease.userId ||
      s.window.until <= now || s.window.rounds > c.followupLimit) return false
  } else if (s.nextSend > now) return false
  // Reserve before I/O; unknown outcomes never refund. Include SDK's 20s maximum send budget.
  s.sends++; s.nextSend = now + c.cooldownSeconds * 1000 + 20_000
  lease.sending = true
  lease.cooldownMs = c.cooldownSeconds * 1000
  if (lease.mode === 'followup' && s.window) s.window.nextAt = now + 20_000 + c.followupIntervalSeconds * 1000
  if (text) s.outgoing = [...(s.outgoing ?? []), { text, at: now }].slice(-10)
  return true
}
export function finish(s: GroupState, token: string, now: number, denied = false, c?: ProactiveConfig, delivered?: ReplyAnchor) {
  const lease = s.lease
  if (lease?.token !== token) return
  if (lease.sending) s.nextSend = now + (lease.cooldownMs ?? 60_000)
  if (lease.mode === 'followup' && s.window && s.window.id === lease.windowId) {
    if (!delivered || !c || !c.followupEnabled || s.window.rounds >= c.followupLimit) delete s.window
    else { s.window.until = now + c.followupSeconds * 1000; s.window.nextAt = now + c.followupIntervalSeconds * 1000 }
  } else if (lease.mode !== 'followup' && delivered && c) openWindow(s, delivered, c, now)
  delete s.lease
  if (denied) { s.blockedUntil = now + 3600_000; delete s.window }
}
