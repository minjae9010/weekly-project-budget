import path from 'node:path'
import os from 'node:os'
import {createReadStream} from 'node:fs'
import {readdir,stat} from 'node:fs/promises'
import {createInterface} from 'node:readline'

export const tokenAgents=['claude']

// Use local Monday midnight on both sides of a daylight-saving transition.
export function weekBounds(now){
  const start=new Date(now)
  start.setDate(start.getDate()-(start.getDay()+6)%7)
  start.setHours(0,0,0,0)
  const end=new Date(start)
  end.setDate(end.getDate()+7)
  return {start:+start,reset:+end}
}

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
  return async function scan(agent,spaces,now=Date.now()){
    const {start,reset}=weekBounds(now)
    const paths=[]
    const root=roots[agent]
    await collect(root,paths,(_,name)=>name.endsWith('.jsonl'))
    const active=new Set()
    const norm=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p)
    const directories=spaces.map(s=>({...s,dir:norm(s.path)})).sort((a,b)=>b.dir.length-a.dir.length)
    const messages=new Map()
    for(const file of paths){
      let info
      try {info=await stat(file)} catch(e){if(e.code==='ENOENT')continue;throw e}
      if(info.mtimeMs<start)continue
      active.add(file)
      let rec=cache.get(file)
      if(!rec || info.size<rec.offset || (rec.mtime!==info.mtimeMs && rec.size===info.size)){
        rec={messages:new Map(),offset:0};cache.set(file,rec)
      }
      if(rec.mtime!==info.mtimeMs || rec.size!==info.size){
        await readUsage(file,rec,info.size)
        rec.size=info.size;rec.mtime=info.mtimeMs
      }
      for(const [id,m] of rec.messages){
        if(m.at<start || m.at>now)continue
        if(!m.cwd)continue
        const dir=norm(m.cwd)
        const project=directories.find(s=>s.dir===dir || dir.startsWith(s.dir.endsWith(path.sep)?s.dir:s.dir+path.sep))?.projectId
        if(project && (!messages.has(id)||messages.get(id).tokens<m.tokens))messages.set(id,{project,tokens:m.tokens})
      }
    }
    for(const key of cache.keys())if(!active.has(key))cache.delete(key)
    const used={}
    for(const m of messages.values())used[m.project]=(used[m.project]||0)+m.tokens
    return {used,reset}
  }
}
