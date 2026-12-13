import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {lstat,mkdir,open,readFile,readdir,realpath,rename,unlink} from 'node:fs/promises'
import {canonical,foldPath,isInsideProfile,profilePath} from './guard.mjs'
import {oldestAgentStart} from './agent-processes.mjs'
export {isInsideProfile}

const hookEvents = {
  codex:['UserPromptSubmit','PreToolUse','Stop'],
  claude:['UserPromptSubmit','PreToolUse'],
  antigravity:['PreInvocation','PostInvocation','PreToolUse'],
}
const standardHomes = {codex:'.codex',claude:'.claude',antigravity:'.gemini'}
const homeVariables = {codex:'CODEX_HOME',claude:'CLAUDE_CONFIG_DIR',antigravity:'GEMINI_HOME'}
const modernGuard = /^project-budget-[0-9a-f]{16}\.mjs$/
const legacyGuard = /^weekly-budget-[0-9a-f]{16}\.cmd$/i
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const hookAgents = ['codex','claude','antigravity']

function settingsPath(agent, home) {
  if (agent === 'codex') return path.join(home,'hooks.json')
  if (agent === 'claude') return path.join(home,'settings.json')
  return path.join(home,'config','hooks.json')
}

function defaultHome(agent, home, env) {
  return env[homeVariables[agent]] || path.join(home,standardHomes[agent])
}

async function outsideProfile(file, profile) {
  if (await isInsideProfile(file,profile)) throw Error('orcaManagedHome')
}

const registryPath = home => path.join(home,'.orca-project-budget','registered-homes.json')
const removalPath = home => path.join(home,'.orca-project-budget','pending-removal.json')
const guardReferences = settings => (JSON.stringify(settings).match(/(?:project-budget-[0-9a-f]{16}\.mjs|weekly-budget-[0-9a-f]{16}\.cmd)/gi) ?? [])
  .map(name=>name.toLowerCase())

async function readHomes(home,profile) {
  const file=registryPath(home)
  await outsideProfile(file,profile)
  const raw=await readRegularFile(file)
  const homes=raw===null ? [] : JSON.parse(raw)
  if (!Array.isArray(homes) || !homes.every(item=>isRecord(item) && hookAgents.includes(item.agent) &&
      typeof item.home === 'string' && path.isAbsolute(item.home))) throw Error('등록 홈 목록이 유효하지 않습니다.')
  return {file,raw,homes}
}

async function updateHome(agent,home,profile,targetHome,register) {
  const normalized=foldPath(await canonical(targetHome))
  const {file,raw,homes}=await readHomes(home,profile)
  const keep=await Promise.all(homes.map(async item=>item.agent!==agent || foldPath(await canonical(item.home))!==normalized))
  if (register === keep.includes(false)) return
  const next=homes.filter((_,index)=>keep[index])
  if (register) next.push({agent,home:path.resolve(targetHome)})
  await saveChanges(file,raw,next.length ? JSON.stringify(next,null,2)+'\n' : null,profile)
}

export async function agentHookFiles(agent,{
  home=os.homedir(), profile=profilePath(), env=process.env, targetHome, includeStandard=false,
} = {}) {
  if (!Object.hasOwn(hookEvents,agent)) throw Error('Unsupported agent')
  const homes = targetHome !== undefined ? [targetHome] :
    includeStandard ? [defaultHome(agent,home,env),path.join(home,standardHomes[agent]),
      ...(await readHomes(home,profile)).homes.filter(item=>item.agent===agent).map(item=>item.home)] :
      [defaultHome(agent,home,env)]
  const files = new Map()
  for (const candidate of homes) {
    const file = path.resolve(settingsPath(agent,candidate))
    if (await isInsideProfile(candidate,profile) || await isInsideProfile(path.dirname(file),profile)) {
      if (targetHome !== undefined || !includeStandard) throw Error('orcaManagedHome')
      continue
    }
    const key = foldPath(path.resolve(await canonical(path.dirname(file)),path.basename(file)))
    if (!files.has(key)) files.set(key,file)
  }
  return [...files.values()]
}

