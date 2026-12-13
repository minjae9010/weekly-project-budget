import path from 'node:path'
import os from 'node:os'
import {createReadStream} from 'node:fs'
import {readdir,stat} from 'node:fs/promises'
import {createInterface} from 'node:readline'
import {foldPath} from './guard.mjs'

export const tokenAgents=['claude']

const week = 7 * 86400000

async function collect(dir,found,test){
  let entries
  try { entries=await readdir(dir,{withFileTypes:true}) }
  catch(e){if(e.code==='ENOENT')return;throw e}
  for(const e of entries){
    const file=path.join(dir,e.name)
    if(e.isDirectory()) await collect(file,found,test)
    else if(e.isFile() && test(file,e.name)) found.push(file)
  }
}
function remember(record,row){
  if(!row || typeof row!=='object')return
  const usage=row.message?.usage
  const id=row.type==='assistant' ? row.message?.id : null
  const at=Date.parse(row.timestamp)
  if(!id || !Number.isFinite(at) || !usage)return
  const tokens=['input_tokens','cache_read_input_tokens','cache_creation_input_tokens','output_tokens'].reduce((a,k)=>a+(usage[k]||0),0)
  if(!Number.isSafeInteger(tokens)||tokens<0)return
  const existing=record.messages.get(id)
  if(!existing || existing.tokens<=tokens) record.messages.set(id,{at,tokens,cwd:row.cwd})
}
async function readUsage(file,record,size){
  if(size<=record.offset)return
  const lines=createInterface({input:createReadStream(file,{start:record.offset,end:size-1}),crlfDelay:Infinity})
  // JSONL writers sometimes expose their final partial row. Retry that suffix.
  let complete=true
  for await (const line of lines){
    if(!line.trim())continue
    try {remember(record,JSON.parse(line));complete=true} catch {complete=false}
  }
  if(complete)record.offset=size
}
export function tokenScanner(roots={
  claude:path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude'),'projects')
}){
  const cache=new Map()
  return async function scan(agent,spaces,window,observedAt=Date.now(),since=0){
    if(!window?.reset) return {used:{},reset:0,total:0}
    const span=(Number.isFinite(window.minutes) && window.minutes>0 ? window.minutes*60000 : week)
    const reset=window.reset, start=Math.max(reset-span,since)
    const paths=[]
    const root=roots[agent]
    await collect(root,paths,(_,name)=>name.endsWith('.jsonl'))
    const active=new Set()
    const norm=p=>foldPath(path.resolve(p))
    const directories=spaces.map(s=>({...s,dir:norm(s.path)})).sort((a,b)=>b.dir.length-a.dir.length)
    const messages=new Map()
    for(const file of paths){
      let info
      try {info=await stat(file)} catch(e){if(e.code==='ENOENT')continue;throw e}
      // 짧은 창(5시간 등)을 스캔하더라도 주간 범위 캐시는 유지해 반복 파일 읽기를 방지합니다.
      if(info.mtimeMs<Math.min(start, observedAt-week))continue
      active.add(file)
      let rec=cache.get(file)
      if(!rec || info.size<rec.offset || (rec.mtime!==info.mtimeMs && rec.size===info.size)){
        rec={messages:new Map(),offset:0};cache.set(file,rec)
      }
      if(rec.mtime!==info.mtimeMs || rec.size!==info.size){
        await readUsage(file,rec,info.size)
        rec.size=info.size;rec.mtime=info.mtimeMs
      }
      if(info.mtimeMs<start)continue
      for(const [id,m] of rec.messages){
        if(m.at<start || m.at>=reset || m.at>observedAt)continue
        const dir=m.cwd ? norm(m.cwd) : null
        const project=dir && directories.find(s=>s.dir===dir || dir.startsWith(s.dir.endsWith(path.sep)?s.dir:s.dir+path.sep))?.projectId
        if(!messages.has(id)||messages.get(id).tokens<m.tokens)messages.set(id,{project,tokens:m.tokens})
      }
    }
    for(const key of cache.keys())if(!active.has(key))cache.delete(key)
    const used={}
    let total=0
    for(const m of messages.values()){
      total+=m.tokens
      if(m.project) used[m.project]=(used[m.project]||0)+m.tokens
    }
    return {used,reset,total}
  }
}
