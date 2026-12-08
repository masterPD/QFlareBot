export interface Config {
  enabled: boolean; groups: string[]; searchEnabled: boolean; imageEnabled: boolean
  searchAlias: string; imageAlias: string
  searchDaily: number; searchGroupDaily: number; searchUserDaily: number
  imageDaily: number; imageGroupDaily: number; imageUserDaily: number
}
export const defaults: Config = {
  enabled:false,groups:[],searchEnabled:true,imageEnabled:false,
  searchAlias:'gemini-4-hydrogen',imageAlias:'image',
  searchDaily:100,searchGroupDaily:50,searchUserDaily:10,imageDaily:20,imageGroupDaily:10,imageUserDaily:3,
}
export function config(value: Config): Config | null {
  const c={...defaults,...value}
  if(c.enabled!==true||typeof c.searchEnabled!=='boolean'||typeof c.imageEnabled!=='boolean')return null
  if(!Array.isArray(c.groups)||!c.groups.length||c.groups.length>20||c.groups.some(x=>typeof x!=='string'||!x.trim()||x.length>128))return null
  for(const name of ['searchAlias','imageAlias'] as const) if(typeof c[name]!=='string'||!c[name].trim()||c[name].length>128)return null
  for(const name of ['searchDaily','searchGroupDaily','searchUserDaily','imageDaily','imageGroupDaily','imageUserDaily'] as const)if(!Number.isInteger(c[name])||c[name]<1||c[name]>1000)return null
  return c
}
const limit=(title:string,value:number)=>({type:'integer',title,minimum:1,maximum:1000,default:value})
export const schema={type:'object',properties:{
  enabled:{type:'boolean',title:'启用 Google 搜索与生图',default:false},
  groups:{type:'array',title:'允许的群 group_openid',maxItems:20,items:{type:'string'},default:[]},
  searchEnabled:{type:'boolean',title:'启用 Google Search',default:true},imageEnabled:{type:'boolean',title:'启用 AI 生图（可能计费）',default:false},
  searchAlias:{type:'string',title:'搜索使用的 LLM 模型别名',default:defaults.searchAlias},
  imageAlias:{type:'string',title:'生图使用的 LLM 模型别名',default:'image'},
  searchDaily:limit('搜索：全机器人每日调用上限',100),searchGroupDaily:limit('搜索：每群每日调用上限',50),searchUserDaily:limit('搜索：每人每日调用上限',10),
  imageDaily:limit('生图：全机器人每日调用上限',20),imageGroupDaily:limit('生图：每群每日调用上限',10),imageUserDaily:limit('生图：每人每日调用上限',3),
}}