export async function readRegularFile(file) {
  try {
    if (!(await lstat(file)).isFile()) throw Error('설정 경로가 일반 파일이 아닙니다.')
    return await readFile(file,'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function fileSnapshot(file,profile,followLink) {
  await outsideProfile(file,profile)
  const entry=await lstat(file).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!entry) return {target:await canonical(file),stat:null,raw:null}
  const target=await realpath(file)
  await outsideProfile(target,profile)
  const stat=entry.isSymbolicLink() && followLink ? await lstat(target) : entry
  if (!stat.isFile()) throw Error('설정 경로가 일반 파일이 아닙니다.')
  return {target,stat,raw:await readFile(target,'utf8')}
}

export const readHookSettings = (file,profile=profilePath()) => fileSnapshot(file,profile,true)

function sameSnapshot(left,right) {
  return foldPath(left.target)===foldPath(right.target) && left.raw===right.raw &&
    left.stat?.dev===right.stat?.dev && left.stat?.ino===right.stat?.ino && left.stat?.mode===right.stat?.mode
}

async function writeExclusive(file,data,mode,preserveMode) {
  const handle=await open(file,'wx',mode)
  try {
    try {
      await handle.writeFile(data,'utf8')
      if (preserveMode && process.platform!=='win32') await handle.chmod(mode)
    } finally {
      await handle.close()
    }
  } catch (error) {
    await unlink(file).catch(()=>{})
    throw error
  }
}

export async function saveChanges(file, original, data, profile=profilePath(), {backup=false,snapshot}={}) {
  const before=await fileSnapshot(file,profile,backup)
  const unchanged=async()=>{
    const current=await fileSnapshot(file,profile,backup)
    if (!sameSnapshot(before,current)) throw Error('설정이 변경되었습니다. 다시 시도하세요.')
  }
  if (before.raw!==original || (snapshot && !sameSnapshot(before,snapshot))) throw Error('설정이 변경되었습니다. 다시 시도하세요.')
  const {target,stat}=before
  if (data === null) {
    if (original !== null) {
      await unchanged()
      await unlink(target)
    }
    return
  }
  await mkdir(path.dirname(target),{recursive:true,mode:0o700})
  await unchanged()
  const mode=stat ? stat.mode & 0o777 : 0o600
  const temp = target+'.'+randomUUID()+'.tmp'
  let tempCreated=false
  try {
    await writeExclusive(temp,data,mode,!!stat)
    tempCreated=true
    await unchanged()
    if (backup && original!==null) {
      const first=target+'.orca-project-budget.bak'
      try {
        await writeExclusive(first,original,mode,true)
      } catch (error) {
        if (error.code!=='EEXIST') throw error
      }
    }
    await unchanged()
    await rename(temp,target)
  } finally {
    if (tempCreated) await unlink(temp).catch(()=>{})
  }
}

function parseSettings(raw) {
  const config = JSON.parse((raw ?? '{}').replace(/^\uFEFF/,''))
  if (!isRecord(config)) throw Error('설정은 JSON 객체여야 합니다.')
  return config
}

function encodeSettings(config, original) {
  return (original?.startsWith('\uFEFF') ? '\uFEFF' : '')+JSON.stringify(config,null,2)+'\n'
}

function guardCommand(relative, agent) {
  // 고정된 에이전트 ID와 해시만 사용하고 사용자 경로를 셸 명령에 넣지 않는다.
  return 'node -e "const p=require(\'node:path\').join(require(\'node:os\').homedir(),\'.orca-project-budget\',\''+relative+'\');process.argv=[process.execPath,p,\''+agent+'\'];import(require(\'node:url\').pathToFileURL(p).href)"'
}

function ownedGuard(hook, directory, agent=null) {
  const command = hook?.command
  if (typeof command !== 'string') return null
  const modern = command.match(/project-budget-[0-9a-f]{16}\.mjs/)?.[0]
  if (modern && (agent === null ? hookAgents : [agent]).some(id=>command === guardCommand(modern,id))) return modern
  if (agent !== null && agent !== 'codex') return null
  const legacy = command.replace(/^"([^"]*)"$/,'$1').replaceAll('/','\\')
  if (!path.win32.isAbsolute(legacy) ||
      path.win32.dirname(legacy).toLowerCase() !== directory.replaceAll('/','\\').toLowerCase()) return null
  const name = path.win32.basename(legacy)
  return legacyGuard.test(name) ? name : null
}

function ownsHook(hook, directory, agent=null) {
  return ownedGuard(hook,directory,agent) !== null
}

function hookContainer(config, agent) {
  return config[agent === 'antigravity' ? 'orca-project-budget' : 'hooks']
}

function isDirect(agent, event) {
  return agent === 'antigravity' && event !== 'PreToolUse'
}

