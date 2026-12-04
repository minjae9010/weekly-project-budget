import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {lstat,mkdir,readFile,readdir,rename,unlink,writeFile} from 'node:fs/promises'
import {profilePath} from './orca-account-usage.mjs'

const hookEvents = {
  codex:['UserPromptSubmit','PreToolUse'],
  claude:['UserPromptSubmit','PreToolUse'],
  antigravity:['PreInvocation','PostInvocation','PreToolUse'],
}
export const hookAgents = Object.keys(hookEvents)

function settingsPath(agent, home) {
  if (agent === 'codex') return path.join(home,'hooks.json')
  if (agent === 'claude') return path.join(home,'settings.json')
  return path.join(home,'config','hooks.json')
}

function defaultHome(agent, home, env) {
  if (agent === 'codex') return env.CODEX_HOME || path.join(home,'.codex')
  if (agent === 'claude') return env.CLAUDE_CONFIG_DIR || path.join(home,'.claude')
  return env.GEMINI_HOME || path.join(home,'.gemini')
}

async function existingDirectory(location) {
  return (await lstat(location).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  }))?.isDirectory() || false
}

async function managedHomes(agent, profile) {
  if (agent === 'antigravity') {
    const managed = path.join(profile,'antigravity-chat')
    return await existingDirectory(managed) ? [managed] : []
  }
  const root = path.join(profile,agent === 'claude' ? 'claude-profiles' : 'codex-accounts')
  const entries = await readdir(root,{withFileTypes:true}).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const candidates = entries.filter(entry => entry.isDirectory() && /^[a-z0-9_-]+$/i.test(entry.name))
  const homes = candidates.map(entry => path.join(root,entry.name,'home'))
  if (agent === 'codex') homes.push(path.join(profile,'codex-runtime-home','home'))
  const present = await Promise.all(homes.map(existingDirectory))
  return homes.filter((_,index) => present[index])
}

