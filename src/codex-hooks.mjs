import os from 'node:os'
import path from 'node:path'
import {lstat,realpath} from 'node:fs/promises'
import {foldPath,withCodex} from './guard.mjs'
import {agentHookDefinition,agentHookFiles,isInsideProfile,readHookSettings,readRegularFile,saveChanges} from './setup.mjs'

const events=new Map([['userPromptSubmit','UserPromptSubmit'],['preToolUse','PreToolUse'],['stop','Stop']])
const normalized=file=>foldPath(path.resolve(file))
const pendingTrust=hook=>hook.trustStatus==='modified' || hook.trustStatus==='untrusted'
const validHash=hash=>typeof hash==='string' && /^sha256:[0-9a-f]{64}$/.test(hash)
const validKey=key=>typeof key==='string' && key.length>0 && !/[\u0000-\u001f\u007f]/.test(key)
const record=value=>value!==null && typeof value==='object' && !Array.isArray(value)
const own=(value,key)=>record(value) && Object.hasOwn(value,key) ? value[key] : undefined
const pathErrors=new Set(['codexMissing','orcaManagedHome'])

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
    (!Object.hasOwn(item,'pendingHash') || validHash(item.pendingHash)) &&
    validKey(item.key) && validHash(item.hash) && (!Object.hasOwn(item,'previous') || record(item.previous))
}

// A timed-out batch may have been applied. Both sides of an unresolved
// replacement belong to this approval until Codex confirms which one won.
const matchesApproval=(item,hash)=>!!item && validHash(hash) && (item.hash===hash || item.pendingHash===hash)

export function codexHookApproval({home=os.homedir(),withRpc=withCodex,...options}={}) {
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
    return withRpc(codexHome,home,use,{env:options.env,profile:options.profile})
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
        throw Error('Codex could not confirm all registered hooks')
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
            const replacing=matchesApproval(existing,currentState?.trusted_hash)
            const previous=replacing ? existing.previous : currentState
            const item={codexHome,key,...(replacing ? {hash:currentState.trusted_hash,pendingHash:hash} : {hash}),
              ...(previous!==undefined && {previous})}
            if(index===-1) records.push(item)
            else records[index]=item
          }
          await saveLedger(original,records)
          const staged=JSON.stringify(records,null,2)+'\n'
          const requested=new Map(updates.map(hook=>[hook.key,hook.currentHash]))
          const settle=async actual=>{
            const next=records.map(item=>{
              if(normalized(item.codexHome)!==normalized(codexHome) || !requested.has(item.key) || !item.pendingHash) return item
              const hash=actual(item.key)
              if(!matchesApproval(item,hash)) return item
              const {pendingHash,...confirmed}=item
              return {...confirmed,hash}
            })
            if(next.some((item,i)=>item!==records[i])) await saveLedger(staged,next)
          }
          try {
            await call('config/batchWrite',{edits:[{keyPath:'hooks.state',mergeStrategy:'upsert',
              value:Object.fromEntries(updates.map(hook=>[hook.key,{trusted_hash:hook.currentHash}]))}],
              expectedVersion:version,reloadUserConfig:true})
            const after=await matchingHooks(call,home,file,command)
            if(hooks.some(({key,hash})=>!after.some(hook=>hook.key===key && hook.currentHash===hash && hook.trustStatus==='trusted')))
              throw Error('Codex did not confirm hook approval')
          } catch(error) {
            // If even the read-back fails, leave the two hashes on disk for revoke/retry.
            const actual=await userLayer(call,configFile)
            await settle(key=>own(actual.state,key)?.trusted_hash)
            throw error
          }
          await settle(key=>requested.get(key))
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
            if(!matchesApproval(item,current?.trusted_hash)) continue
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
              if(matchesApproval(item,own(own(after.state,item.key),'trusted_hash')))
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
