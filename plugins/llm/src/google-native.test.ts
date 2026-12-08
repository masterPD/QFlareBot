import {describe,it,expect,vi} from 'vitest'
import {googleNative,googleBody,parseGoogleSearch,parseGoogleImage} from './google-native.js'
import {LLM} from './service.js'
import {readJsonLimited,ResponseTooLarge} from './http.js'
import {GOOGLE_IMAGE_MAX_BYTES,GOOGLE_IMAGE_RESPONSE_BYTES} from './google-native.js'
import {fixedStore} from './store.js'
import {createDefaultConfig} from './config/defaults.js'
const logger={debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()}
const key='private-test-google-key'
const target={provider:{id:'g',name:'Google',protocol:'gemini' as const,base_url:'https://generativelanguage.googleapis.com/v1beta',api_key:key,enabled:true},model:{alias:'chat',provider:'g',model:'gemini-4-hydrogen',enabled:true}}
const search={status:'completed',steps:[{type:'google_search_call',arguments:{queries:['test']}},{type:'google_search_result',result:[{search_suggestions:'<a href="https://www.google.com/search?q=test&amp;hl=zh">test 搜索</a><a href="javascript:alert(1)">bad</a>'}]},{type:'model_output',content:[{type:'text',text:'真实答案',annotations:[{type:'url_citation',title:'官方来源',url:'https://example.com/source'},{type:'url_citation',url:'javascript:bad'}]}]}]}
const image={status:'completed',steps:[{type:'model_output',content:[{type:'image',mime_type:'image/png',data:btoa('\x89PNG\r\n\x1a\n'+'x'.repeat(64))}]}]}
describe('Google official native capabilities',()=>{
 it('preserves actual search citations and Google suggestion links without HTML',()=>{
  const r=parseGoogleSearch(search);expect(r.text).toBe('真实答案');expect(r.searched).toBe(true)
  expect(r.sources).toEqual([{title:'官方来源',url:'https://example.com/source'}])
  expect(r.suggestions).toEqual([{title:'test 搜索',url:'https://www.google.com/search?q=test&hl=zh'}])
 })
 it('never labels model-only responses as real web searches',()=>{
  expect(()=>parseGoogleSearch({steps:search.steps.slice(1)})).toThrow('可验证')
  expect(()=>parseGoogleSearch({steps:[{type:'google_search_call'},{type:'model_output',content:[{type:'text',text:'你好'}]}]})).toThrow('可验证')
 })
 it('accepts exactly one bounded PNG/JPEG/WebP image and no arbitrary URL downloads',()=>{
  expect(parseGoogleImage(image).mimeType).toBe('image/png')
  expect(()=>parseGoogleImage({steps:[{type:'model_output',content:[{type:'image',url:'https://evil.test'}]}]})).toThrow()
  expect(()=>parseGoogleImage({steps:[{type:'model_output',content:[{type:'image',mime_type:'image/png',data:btoa('not an image') }]}]})).toThrow()
  expect(()=>parseGoogleImage({steps:[{type:'model_output',content:[...image.steps[0]!.content,...image.steps[0]!.content]}]})).toThrow()
 })
 it('rejects pending/refused responses rather than pretending a task finished',()=>{
  expect(()=>parseGoogleImage({status:'in_progress',steps:[]})).toThrow('未完成')
  expect(()=>parseGoogleImage({status:'completed',steps:[]})).toThrow('生图模型')
 })
 it('uses the fixed official URL and saved key, stateless requests and no implicit retries',async()=>{
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify(search)))
  const r=await googleNative('search',target,{prompt:'test'}, {fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000,apiKey:key},timeoutMs:18000,maxRetries:2})
  expect('sources' in r).toBe(true)
  const [url,init]=fetch.mock.calls[0]!
  expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
  expect(init.headers['x-goog-api-key']).toBe(key)
  expect(JSON.parse(init.body)).toEqual({model:'gemini-4-hydrogen',input:'test',store:false,tools:[{type:'google_search'}]})
  expect(JSON.stringify(r)).not.toContain(key)
 })
 it('does not send credentials to non-official domains or redirect targets',async()=>{
  const fetch=vi.fn()
  await expect(googleNative('search',{...target,provider:{...target.provider,base_url:'https://evil.test/v1beta'}},{prompt:'test'}, {fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000},timeoutMs:18000,maxRetries:0})).rejects.toThrow('官方')
  expect(fetch).not.toHaveBeenCalled()
 })
 it('billed image failures are never retried even if chat retries are enabled',async()=>{
  const fetch=vi.fn().mockResolvedValue(new Response('{"error":{"message":"upstream failure"}}',{status:503}))
  await expect(googleNative('image',target,{prompt:'cat'}, {fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000},timeoutMs:18000,maxRetries:2})).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(1)
 })
 it('upstream errors are redacted and redirects are not followed',async()=>{
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify({error:{message:'bad '+key}}),{status:400}))
  let message=''
  try {await googleNative('search',target,{prompt:'test'}, {fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000,apiKey:key},timeoutMs:18000,maxRetries:0})} catch(error) {message=String(error)}
  expect(message).not.toContain(key)
  expect(fetch.mock.calls[0]![1].redirect).toBe('manual')
 })
 it('invalid inputs and oversized images fail before unsafe work',async()=>{
  const fetch=vi.fn()
  await expect(googleNative('search',target,{prompt:''},{fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000},timeoutMs:18000,maxRetries:0})).rejects.toThrow('搜索词')
  expect(fetch).not.toHaveBeenCalled()
  expect(()=>parseGoogleImage({steps:[{type:'model_output',content:[{type:'image',mime_type:'image/png',data:'A'.repeat(4*Math.ceil(GOOGLE_IMAGE_MAX_BYTES/3)+4)}]}]})).toThrow('大小')
 })
 it('requests compact JPEG and accepts a JPEG signature',async()=>{
  const jpeg={status:'completed',steps:[{type:'model_output',content:[{type:'image',mime_type:'image/jpeg',data:btoa('\xff\xd8\xff'+'x'.repeat(69))}]}]}
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify(jpeg)))
  const result=await googleNative('image',target,{prompt:'cat'},{fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000},timeoutMs:18000,maxRetries:0})
  expect('mimeType' in result && result.mimeType).toBe('image/jpeg')
  expect(JSON.parse(fetch.mock.calls[0]![1].body).response_format).toEqual({type:'image',mime_type:'image/jpeg',aspect_ratio:'1:1',image_size:'1K'})
 })
 it('distinguishes missing, multiple, oversized, malformed and mismatched images with fixed reason codes',()=>{
  const cases=[
   [[], 'image_missing'],
   [[...image.steps[0]!.content,...image.steps[0]!.content], 'image_multiple'],
   [[{type:'image',mime_type:'image/png',data:'A'.repeat(4*Math.ceil(GOOGLE_IMAGE_MAX_BYTES/3)+4)}], 'image_too_large'],
   [[{type:'image',mime_type:'image/svg+xml',data:'AAAA'}], 'image_mime'],
   [[{type:'image',mime_type:'image/png',data:'%%%='}], 'image_encoding'],
   [[{type:'image',mime_type:'image/png',data:btoa('not an image')}], 'image_signature'],
  ] as const
  for(const [content,detail] of cases) {
   let caught:unknown
   try {parseGoogleImage({status:'completed',steps:[{type:'model_output',content}]})}catch(error){caught=error}
   expect(caught).toMatchObject({code:'bad_response',detail})
  }
 })
 it('reports an unreadable or truncated image response without leaking its contents',async()=>{
  const fetch=vi.fn().mockResolvedValue(new Response('{"secret":"'+key))
  await expect(googleNative('image',target,{prompt:'cat'},{fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000,apiKey:key},timeoutMs:18000,maxRetries:0})).rejects.toMatchObject({code:'bad_response',detail:'image_response_invalid'})
  expect(fetch).toHaveBeenCalledOnce()
 })
 it('accepts image JSON over the chat limit without changing search limits or decoding the whole image',async()=>{
  const data=btoa('\xff\xd8\xff')+'A'.repeat(3*1024*1024)
  const json=JSON.stringify({status:'completed',steps:[{type:'model_output',content:[{type:'image',mime_type:'image/jpeg',data}]}]})
  const fetch=vi.fn().mockImplementation(async()=>new Response(json))
  const opts={fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000},timeoutMs:18000,maxRetries:0}
  const result=await googleNative('image',target,{prompt:'cat'},opts)
  expect('byteSize' in result && result.byteSize).toBe(data.length*3/4)
  await expect(googleNative('search',target,{prompt:'weather'},opts)).rejects.toMatchObject({code:'bad_response'})
  expect(fetch).toHaveBeenCalledTimes(2)
 })
 it('distinguishes oversized image transport responses without retries and cancels excess data',async()=>{
  const cancel=vi.fn()
  const stream=new ReadableStream({start(c){c.enqueue(new Uint8Array(GOOGLE_IMAGE_RESPONSE_BYTES+1))},cancel})
  const fetch=vi.fn().mockResolvedValue(new Response(stream))
  await expect(googleNative('image',target,{prompt:'cat'},{fetch,logger,context:{provider:'g',alias:'chat',timeoutMs:18000},timeoutMs:18000,maxRetries:2})).rejects.toMatchObject({code:'bad_response',detail:'image_response_too_large'})
  expect(fetch).toHaveBeenCalledOnce();expect(cancel).toHaveBeenCalledOnce()
 })
 it('strict JSON reads enforce byte limits at chunk boundaries, including missing length headers',async()=>{
  expect(await readJsonLimited(new Response('{}'),2,true)).toEqual({})
  const unicode=JSON.stringify({猫:1}),size=new TextEncoder().encode(unicode).byteLength
  expect(await readJsonLimited(new Response(unicode),size,true)).toEqual({猫:1})
  await expect(readJsonLimited(new Response(unicode),size-1,true)).rejects.toBeInstanceOf(ResponseTooLarge)
  const cancel=vi.fn();let count=0
  const stream=new ReadableStream({pull(c){if(count++===0)c.enqueue(new TextEncoder().encode('{}'));else c.enqueue(new TextEncoder().encode(' '))},cancel})
  await expect(readJsonLimited(new Response(stream),2,true)).rejects.toBeInstanceOf(ResponseTooLarge)
  expect(cancel).toHaveBeenCalledOnce()
  await expect(readJsonLimited(new Response('{}',{headers:{'content-length':'3'}}),2,true)).rejects.toBeInstanceOf(ResponseTooLarge)
 })
 it('new methods use the same provider store and leave chat contract version unchanged',async()=>{
  const c=createDefaultConfig();c.providers=[target.provider];c.models=[target.model];c.default_model='chat'
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify(image)))
  const llm=new LLM({store:fixedStore(c),logger,fetch})
  expect(llm.contractVersion).toBe(1)
  expect((await llm.generateImage({prompt:'cat'})).byteSize).toBeGreaterThan(0)
  expect(JSON.stringify(await llm.listModels())).not.toContain(key)
  expect(googleBody('image','models/gemini-3.1-flash-lite-image','cat').model).toBe('gemini-3.1-flash-lite-image')
 })
})
