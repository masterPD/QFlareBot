export interface ProactiveConfig {
  enabled: boolean
  groups: string[]
  botUsers: string[]
  probability: number
  cooldownSeconds: number
  contextLimit: number
  dailyLimit: number
  dailyCalls: number
  globalDailyCalls: number
  timezone: string
}
export const proactiveDefaults: ProactiveConfig = {
  enabled: false, groups: [], botUsers: [], probability: 0.05,
  cooldownSeconds: 60, contextLimit: 30, dailyLimit: 100,
  dailyCalls: 200, globalDailyCalls: 200, timezone: 'Asia/Shanghai',
}
// Runtime validation is deliberate: old admin pages and imported JSON may bypass Schema.
export function proactiveConfig(value: unknown): ProactiveConfig | null {
  const c = { ...proactiveDefaults, ...(value && typeof value === 'object' ? value : {}) }
  if (c.enabled !== true) return null
  for (const k of ['groups', 'botUsers'] as const) {
    if (!Array.isArray(c[k]) || c[k].some(x => typeof x !== 'string' || !x.trim() || x.length > 128)) return null
  }
  if (!c.groups.length || c.groups.length > 20 || c.botUsers.length > 100) return null
  if (!Number.isFinite(c.probability) || c.probability < 0 || c.probability > 0.05) return null
  for (const [k, min, max] of [
    ['cooldownSeconds', 60, 3600], ['contextLimit', 1, 30], ['dailyLimit', 1, 100],
    ['dailyCalls', 1, 1000], ['globalDailyCalls', 1, 2000],
  ] as const) if (!Number.isInteger(c[k]) || c[k] < min || c[k] > max) return null
  try { new Intl.DateTimeFormat('en', { timeZone: c.timezone }).format() } catch { return null }
  return c
}
export function localDay(now: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}
export const proactiveSchema = {
  type: 'object', title: '主动聊天（默认关闭，先设置群白名单）', additionalProperties: false,
  properties: {
    enabled: { type: 'boolean', default: false },
    groups: { type: 'array', maxItems: 20, items: { type: 'string' }, default: [], title: '允许的 group_openid' },
    botUsers: { type: 'array', maxItems: 100, items: { type: 'string' }, default: [], title: '其他机器人的 member_openid（忽略）' },
    probability: { type: 'number', minimum: 0, maximum: 0.05, default: 0.05 },
    cooldownSeconds: { type: 'integer', minimum: 60, maximum: 3600, default: 60 },
    contextLimit: { type: 'integer', minimum: 1, maximum: 30, default: 30 },
    dailyLimit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
    dailyCalls: { type: 'integer', minimum: 1, maximum: 1000, default: 200 },
    globalDailyCalls: { type: 'integer', minimum: 1, maximum: 2000, default: 200 },
    timezone: { type: 'string', default: 'Asia/Shanghai' },
  },
}
