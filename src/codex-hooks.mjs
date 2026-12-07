import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {lstat,realpath} from 'node:fs/promises'
import {codexExecutable} from './account.mjs'
import {agentHookDefinition,agentHookFiles,isInsideProfile,readHookSettings,readRegularFile,saveChanges} from './setup.mjs'

async function withCodex(home,cwd,use,codexOptions) {
  const child=spawn(await codexExecutable(codexOptions),['app-server','--listen','stdio://'],{
    cwd,env:{...process.env,...codexOptions.env,CODEX_HOME:home},
    stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,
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
const normalized=file=>process.platform==='win32'
  ? path.resolve(file).replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'').toLowerCase()
  : path.resolve(file)
const pendingTrust=hook=>hook.trustStatus==='modified' || hook.trustStatus==='untrusted'
const validHash=hash=>typeof hash==='string' && /^sha256:[0-9a-f]{64}$/.test(hash)
const validKey=key=>typeof key==='string' && key.length>0 && !/[\u0000-\u001f\u007f]/.test(key)
const record=value=>value!==null && typeof value==='object' && !Array.isArray(value)
const own=(value,key)=>record(value) && Object.hasOwn(value,key) ? value[key] : undefined
const pathErrors=new Set(['codexMissing','codexPathInvalid','orcaManagedHome'])

async function matchingHooks(call,cwd,file,command) {
  const {data}=await call('hooks/list',{cwds:[cwd]})
  const [actualCwd,actualFile]=await Promise.all([resolvedPath(cwd),resolvedPath(file)])
  const listed=data?.find(row=>typeof row.cwd==='string' &&
    [normalized(cwd),normalized(actualCwd)].includes(normalized(row.cwd)))
  if(!Array.isArray(listed?.hooks) || listed.errors?.length) throw Error('Could not verify this Codex profile')
  const hooks=listed.hooks.filter(hook=>hook.source==='user' && hook.enabled===true && hook.isManaged===false &&
    hook.handlerType==='command' && hook.command===command && events.has(hook.eventName) && hook.async===false &&
    typeof hook.sourcePath==='string' && [normalized(file),normalized(actualFile)].includes(normalized(hook.sourcePath)) &&
    validKey(hook.key) && validHash(hook.currentHash))
  if(hooks.length>events.size || new Set(hooks.map(hook=>hook.eventName)).size!==hooks.length ||
    new Set(hooks.map(hook=>hook.key)).size!==hooks.length)
    throw Error('More than one matching hook per event')
  return hooks
}

async function resolvedPath(file) {
  return realpath(file).catch(error=>{
    if(error.code!=='ENOENT') throw error
    return path.resolve(file)
  })
}

async function userLayer(call,configFile) {
  const {layers}=await call('config/read',{includeLayers:true})
  const actual=normalized(await resolvedPath(configFile))
  const candidates=layers?.filter(layer=>layer.name?.type==='user' && layer.name.profile==null &&
    typeof layer.name.file==='string' && [normalized(configFile),actual].includes(normalized(layer.name.file)))
  if(candidates?.length!==1 || typeof candidates[0].version!=='string' || !candidates[0].version || !record(candidates[0].config))
    throw Error('Codex 사용자 설정 레이어를 확인할 수 없습니다.')
  const {config,version}=candidates[0]
  const state=own(own(config,'hooks'),'state')
  if(state!==undefined && !record(state)) throw Error('Codex 후크 승인 상태가 객체가 아닙니다.')
  return {version,state}
}

function stateKey(key) {
  if(!validKey(key)) throw Error('Codex 후크 키가 유효하지 않습니다.')
  // Codex 설정 경로에서 점이 포함된 키를 한 세그먼트로 유지한다.
  return 'hooks.state."'+key.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"'
}

function ledgerEntry(item) {
  return record(item) && typeof item.codexHome==='string' && path.isAbsolute(item.codexHome) &&
    validKey(item.key) && validHash(item.hash) && (!Object.hasOwn(item,'previous') || record(item.previous))
}

export function codexHookApproval({home=os.homedir(),withRpc=withCodex,getCodexPath,...options}={}) {
  const ledgerFile=path.join(home,'.orca-project-budget','codex-trust.json')
  let queue=Promise.resolve()
  function serial(work) {
    const next=queue.then(work)
    queue=next.catch(()=>{})
    return next
  }
  async function loadLedger() {
    if(await isInsideProfile(ledgerFile,options.profile)) throw Error('orcaManagedHome')
    const original=await readRegularFile(ledgerFile)
    const records=original===null ? [] : JSON.parse(original)
    if(!Array.isArray(records) || !records.every(ledgerEntry) ||
      new Set(records.map(({codexHome,key})=>JSON.stringify([normalized(codexHome),key]))).size!==records.length)
      throw Error('Codex 후크 승인 원장을 읽을 수 없습니다.')
    return {original,records}
  }
  async function saveLedger(original,records) {
    await saveChanges(ledgerFile,original,records.length ? JSON.stringify(records,null,2)+'\n' : null,options.profile)
  }
  async function profileFor(file) {
    const codexHome=await resolvedPath(path.dirname(file))
    const configFile=path.join(codexHome,'config.toml')
    if(await isInsideProfile(codexHome,options.profile) || await isInsideProfile(configFile,options.profile))
      throw Error('orcaManagedHome')
    const stat=await lstat(configFile).catch(error=>{if(error.code!=='ENOENT') throw error})
    if(stat && !stat.isFile()) throw Error('Codex 설정 경로가 일반 파일이 아닙니다.')
    return {codexHome,configFile}
  }
  function rpc(codexHome,use) {
    return withRpc(codexHome,home,use,{configured:getCodexPath?.(),env:options.env,profile:options.profile})
  }
  async function definition() {
    const {target,guard,command}=await agentHookDefinition('codex',home)
    if(await isInsideProfile(target,options.profile)) throw Error('orcaManagedHome')
    if(await readRegularFile(target)!==guard)
      throw Error('Register the current Project Budget hooks before reviewing')
    return {target,command}
  }
  async function review() {
    const [file]=await agentHookFiles('codex',{home,...options,includeStandard:false})
    const {target,command}=await definition()
    try {
      if((await readHookSettings(file,options.profile)).raw===null) throw Error('Codex hook settings are missing')
      const {codexHome}=await profileFor(file)
      const hooks=await rpc(codexHome,call=>matchingHooks(call,home,file,command))
      if(hooks.length!==events.size || hooks.some(hook=>!pendingTrust(hook) && hook.trustStatus!=='trusted'))
        throw Error('Codex could not confirm both registered hooks')
      const pending=hooks.filter(pendingTrust)
      const profiles=pending.length ? [{file,hooks:pending.map(hook=>({
        key:hook.key,hash:hook.currentHash,event:events.get(hook.eventName),matcher:hook.matcher,
      }))}] : []
      return {target,command,profiles,failed:0}
    } catch (error) {
      if(pathErrors.has(error.message)) throw error
      return {target,command,profiles:[],failed:1}
    }
  }
  async function approve(reviewed) {
    const {target,command}=await definition()
    if(reviewed.target!==target || reviewed.command!==command) throw Error('Review the current hooks again')
    const [allowed]=await agentHookFiles('codex',{home,...options,includeStandard:false})
    if(!reviewed.profiles.length) return {approved:0,failed:0}
    try {
      const [{file,hooks}]=reviewed.profiles
      if(reviewed.profiles.length!==1 || normalized(file)!==normalized(allowed) || (await readHookSettings(file,options.profile)).raw===null)
        throw Error('Codex 후크 설정을 다시 검토하세요.')
      const {codexHome,configFile}=await profileFor(file)
      await rpc(codexHome,async call=>{
        const current=await matchingHooks(call,home,file,command)
        const matched=hooks.map(({key,hash})=>current.find(hook=>hook.key===key && hook.currentHash===hash))
        if(matched.some(hook=>!hook || !(pendingTrust(hook) || hook.trustStatus==='trusted')))
          throw Error('A reviewed hook changed')
        const updates=matched.filter(pendingTrust)
        if(updates.length) {
          const {state,version}=await userLayer(call,configFile)
          const {original,records}=await loadLedger()
          for(const {key,currentHash:hash} of updates) {
            const index=records.findIndex(item=>normalized(item.codexHome)===normalized(codexHome) && item.key===key)
            const existing=records[index]
            const currentState=own(state,key)
            if(currentState!==undefined && !record(currentState)) throw Error('Codex 후크 승인 항목이 객체가 아닙니다.')
            if(currentState?.trusted_hash===hash) throw Error('Codex 후크 승인에 다른 설정이 우선합니다.')
            // 반복 승인에서는 플러그인이 처음 개입하기 전의 값을 보존한다.
            const previous=existing && currentState?.trusted_hash===existing.hash ? existing.previous : currentState
            const item={codexHome,key,hash,...(previous!==undefined && {previous})}
            if(index===-1) records.push(item)
            else records[index]=item
          }
          await saveLedger(original,records)
          // 검토 화면에 표시했던 해시만 승인한다.
          await call('config/batchWrite',{edits:[{keyPath:'hooks.state',mergeStrategy:'upsert',
            value:Object.fromEntries(updates.map(hook=>[hook.key,{trusted_hash:hook.currentHash}]))}],
            expectedVersion:version,reloadUserConfig:true})
          const after=await matchingHooks(call,home,file,command)
          if(hooks.some(({key,hash})=>!after.some(hook=>hook.key===key && hook.currentHash===hash && hook.trustStatus==='trusted')))
            throw Error('Codex did not confirm hook approval')
        }
      })
      return {approved:1,failed:0}
    } catch {
      return {approved:0,failed:reviewed.profiles.length}
    }
  }

  async function revoke({targetHome}={}) {
    const files=await agentHookFiles('codex',{home,...options,targetHome,includeStandard:targetHome===undefined})
    let {original,records}=await loadLedger()
    const candidates=new Map()
    for(const file of files) {
      const codexHome=await resolvedPath(path.dirname(file))
      candidates.set(normalized(codexHome),file)
    }
    // 첫 제거에서 후크 파일과 등록 기록이 없어져도 승인 원장만으로 재시도할 수 있다.
    if(targetHome===undefined) for(const {codexHome} of records) {
      const key=normalized(codexHome)
      if(!candidates.has(key)) candidates.set(key,path.join(codexHome,'hooks.json'))
    }
    let revoked=0, failed=0
    for(const [key,file] of candidates) {
      const entries=records.filter(item=>normalized(item.codexHome)===key)
      if(!entries.length) continue
      try {
        const {codexHome,configFile}=await profileFor(file)
        const count=await rpc(codexHome,async call=>{
          const {state,version}=await userLayer(call,configFile)
          const edits=[]
          for(const item of entries) {
            const current=own(state,item.key)
            if(!record(current) || current.trusted_hash!==item.hash) continue
            const keyPath=stateKey(item.key)
            const otherFields=Object.keys(current).filter(field=>field!=='trusted_hash')
            if(item.previous!==undefined) {
              // 승인 이후 사용자가 바꾼 enabled 등은 그대로 둔다.
              const restored={...item.previous,...Object.fromEntries(otherFields.map(field=>[field,current[field]]))}
              edits.push({keyPath,value:restored,mergeStrategy:'replace'})
            } else if(otherFields.length>0) {
              edits.push({keyPath:keyPath+'.trusted_hash',value:null,mergeStrategy:'replace'})
            } else {
              edits.push({keyPath,value:null,mergeStrategy:'replace'})
            }
          }
          if(edits.length) {
            await call('config/batchWrite',{edits,expectedVersion:version,reloadUserConfig:true})
            const after=await userLayer(call,configFile)
            for(const item of entries) {
              if(own(own(after.state,item.key),'trusted_hash')===item.hash)
                throw Error('Codex 후크 승인 제거를 확인할 수 없습니다.')
            }
          }
          return edits.length
        })
        const next=records.filter(item=>normalized(item.codexHome)!==key)
        await saveLedger(original,next)
        records=next
        original=next.length ? JSON.stringify(next,null,2)+'\n' : null
        revoked+=count
      } catch {
        failed++
      }
    }
    const trustLeft=records.filter(item=>candidates.has(normalized(item.codexHome))).length
    return {revoked,failed,trustLeft}
  }
  return {review,approve:reviewed=>serial(()=>approve(reviewed)),revoke:options=>serial(()=>revoke(options))}
}