// Older registrations can contain direct handlers or nested groups on any event.
function stripOwned(groups, remove) {
  let changed = false
  const kept = groups.flatMap(group=>{
    if (!Array.isArray(group?.hooks)) {
      if (!remove(group)) return [group]
      changed = true
      return []
    }
    const hooks = group.hooks.filter(hook=>!remove(hook))
    if (hooks.length === group.hooks.length) return [group]
    changed = true
    return hooks.length ? [{...group,hooks}] : []
  })
  return changed ? kept : groups
}

// Both the panel check and installation reconcile a freshly parsed copy.
// Keep a working handler in its original slot so Codex can reuse its approval key.
function reconcileHooks(config, agent, command, directory) {
  const containerKey = agent === 'antigravity' ? 'orca-project-budget' : 'hooks'
  const eventConfig = config[containerKey] ??= {}
  if (!isRecord(eventConfig)) throw Error('후크 설정이 객체가 아닙니다.')
  let changed = false
  const required = hookEvents[agent]
  for (const event of new Set([...required,...Object.keys(eventConfig)])) {
    const wanted = required.includes(event)
    const groups = eventConfig[event] ?? []
    if (!Array.isArray(groups)) {
      if (wanted) throw Error('후크 이벤트 설정이 배열이 아닙니다.')
      continue
    }
    const direct = isDirect(agent,event)
    const eligible = wanted ? groups.flatMap(group=>{
      if (group?.enabled === false || group?.async || (group?.matcher && group.matcher !== '*')) return []
      if (direct) return Array.isArray(group?.hooks) ? [] : [group]
      return Array.isArray(group?.hooks) ? group.hooks : []
    }).filter(hook=>hook?.type === 'command' && !hook.async && hook.enabled !== false &&
      ownsHook(hook,directory,agent)) : []
    const keeper = eligible.find(hook=>hook.command === command) ?? eligible[0]
    const kept = stripOwned(groups,hook=>hook !== keeper && ownsHook(hook,directory))
    if (kept !== groups) {
      if (kept.length) eventConfig[event] = kept
      else delete eventConfig[event]
      changed = true
    }
    if (!wanted || keeper?.command === command) continue
    if (keeper) {
      keeper.command = command
    } else {
      const handler = {type:'command',command}
      kept.push(direct ? handler : {...(agent === 'antigravity' ? {matcher:'*'} : {}),hooks:[handler]})
      eventConfig[event] = kept
    }
    changed = true
  }
  return changed
}

async function register(file, agent, command, directory, profile) {
  const snapshot = await readHookSettings(file,profile)
  const original = snapshot.raw
  const config = parseSettings(original)
  const changed = reconcileHooks(config,agent,command,directory)
  if (changed) await saveChanges(file,original,encodeSettings(config,original),profile,{backup:true,snapshot})
  return changed
}

export async function agentHookDefinition(agent, home=os.homedir()) {
  if (!Object.hasOwn(hookEvents,agent)) throw Error('Unsupported agent')
  const directory = path.join(home,'.orca-project-budget')
  const guard = await readFile(new URL('./guard.mjs',import.meta.url),'utf8')
  const hash = createHash('sha256').update(guard).digest('hex').slice(0,16)
  const relative = 'project-budget-'+hash+'.mjs'
  const target = path.join(directory,relative)
  return {directory,guard,relative,target,command:guardCommand(relative,agent)}
}

export async function installAgentHooks(agent, options={}) {
  const files = await agentHookFiles(agent,{...options,includeStandard:false})
  const {home=os.homedir(),profile=profilePath(),env=process.env,targetHome}=options
  const {directory,guard,target,command} = await agentHookDefinition(agent,home)
  const results = []
  for (const file of files) {
    try {
      parseSettings((await readHookSettings(file,profile)).raw)
      await outsideProfile(target,profile)
      const registeredHome=targetHome ?? defaultHome(agent,home,env)
      const standard=path.join(home,standardHomes[agent])
      // 설치 전에 경로를 기록하여 다른 에이전트가 가드를 정리해도 보호한다.
      if (foldPath(await canonical(registeredHome))!==foldPath(await canonical(standard))) {
        await updateHome(agent,home,profile,registeredHome,true)
      }
      const prior = await readRegularFile(target)
      if (prior !== guard) await saveChanges(target,prior,guard,profile)
      results.push({file,changed:await register(file,agent,command,directory,profile)})
    } catch (error) {
      results.push({file,changed:false,error})
    }
  }
  if (results.length && results.every(result=>!result.error)) {
    await pruneAfterUpgrade({...options,extraFiles:files})
  }
  return results
}

