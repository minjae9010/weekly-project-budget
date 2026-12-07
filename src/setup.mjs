import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {lstat,mkdir,open,readFile,readdir,realpath,rename,unlink} from 'node:fs/promises'
import {profilePath} from './orca-account-usage.mjs'

const hookEvents = {
  codex:['UserPromptSubmit','PreToolUse'],
  claude:['UserPromptSubmit','PreToolUse'],
  antigravity:['PreInvocation','PostInvocation','PreToolUse'],
}
const standardHomes = {codex:'.codex',claude:'.claude',antigravity:'.gemini'}
const homeVariables = {codex:'CODEX_HOME',claude:'CLAUDE_CONFIG_DIR',antigravity:'GEMINI_HOME'}
const modernGuard = /^project-budget-[0-9a-f]{16}\.mjs$/
const legacyGuard = /^weekly-budget-[0-9a-f]{16}\.cmd$/i
const foldPath = value => process.platform === 'win32'
  ? value.replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'').toLowerCase()
  : value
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

async function canonical(target) {
  const absolute = path.resolve(target)
  try {
    return await realpath(absolute)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const parent = path.dirname(absolute)
    return parent === absolute ? absolute : path.join(await canonical(parent),path.basename(absolute))
  }
}

function pathContains(root, target) {
  const relative = path.relative(foldPath(root),foldPath(target))
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep))
}

export async function isInsideProfile(targetPath, profile=profilePath()) {
  const target = path.resolve(targetPath)
  const root = path.resolve(profile)
  if (pathContains(root,target)) return true
  // 아직 파일이 없다면 가장 가까운 기존 조상부터 링크나 정션을 해석한다.
  const [resolvedTarget,resolvedRoot] = await Promise.all([canonical(target),canonical(root)])
  return pathContains(resolvedRoot,resolvedTarget) || pathContains(resolvedRoot,target) ||
    pathContains(root,resolvedTarget)
}

async function outsideProfile(file, profile) {
  if (await isInsideProfile(file,profile)) throw Error('orcaManagedHome')
}

const registryPath = home => path.join(home,'.orca-project-budget','registered-homes.json')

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

function handlersFor(groups, direct) {
  return direct ? groups : groups.flatMap(group=>Array.isArray(group?.hooks) ? group.hooks : [])
}

function stripOwned(groups, direct, remove) {
  if (direct) {
    const next = groups.filter(hook=>!remove(hook))
    return next.length === groups.length ? groups : next
  }
  let changed = false
  const kept = groups.flatMap(group=>{
    if (!Array.isArray(group?.hooks)) return [group]
    const hooks = group.hooks.filter(hook=>!remove(hook))
    if (hooks.length === group.hooks.length) return [group]
    changed = true
    return hooks.length ? [{...group,hooks}] : []
  })
  return changed ? kept : groups
}

async function register(file, agent, command, directory, profile) {
  const snapshot = await readHookSettings(file,profile)
  const original = snapshot.raw
  const config = parseSettings(original)
  const containerKey = agent === 'antigravity' ? 'orca-project-budget' : 'hooks'
  const eventConfig = config[containerKey] ??= {}
  if (!isRecord(eventConfig)) throw Error('후크 설정이 객체가 아닙니다.')
  let changed = false
  for (const event of hookEvents[agent]) {
    const direct = isDirect(agent,event)
    const groups = eventConfig[event] ??= []
    if (!Array.isArray(groups)) throw Error('후크 이벤트 설정이 배열이 아닙니다.')
    const owned = handlersFor(groups,direct).filter(hook=>ownsHook(hook,directory,agent))
    const keeper = owned.find(hook=>hook.command === command) ?? owned[0]
    if (keeper?.command === command && owned.length === 1) continue
    if (keeper) {
      keeper.command = command
      eventConfig[event] = stripOwned(groups,direct,hook=>hook !== keeper && ownsHook(hook,directory,agent))
    } else {
      const handler = {type:'command',command}
      groups.push(direct ? handler : {...(agent === 'antigravity' ? {matcher:'*'} : {}),hooks:[handler]})
    }
    changed = true
  }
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
  if (results.some(result=>!result.error)) {
    try {
      await cleanupGuards({...options,extraFiles:files})
    } catch (error) {
      for (const result of results) if (!result.error) result.error = error
    }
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
          const kept = stripOwned(groups,isDirect(agent,event),hook=>ownsHook(hook,directory))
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
      }
      const settingsDir=path.dirname(file)
      await updateHome(agent,home,profile,agent==='antigravity' ? path.dirname(settingsDir) : settingsDir,false)
      results.push({file,removed})
    } catch (error) {
      results.push({file,removed,error})
    }
  }
  return results
}

function commandsIn(value, visit) {
  if (Array.isArray(value)) {
    for (const item of value) commandsIn(item,visit)
  } else if (isRecord(value)) {
    if (typeof value.command === 'string') visit(value)
    for (const item of Object.values(value)) if (item && typeof item === 'object') commandsIn(item,visit)
  }
}

export async function cleanupGuards({home=os.homedir(),profile=profilePath(),env=process.env,extraFiles=[]}={}) {
  const directory = path.join(home,'.orca-project-budget')
  await outsideProfile(directory,profile)
  const entries = await readdir(directory,{withFileTypes:true}).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const candidates = entries.filter(entry=>modernGuard.test(entry.name) || legacyGuard.test(entry.name))
  const result = {deleted:[],kept:[]}
  if (!candidates.length) return result
  const referenced = new Set()
  let uncertain = false
  try {
    const defaults = await Promise.all(hookAgents.map(agent=>agentHookFiles(agent,{home,profile,env,includeStandard:true})))
    for (const file of new Set([...defaults.flat(),...extraFiles])) {
      if (await isInsideProfile(file,profile)) continue
      const {raw} = await readHookSettings(file,profile)
      if (raw === null) continue
      commandsIn(parseSettings(raw),hook=>{
        const name = ownedGuard(hook,directory)
        if (name) referenced.add(foldPath(name))
      })
    }
  } catch {
    // 읽지 못한 설정을 빈 설정으로 간주하면 아직 실행 중인 가드를 지울 수 있다.
    uncertain = true
  }
  for (const entry of candidates) {
    const file = path.join(directory,entry.name)
    if (uncertain || !entry.isFile() || referenced.has(foldPath(entry.name))) {
      result.kept.push(file)
      continue
    }
    await outsideProfile(file,profile)
    try {
      if (!(await lstat(file)).isFile()) result.kept.push(file)
      else {
        await unlink(file)
        result.deleted.push(file)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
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
      const hooks = hookContainer(config,agent)
      for (const [event,groups] of Object.entries(hooks ?? {})) {
        if (Array.isArray(groups) && handlersFor(groups,isDirect(agent,event)).some(hook=>ownsHook(hook,directory))) {
          installedFiles.push(candidate)
          break
        }
      }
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
  const hooks = hookContainer(activeConfig,agent)
  for (const event of hookEvents[agent]) {
    const groups = hooks?.[event] ?? []
    const direct = isDirect(agent,event)
    if (!Array.isArray(groups)) return {state:'unknown',...status}
    if (!handlersFor(groups,direct).some(hook=>hook?.command === command)) return {state:'missing',...status}
    const eligible = direct ? groups : handlersFor(groups.filter(group=>!group?.matcher || group.matcher === '*'),false)
    if (!eligible.some(hook=>hook?.type === 'command' && hook.command === command && !hook.async && hook.enabled !== false)) {
      return {state:'unknown',...status}
    }
  }
  return {state:'ready',...status}
}
