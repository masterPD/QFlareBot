/** Google official Interactions API. No caller-controlled URL, headers or credentials. */
import type { ProviderConfig, ModelConfig } from './config/types.js'
import { LLMError } from './errors.js'
import { fetchJson } from './transport.js'
import type { TransportOptions } from './transport.js'
import { isRecord } from './json.js'

import type { GoogleNativeRequest, GoogleSearchResult, GoogleImageResult } from './contract.js'
export type { GoogleNativeRequest, GoogleSearchResult, GoogleImageResult } from './contract.js'
const API = 'https://generativelanguage.googleapis.com/v1beta/interactions'
const API_REVISION = '2026-05-20'
export function googleBody(kind: 'search' | 'image', model: string, prompt: string) {
  return {
    model:model.replace(/^models\//,''), input: prompt, store: false,
    ...(kind === 'search' ? {tools:[{type:'google_search'}]} : {response_format:{type:'image',aspect_ratio:'1:1',image_size:'1K'}}),
  }
}
function safeLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try { const u=new URL(value);return u.protocol==='https:' && !u.username && !u.password ? u.href : null } catch { return null }
}
function entity(text: string) {
  return text.replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>')
}
function suggestions(html: unknown): Array<{title:string;url:string}> {
  if (typeof html!=='string' || html.length>100000) return []
  const out:Array<{title:string;url:string}>=[]
  for(const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url=safeLink(entity(match[1]!));if(!url)continue
    const u=new URL(url);if(!['www.google.com','google.com'].includes(u.hostname)||u.pathname!=='/search')continue
    const title=entity(match[2]!.replace(/<[^>]*>/g,'')).trim().slice(0,200)
    if(title && !out.some(x=>x.url===url))out.push({title,url})
    if(out.length===5)break
  }
  return out
}
function output(json: unknown): {steps: Record<string,unknown>[]; blocks: Record<string,unknown>[]} {
  if(!isRecord(json) || json.status && json.status!=='completed')throw new LLMError('bad_response','Google 请求未完成')
  const steps=Array.isArray(json.steps)?json.steps.filter(isRecord):[]
  const blocks=steps.filter(x=>x.type==='model_output').flatMap(x=>Array.isArray(x.content)?x.content.filter(isRecord):[])
  return {steps,blocks}
}
export function parseGoogleSearch(json: unknown): GoogleSearchResult {
  const {steps,blocks}=output(json)
  const sources:GoogleSearchResult['sources']=[], rendered:GoogleSearchResult['suggestions']=[]
  const text=blocks.filter(x=>x.type==='text' && typeof x.text==='string').map(x=>x.text as string).join('\n')
  if(!text.trim()||text.length>12000)throw new LLMError('bad_response','Google 搜索结果为空或过长')
  for(const block of blocks) for(const a of Array.isArray(block.annotations)?block.annotations:[]) {
    if(!isRecord(a)||a.type!=='url_citation')continue
    const url=safeLink(a.url)
    if(url && sources.length<20 && !sources.some(x=>x.url===url)) sources.push({url,title:typeof a.title==='string'?a.title.slice(0,200):new URL(url).hostname})
  }
  for(const step of steps.filter(x=>x.type==='google_search_result')) for(const r of Array.isArray(step.result)?step.result:[]) {
    if(isRecord(r))rendered.push(...suggestions(r.search_suggestions))
  }
  if(!steps.some(x=>x.type==='google_search_call')||!sources.length)throw new LLMError('bad_response','本次没有可验证的 Google 搜索来源')
  return {text,sources,suggestions:rendered.slice(0,5),searched:true}
}
export function parseGoogleImage(json: unknown): GoogleImageResult {
  const {blocks}=output(json)
  const images=blocks.filter(x=>x.type==='image' && typeof x.data==='string')
  if(images.length!==1)throw new LLMError('bad_response','需要一张生成图片；请确认选用了生图模型')
  const b=images[0]!, data=b.data as string, mime=b.mime_type
  if(!['image/png','image/jpeg','image/webp'].includes(String(mime))||data.length>1600000||data.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw new LLMError('bad_response','生成图片格式或大小不受支持')
  let prefix='';try{prefix=atob(data.slice(0,Math.min(64,data.length)))}catch{throw new LLMError('bad_response','图片编码无效')}
  const valid=mime==='image/png'?prefix.startsWith('\x89PNG\r\n\x1a\n'):mime==='image/jpeg'?prefix.startsWith('\xff\xd8\xff'):prefix.startsWith('RIFF')&&prefix.slice(8,12)==='WEBP'
  if(!valid)throw new LLMError('bad_response','图片内容与格式不匹配')
  return {base64:data,mimeType:String(mime),byteSize:data.length*3/4-(data.endsWith('==')?2:data.endsWith('=')?1:0)}
}
export async function googleNative(kind:'search'|'image', target:{provider:ProviderConfig;model:ModelConfig}, request:GoogleNativeRequest, transport:TransportOptions) {
  if(typeof request.prompt!=='string'||!request.prompt.trim()||request.prompt.length>(kind==='search'?1500:4000))throw new LLMError('bad_request','缺少有效的搜索词或绘图描述')
  let url:URL;try{url=new URL(target.provider.base_url)}catch{throw new LLMError('config','Google 官方供应商地址无效')}
  if(url.origin!=='https://generativelanguage.googleapis.com'||url.username||url.password||!target.provider.api_key)throw new LLMError('unsupported','原生功能仅支持已配置密钥的 Google 官方供应商')
  const timeout=Math.min(18000,Math.max(1000,Number.isFinite(request.timeout_ms)?request.timeout_ms!:15000))
  const json=await fetchJson({url:API,init:{method:'POST',headers:{'content-type':'application/json','x-goog-api-key':target.provider.api_key,'Api-Revision':API_REVISION},body:JSON.stringify(googleBody(kind,target.model.model,request.prompt.trim()))}},
    {...transport,timeoutMs:timeout,maxRetries:0,signal:request.signal})
  return kind==='search'?parseGoogleSearch(json):parseGoogleImage(json)
}