export async function removeAgentHooks(agent, options={}) {
  const files = await agentHookFiles(agent,{...options,includeStandard:options.targetHome === undefined})
  const {home=os.homedir(),profile=profilePath()}=options
  const directory = path.join(home,'.orca-project-budget')
  const results = []
  for (const file of files) {
    let removed = false
    try {
      const snapshot = await readHookSettings(file,profile)
      const original = snapshot.raw
      const config = parseSettings(original)
      const containerKey = agent === 'antigravity' ? 'orca-project-budget' : 'hooks'
      const hooks = config[containerKey]
      let changed = false
      if (isRecord(hooks)) {
        for (const [event,groups] of Object.entries(hooks)) {
          if (!Array.isArray(groups)) continue
          const kept = stripOwned(groups,hook=>ownsHook(hook,directory))
          if (groups === kept) continue
          if (kept.length) hooks[event] = kept
          else delete hooks[event]
          changed = true
        }
        if (changed && !Object.keys(hooks).length) delete config[containerKey]
      }
      if (changed) {
        await saveChanges(file,original,encodeSettings(config,original),profile,{backup:true,snapshot})
        removed = true
        // Keep a durable cutoff even when the last registration or its custom
        // home disappears. Record it before dropping the home from the registry.
        const marker=removalPath(home)
        const before=await fileSnapshot(marker,profile,false)
        await saveChanges(marker,before.raw,JSON.stringify({at:Date.now()}),profile,{snapshot:before})
      }
      const settingsDir=path.dirname(file)
      const registeredHome=agent==='antigravity' ? path.dirname(settingsDir) : settingsDir
      // A user-defined command can continue to use the same script after the
      // last managed handler has gone. Keep its settings visible to future sweeps.
      const custom=foldPath(await canonical(registeredHome))!==foldPath(await canonical(path.join(home,standardHomes[agent])))
      await updateHome(agent,home,profile,registeredHome,custom && guardReferences(config).length>0)
      results.push({file,removed})
    } catch (error) {
      results.push({file,removed,error})
    }
  }
  return results
}

function containsOwnedHook(value, directory) {
  if (Array.isArray(value)) return value.some(item=>containsOwnedHook(item,directory))
  return isRecord(value) && (ownsHook(value,directory) ||
    Object.values(value).some(item=>containsOwnedHook(item,directory)))
}

// Registration has already succeeded. A failed or deferred sweep can be retried
// by the worker without changing the registration or Codex approval state.
export async function pruneAfterUpgrade(options={}) {
  try {
    return await cleanupGuards({...options,automatic:true})
  } catch {
    return null
  }
}

