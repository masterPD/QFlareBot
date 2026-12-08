import type { PluginDB } from '@qqbot/sdk'
export const DDL = `CREATE TABLE IF NOT EXISTS {quota} (id TEXT PRIMARY KEY, day TEXT NOT NULL, data TEXT NOT NULL, busy_until INTEGER NOT NULL, token TEXT NOT NULL); CREATE TABLE IF NOT EXISTS {calls} (id TEXT PRIMARY KEY, expires INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS {calls_expiry} ON {calls} (expires)`
export async function hash(value:string):Promise<string> {
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))
  return [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('')
}
/** One atomic SQLite UPDATE reserves all daily budgets and the global kind-specific lease. */
export async function reserve(db:PluginDB,kind:'search'|'image',user:string,group:string,key:string,caps:{global:number;group:number;user:number},now=Date.now()) {
  if(!key||key.length>4096)throw new Error('invalid_call')
  const callId=await hash(kind+':'+key)
  const inserted=await db.run('INSERT OR IGNORE INTO {calls} (id,expires) VALUES (?,?)',callId,now+2*86400000)
  if(!inserted.changes)throw new Error('duplicate_call')
  await db.run('DELETE FROM {calls} WHERE expires < ?',now)
  await db.run("INSERT OR IGNORE INTO {quota} (id,day,data,busy_until,token) VALUES (?,?,'{}',0,'')",kind,'')
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(now)
  const gp='$.g_'+await hash(group), up='$.u_'+await hash(user), args:unknown[]=[]
  const bind=(v:unknown)=>{args.push(v);return '?'}
  const count=(path:string)=>`(CASE WHEN day=${bind(day)} THEN coalesce(json_extract(data,${bind(path)}),0) ELSE 0 END)`
  const token=crypto.randomUUID()
  const sql=`UPDATE {quota} SET day=${bind(day)},data=json_set(CASE WHEN day=${bind(day)} THEN data ELSE '{}' END,
    '$.total',${count('$.total')}+1,${bind(gp)},${count(gp)}+1,${bind(up)},${count(up)}+1),busy_until=${bind(now+25000)},token=${bind(token)}
    WHERE id=${bind(kind)} AND busy_until<=${bind(now)} AND ${count('$.total')}<${bind(caps.global)} AND ${count(gp)}<${bind(caps.group)} AND ${count(up)}<${bind(caps.user)}`
  if(!(await db.run(sql,...args)).changes)throw new Error('quota_or_busy')
  return token
}
export async function release(db:PluginDB,kind:string,token:string) {
  await db.run('UPDATE {quota} SET busy_until=0 WHERE id=? AND token=?',kind,token)
}
