import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {lstat,readFile} from 'node:fs/promises'
import {codexExecutable} from './account.mjs'
import {agentHookDefinition,agentHookFiles} from './setup.mjs'

async function withCodex(home,cwd,use) {
  const child=spawn(await codexExecutable(),['app-server','--listen','stdio://'],{
    cwd,env:{...process.env,CODEX_HOME:home},stdio:['pipe','pipe','ignore'],windowsHide:true,
  })
  const exited=new Promise(resolve=>child.once('close',resolve))
  const lines=createInterface({input:child.stdout})
  const pending=new Map()
  let id=0, closed=false
  function stop(error) {
    closed=true
    for(const reject of pending.values()) reject(error)
    pending.clear()
  }
  child.once('error',stop)
  child.stdin.on('error',stop)
  child.once('exit',()=>stop(Error('Codex app server exited')))
  const send=value=>child.stdin.write(JSON.stringify(value)+'\n')
  lines.on('line',line=>{
    let value
    try {value=JSON.parse(line)} catch {return}
    pending.get(value?.id)?.(value.error ? Error('Codex could not process the hook request') : null,value.result)
  })
  function call(method,params) {
    if(closed) throw Error('Codex app server is not running')
    const requestId=++id
    return new Promise((resolve,reject)=>{
      const finish=(error,result)=>{
        clearTimeout(timer)
        pending.delete(requestId)
        if(error) reject(error)
        else resolve(result)
      }
      const timer=setTimeout(()=>finish(Error('Codex hook request timed out')),4000)
      pending.set(requestId,finish)
      try {send({id:requestId,method,params})} catch(error) {finish(error)}
    })
  }
  try {
    await call('initialize',{clientInfo:{name:'project-budget',version:'1.0.0'}})
    send({method:'initialized'})
    return await use(call)
  } finally {
    lines.close()
    child.kill()
    const force=setTimeout(()=>child.kill('SIGKILL'),1000)
    try {await exited} finally {clearTimeout(force)}
  }
}

const events=new Map([['userPromptSubmit','UserPromptSubmit'],['preToolUse','PreToolUse']])
const normalized=file=>process.platform==='win32' ? path.resolve(file).toLowerCase() : path.resolve(file)
const pendingTrust=hook=>hook.trustStatus==='modified' || hook.trustStatus==='untrusted'
async function matchingHooks(call,cwd,file,command) {
  const {data}=await call('hooks/list',{cwds:[cwd]})
  const listed=data?.find(row=>typeof row.cwd==='string' && normalized(row.cwd)===normalized(cwd))
  if(!Array.isArray(listed?.hooks) || listed.errors?.length) throw Error('Could not verify this Codex profile')
  const hooks=listed.hooks.filter(hook=>hook.source==='user' && hook.enabled===true && hook.isManaged===false &&
    hook.handlerType==='command' && hook.command===command && events.has(hook.eventName) && hook.async===false &&
    typeof hook.sourcePath==='string' && normalized(hook.sourcePath)===normalized(file) &&
    typeof hook.key==='string' && /^sha256:[0-9a-f]{64}$/.test(hook.currentHash))
  if(hooks.length>events.size || new Set(hooks.map(hook=>hook.eventName)).size!==hooks.length)
    throw Error('More than one matching hook per event')
  return hooks
}

export function codexHookApproval({home=os.homedir(),withRpc=withCodex,...options}={}) {
  async function definition() {
    const {target,guard,command}=await agentHookDefinition('codex',home)
    if(!(await lstat(target)).isFile() || await readFile(target,'utf8')!==guard)
      throw Error('Register the current Project Budget hooks before reviewing')
    return {target,command}
  }
  async function review() {
    const {target,command}=await definition()
    const candidates=await agentHookFiles('codex',{home,...options,includeManaged:true})
    const checked=await Promise.allSettled(candidates.map(async file=>{
      const stat=await lstat(file).catch(error=>{if(error.code!=='ENOENT') throw error})
      if(!stat) throw Error('Codex profile is missing its hook settings')
      if(!stat.isFile()) throw Error('Codex hook settings are not a regular file')
      const hooks=await withRpc(path.dirname(file),home,call=>matchingHooks(call,home,file,command))
      if(hooks.length!==events.size || hooks.some(hook=>!pendingTrust(hook) && hook.trustStatus!=='trusted'))
        throw Error('Codex could not confirm both registered hooks')
      const pending=hooks.filter(pendingTrust)
      if(!pending.length) return
      return {file,hooks:pending.map(hook=>({key:hook.key,hash:hook.currentHash,event:events.get(hook.eventName),matcher:hook.matcher}))}
    }))
    return {target,command,profiles:checked.flatMap(result=>result.status==='fulfilled' && result.value ? [result.value] : []),
      failed:checked.filter(result=>result.status==='rejected').length}
  }
  async function approve(reviewed) {
    const {target,command}=await definition()
    if(reviewed.target!==target || reviewed.command!==command) throw Error('Review the current hooks again')
    const results=await Promise.allSettled(reviewed.profiles.map(({file,hooks})=>
      withRpc(path.dirname(file),home,async call=>{
        const current=await matchingHooks(call,home,file,command)
        const matched=hooks.map(({key,hash})=>current.find(hook=>hook.key===key && hook.currentHash===hash))
        if(matched.some(hook=>!hook || !(pendingTrust(hook) || hook.trustStatus==='trusted')))
          throw Error('A reviewed hook changed')
        const updates=matched.filter(pendingTrust)
        if(updates.length) {
          // Match Codex's own review UI: only upsert the hashes explicitly shown for review.
          await call('config/batchWrite',{edits:[{keyPath:'hooks.state',mergeStrategy:'upsert',
            value:Object.fromEntries(updates.map(hook=>[hook.key,{trusted_hash:hook.currentHash}]))}],
            reloadUserConfig:true})
          const after=await matchingHooks(call,home,file,command)
          if(hooks.some(({key,hash})=>!after.some(hook=>hook.key===key && hook.currentHash===hash && hook.trustStatus==='trusted')))
            throw Error('Codex did not confirm hook approval')
        }
      })))
    const approved=results.filter(result=>result.status==='fulfilled').length
    return {approved,failed:results.length-approved}
  }
  return {review,approve}
}