export async function cleanupGuards({
  home=os.homedir(),profile=profilePath(),env=process.env,extraFiles=[],
  pruneUnused=false,automatic=false,getOldestStart=oldestAgentStart,
}={}) {
  const directory = path.join(home,'.orca-project-budget')
  await outsideProfile(directory,profile)
  const entries = await readdir(directory,{withFileTypes:true}).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return []
  })
  // Cancelling a CLI turn can terminate its hook before the lock's finally
  // block runs. Only reclaim old, empty turn locks created by the guard.
  for (const entry of entries) {
    if (!entry.isFile() || !/^codex-stop-[a-f0-9]{64}\.lock$/.test(entry.name)) continue
    const lock=path.join(directory,entry.name)
    const info=await lstat(lock).catch(()=>null)
    if (info?.isFile() && info.size===0 && Date.now()-info.mtimeMs>60000) await unlink(lock).catch(()=>{})
  }
  const candidates = entries.filter(entry=>modernGuard.test(entry.name) || legacyGuard.test(entry.name))
  const keepAll = () => ({deleted:[],kept:candidates.map(e=>path.join(directory,e.name))})
  const marker = removalPath(home)
  const pending = entries.some(e=>e.name===path.basename(marker))
  if (!pending && (!candidates.length ||
      (automatic && candidates.filter(e=>e.isFile() && modernGuard.test(e.name)).length<2))) return keepAll()

  const snapshots = new Map()
  const referenced = new Set()
  let lastChange = 0
  let registered = false
  try {
    for (const file of [registryPath(home),marker]) snapshots.set(file,await fileSnapshot(file,profile,false))
    const removal = snapshots.get(marker)
    if (removal.raw!==null) {
      const {at}=JSON.parse(removal.raw)
      if (!Number.isSafeInteger(at) || at<=0) throw Error('Invalid pending removal')
      lastChange=Math.max(at,removal.stat.mtimeMs)
    }
    const defaults = await Promise.all(hookAgents.map(agent=>agentHookFiles(agent,{home,profile,env,includeStandard:true})))
    for (const file of new Set([...defaults.flat(),...extraFiles])) {
      if (await isInsideProfile(file,profile)) continue
      const snapshot = await readHookSettings(file,profile)
      snapshots.set(file,snapshot)
      if (snapshot.raw===null) continue
      const settings = parseSettings(snapshot.raw)
      for (const name of guardReferences(settings)) referenced.add(name)
      // This also covers the gap between saving a removal and recording its cutoff.
      lastChange = Math.max(lastChange,snapshot.stat.mtimeMs)
      if (containsOwnedHook(settings,directory)) registered = true
    }
  } catch (error) {
    if (pruneUnused || automatic) throw error
    return keepAll()
  }

  const removal = snapshots.get(marker)
  if (!pruneUnused) {
    if (registered ? !automatic : !removal.raw) return keepAll()
    if (registered) {
      const {relative,target,guard}=await agentHookDefinition('codex',home)
      if (!referenced.has(relative) || await readRegularFile(target)!==guard) return keepAll()
    }
  }

  // Removal and upgrades share the same ownership checks. A filename alone
  // is insufficient, including for legacy launchers without a verifiable hash.
  const unused = new Map()
  for (const entry of candidates) {
    if (!entry.isFile() || !modernGuard.test(entry.name) || referenced.has(entry.name)) continue
    const file = path.join(directory,entry.name)
    const snapshot = await fileSnapshot(file,profile,false)
    if (snapshot.raw===null) continue
    const hash = createHash('sha256').update(snapshot.raw).digest('hex').slice(0,16)
    if (entry.name==='project-budget-'+hash+'.mjs') unused.set(file,snapshot)
  }
  // Only the explicit --prune-unused command may bypass the process check.
  if (unused.size && !pruneUnused) {
    const oldest=await getOldestStart()
    if (!(oldest > lastChange+2000)) return keepAll()
  }
  if (!unused.size && !removal.raw) return keepAll()
  for (const [file,snapshot] of snapshots) {
    const current = await fileSnapshot(file,profile,file!==marker && file!==registryPath(home))
    if (!sameSnapshot(snapshot,current)) return keepAll()
  }
  const result={deleted:[],kept:keepAll().kept.filter(file=>!unused.has(file))}
  for (const [file,snapshot] of unused) {
    await saveChanges(file,snapshot.raw,null,profile,{snapshot})
    result.deleted.push(file)
  }
  if (removal.raw) await saveChanges(marker,removal.raw,null,profile,{snapshot:removal})
  return result
}

export async function registrationState(agent, options={}) {
  const {target,guard,command,directory} = await agentHookDefinition(agent,options.home)
  let file = null
  let reason
  const installedFiles = []
  let unreadable = false
  let activeConfig = null
  try {
    [file] = await agentHookFiles(agent,{...options,includeStandard:false})
  } catch (error) {
    if (error.message !== 'orcaManagedHome') throw error
    reason = 'orcaManagedHome'
  }
  const files = await agentHookFiles(agent,{...options,...(reason && {targetHome:undefined}),includeStandard:true})
  for (const candidate of files) {
    try {
      const {raw} = await readHookSettings(candidate,options.profile)
      if (raw === null) continue
      const config = parseSettings(raw)
      if (containsOwnedHook(hookContainer(config,agent),directory)) installedFiles.push(candidate)
      if (candidate === file) activeConfig = config
    } catch {
      if (candidate === file) unreadable = true
    }
  }
  const status={installed:installedFiles.length>0,file,files:installedFiles}
  if (reason) return {state:'unknown',...status,reason}
  if (unreadable) return {state:'unknown',...status}
  if (!activeConfig || await isInsideProfile(target,options.profile)) return {state:'missing',...status}
  try {
    if (await readRegularFile(target) !== guard) return {state:'missing',...status}
  } catch {
    return {state:'unknown',...status}
  }
  if (agent === 'claude' && activeConfig.disableAllHooks === true) return {state:'unknown',...status}
  try {
    if (reconcileHooks(activeConfig,agent,command,directory)) return {state:'missing',...status}
  } catch {
    return {state:'unknown',...status}
  }
  return {state:'ready',...status}
}
