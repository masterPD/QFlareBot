import type { ProactiveConfig } from './config.js'
import { localDay } from './config.js'
export interface Line { id: string; text: string; at: number }
export interface GroupState {
  day: string; calls: number; sends: number; nextCall: number; nextSend: number
  lease?: { token: string; until: number; sending?: boolean; cooldownMs?: number }
  outgoing?: Array<{ text: string; at: number }>;
  seen: Array<{ id: string; at: number }>; lines: Line[]; blockedUntil: number
}
export interface GlobalState { day: string; calls: number }
export function emptyGroup(day: string): GroupState {
  return { day, calls: 0, sends: 0, nextCall: 0, nextSend: 0, seen: [], lines: [], blockedUntil: 0 }
}
export interface Observe { group: string; id: string; text: string; at: number; candidate: boolean; sampled: boolean }
// Pure transition, called only inside one DO storage transaction; never an isolate-local lock.
export function observe(s: GroupState, global: GlobalState, e: Observe, c: ProactiveConfig, now: number, token: string) {
  const day = localDay(now, c.timezone)
  if (s.day !== day) { s.day = day; s.calls = 0; s.sends = 0 }
  if (global.day !== day) { global.day = day; global.calls = 0 }
  if (e.at > now + 10_000 || now - e.at > 120_000 || !e.id || e.id.length > 256) return null
  s.seen = s.seen.filter(x => now - x.at < 300_000)
  if (s.seen.some(x => x.id === e.id)) return null
  // Never evict still-valid dedupe entries: fail closed during extreme bursts.
  if (s.seen.length >= 2048) return null
  s.seen.push({ id: e.id, at: now })
  s.outgoing = (s.outgoing ?? []).filter(x => now - x.at < 300_000)
  if (s.outgoing.some(x => x.text === e.text)) return null
  s.lines = [...s.lines.filter(x => now - x.at < 3600_000), { id: e.id, text: e.text.slice(0, 500), at: e.at }]
    .sort((a, b) => a.at - b.at).slice(-c.contextLimit)
  if (!e.candidate || !e.sampled || s.lease && s.lease.until > now || now < Math.max(s.nextCall, s.nextSend, s.blockedUntil) ||
    s.calls >= c.dailyCalls || global.calls >= c.globalDailyCalls || s.sends >= c.dailyLimit) return null
  s.calls++; global.calls++
  s.nextCall = now + Math.max(60_000, c.cooldownSeconds * 1000)
  s.lease = { token, until: now + 20_000 }
  return { token, lines: s.lines }
}
export function authorize(s: GroupState, token: string, c: ProactiveConfig, now: number, text = ''): boolean {
  if (s.day !== localDay(now, c.timezone) || s.lease?.token !== token || s.lease.until <= now || s.lease.sending ||
    s.sends >= c.dailyLimit || s.nextSend > now || s.blockedUntil > now) return false
  // Consume BEFORE the network side effect. An ambiguous timeout must never refund/retry.
  s.sends++; s.nextSend = now + c.cooldownSeconds * 1000 + 20_000
  s.lease.sending = true
  s.lease.cooldownMs = c.cooldownSeconds * 1000
  if (text) s.outgoing = [...(s.outgoing ?? []), { text, at: now }].slice(-10)
  return true
}