async function current(file) {
  try {return await readFile(file,'utf8')} catch(error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function saveChanges(file, original, data) {
  await mkdir(path.dirname(file),{recursive:true})
  const temp = file+'.'+randomUUID()+'.tmp'
  await writeFile(temp,data,{flag:'wx',mode:0o600})
  try {
    if (original !== await current(file)) throw Error('Settings changed during setup. Retry.')
    await rename(temp,file)
  } finally {
    await unlink(temp).catch(()=>{})
  }
}

async function register(file, agent, command, relative, directory) {
  const [prefix,suffix] = command.split(relative)
  function ownsHook(hook) {
    if (typeof hook?.command !== 'string') return false
    if (hook.command.startsWith(prefix) && hook.command.endsWith(suffix)) {
      return /^project-budget-[0-9a-f]{16}\.mjs$/.test(hook.command.slice(prefix.length,-suffix.length))
    }
    const legacy = hook.command.replace(/^"(.*)"$/,'$1')
    return agent === 'codex' && process.platform === 'win32' &&
      path.dirname(legacy).replaceAll('/','\\').toLowerCase() === directory.toLowerCase() &&
      /^weekly-budget-[0-9a-f]{16}\.cmd$/i.test(path.basename(legacy))
  }
  const original = await current(file)
  const config = JSON.parse((original ?? '{}').replace(/^\uFEFF/,''))
  const antigravity = agent === 'antigravity'
  const eventConfig = antigravity ? (config['orca-project-budget'] ??= {}) : (config.hooks ??= {})
  let changed = false
  for (const event of hookEvents[agent]) {
    const direct = antigravity && event !== 'PreToolUse'
    const groups = eventConfig[event] ??= []
    const owned = (direct ? groups : groups.flatMap(group => group.hooks || [])).filter(ownsHook)
    const keeper = owned.find(hook => hook.command === command) ?? owned[0]
    if (keeper?.command === command && owned.length === 1) continue
    if (keeper) {
      keeper.command = command
      eventConfig[event] = direct ? groups.filter(hook => hook === keeper || !ownsHook(hook)) : groups.filter(group => {
        if (!group.hooks?.some(hook => hook !== keeper && ownsHook(hook))) return true
        group.hooks = group.hooks.filter(hook => hook === keeper || !ownsHook(hook))
        return group.hooks.length > 0
      })
    } else {
      const handler = {type:'command',command}
      groups.push(direct ? handler : {...(antigravity ? {matcher:'*'} : {}),hooks:[handler]})
    }
    changed = true
  }
  if (changed) await saveChanges(file,original,JSON.stringify(config,null,2)+'\n')
  return changed
}

export async function agentHookFiles(agent,{
  home=os.homedir(), profile=profilePath(), env=process.env, targetHome, includeManaged=false,
} = {}) {
  if (!Object.hasOwn(hookEvents,agent)) throw Error('Unsupported agent')
  const standardHome = agent === 'codex' ? '.codex' : agent === 'claude' ? '.claude' : '.gemini'
  const homes = includeManaged
    ? [defaultHome(agent,home,env),path.join(home,standardHome),...await managedHomes(agent,profile)]
    : [targetHome ?? defaultHome(agent,home,env)]
  const files = new Map()
  for (const item of homes) {
    const file = path.resolve(settingsPath(agent,item))
    files.set(process.platform === 'win32' ? file.toLowerCase() : file,file)
  }
  return [...files.values()]
}

export async function agentHookDefinition(agent, home=os.homedir()) {
  if (!Object.hasOwn(hookEvents,agent)) throw Error('Unsupported agent')
  const directory = path.join(home,'.orca-project-budget')
  const guard = await readFile(new URL('./guard.mjs',import.meta.url),'utf8')
  const hash = createHash('sha256').update(guard).digest('hex').slice(0,16)
  const relative = 'project-budget-'+hash+'.mjs'
  const target = path.join(directory,relative)
  // The command is fixed except for the checked agent ID and content hash. User paths stay out of the shell.
  const command = 'node -e "const p=require(\'node:path\').join(require(\'node:os\').homedir(),\'.orca-project-budget\',\''+relative+'\');process.argv=[process.execPath,p,\''+agent+'\'];import(require(\'node:url\').pathToFileURL(p).href)"'
  return {directory,guard,relative,target,command}
}

export async function installAgentHooks(agent, options={}) {
  const {directory,guard,relative,target,command} = await agentHookDefinition(agent,options.home)
  const prior = await current(target)
  if (prior !== guard) await saveChanges(target,prior,guard)
  const files = await agentHookFiles(agent,options)
  const results = []
  for (const file of files) {
    try {results.push({file,changed:await register(file,agent,command,relative,directory)})}
    catch (error) {results.push({file,error})}
  }
  return results
}

// Inspect every profile the registration button targets, including pre-existing setups.
export async function registrationState(agent, options={}) {
  const {target,guard,command}=await agentHookDefinition(agent,options.home)
  if(await current(target)!==guard) return 'missing'
  const files=await agentHookFiles(agent,{...options,includeManaged:true})
  const states=await Promise.all(files.map(async file=>{
    const raw=await current(file)
    if(raw===null) return 'missing'
    const config=JSON.parse(raw.replace(/^\uFEFF/,''))
    if(agent==='claude' && config.disableAllHooks===true) return 'unknown'
    const hooks=agent==='antigravity' ? config['orca-project-budget'] : config.hooks
    for(const event of hookEvents[agent]) {
      const groups=hooks?.[event] ?? []
      const direct=agent==='antigravity' && event!=='PreToolUse'
      const handlers=direct ? groups : groups.flatMap(group=>group.hooks??[])
      if(!handlers.some(hook=>hook.command===command)) return 'missing'
      const eligible=direct ? groups : groups.filter(group=>!group.matcher || group.matcher==='*').flatMap(group=>group.hooks??[])
      if(!eligible.some(hook=>hook.type==='command' && hook.command===command && !hook.async && hook.enabled!==false)) return 'unknown'
    }
    return 'ready'
  }))
  if(states.includes('missing')) return 'missing'
  return states.includes('unknown') ? 'unknown' : 'ready'
}
