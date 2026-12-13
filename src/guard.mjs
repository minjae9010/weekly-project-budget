import {constants} from 'node:fs'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import path from 'node:path'
import os from 'node:os'
import {access, lstat, realpath, appendFile, mkdir, open, readdir, writeFile, readFile, rename, stat, unlink} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'

// The installed guard is a single, content-hashed script. Share runtime and profile
// checks with the worker without loading code from the project or policy file.
export function profilePath() {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca')
}

export const foldPath = value => process.platform === 'win32'
  ? value.replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'').toLowerCase()
  : value

export async function canonical(target) {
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

const pathFor=platform=>platform==='win32' ? path.win32 : path.posix
const executableName=platform=>platform==='win32' ? 'codex.exe' : 'codex'
function fullyAbsolute(value,platform){
  const parser=pathFor(platform)
  return parser.isAbsolute(value) && (platform!=='win32' || parser.parse(value).root.length>=3)
}

function pathDirs(env,platform) {
  const value=platform==='win32' ? env.PATH ?? Object.entries(env).find(([key])=>key.toUpperCase()==='PATH')?.[1] : env.PATH
  return (value ?? '').split(pathFor(platform).delimiter)
    .map(entry=>entry.trim().replace(/^"([^"]*)"$/,'$1'))
    .filter(dir=>fullyAbsolute(dir,platform))
}

async function nativeCodex(dir,platform,profile) {
  if(await isInsideProfile(dir,profile)) return null
  const file=pathFor(platform).join(dir,executableName(platform))
  const resolved=await realpath(file)
  if(!fullyAbsolute(resolved,platform) || await isInsideProfile(resolved,profile) || !(await stat(resolved)).isFile() ||
    (platform==='win32' && !/\.exe$/i.test(resolved))) return null
  if(platform!=='win32') await access(resolved,constants.X_OK)
  // 패키지 관리자가 갱신하는 링크 경로를 유지한다.
  return file
}

function standardSearchDirs(env, platform) {
  const home = os.homedir()
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
    const appData = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming')
    return [
      path.win32.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'),
      path.win32.join(appData, 'npm'),
      path.win32.join(home, '.cargo', 'bin'),
      path.win32.join(home, '.local', 'bin'),
    ]
  }
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.posix.join(home, '.local', 'bin'),
    path.posix.join(home, '.cargo', 'bin'),
  ]
}

async function npmCodexScript(dir, profile) {
  if (await isInsideProfile(dir, profile)) return null
  const script = path.win32.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  if (await isInsideProfile(script, profile)) return null
  const resolved = await realpath(script).catch(() => null)
  if (!resolved || !fullyAbsolute(resolved, 'win32') || await isInsideProfile(resolved, profile)) return null
  const info = await stat(resolved).catch(() => null)
  return info?.isFile() ? resolved : null
}

export async function codexExecutable({env=process.env,platform=process.platform,profile=profilePath(),includeStandardDirs=false}={}){
  const dirs=pathDirs(env,platform)
  if(includeStandardDirs) dirs.push(...standardSearchDirs(env,platform))
  const seen=new Set()
  for(const dir of dirs){
    if(!fullyAbsolute(dir,platform)) continue
    const key=platform==='win32' ? dir.toLowerCase() : dir
    if(seen.has(key)) continue
    seen.add(key)
    const bin=await nativeCodex(dir,platform,profile).catch(()=>null)
    if(bin) return bin
  }
  throw Error('codexMissing')
}

// Windows npm 전역 설치의 codex.cmd 대신 node로 codex.js를 셸 없이 직접 실행할 수 있게 지원합니다.
export async function resolveCodexSpawn(options={}){
  const platform=options.platform ?? process.platform
  const env=options.env ?? process.env
  const profile=options.profile ?? profilePath()
  const includeStandardDirs=options.includeStandardDirs ?? true
  try {
    const bin=await codexExecutable({...options,includeStandardDirs})
    return {command:bin,args:[],resolved:bin}
  } catch(error) {
    if(error.message!=='codexMissing' || platform!=='win32') throw error
    const dirs=pathDirs(env,'win32')
    if(includeStandardDirs) dirs.push(...standardSearchDirs(env,'win32'))
    for(const dir of dirs){
      if(!fullyAbsolute(dir,'win32')) continue
      const script=await npmCodexScript(dir,profile).catch(()=>null)
      if(script) return {command:process.execPath,args:[script],resolved:script}
    }
    throw error
  }
}

export async function withCodex(home,cwd,use,codexOptions={}) {
  const launch=await resolveCodexSpawn(codexOptions)
  const child=spawn(launch.command,[...launch.args,'app-server','--listen','stdio://'],{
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

const folder = path.join(os.homedir(), '.orca-project-budget')
const file = path.join(folder, 'policy.json')
export const antigravityJournal = path.join(folder, 'antigravity-invocations.jsonl')
export async function hasInstalledGuard(home=os.homedir()) {
  try {
    const entries=await readdir(path.join(home,'.orca-project-budget'),{withFileTypes:true})
    return entries.some(entry=>entry.isFile() &&
      /^(?:project-budget-[0-9a-f]{16}\.mjs|weekly-budget-[0-9a-f]{16}\.cmd)$/.test(entry.name))
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

export async function savePolicy(policy) {
  await mkdir(folder, {recursive:true,mode:0o700})
  const temp = file + '.' + process.pid + '.tmp'
  await writeFile(temp, JSON.stringify({...policy, updated:Date.now()}), {mode:0o600})
  await rename(temp, file)
}
export function denialMessage(language, minutes = 10080) {
  if (language === 'ko') {
    const period = minutes === 10080 ? '주간' : minutes % 60 === 0 ? `${minutes / 60}시간` : `${minutes}분`
    return `프로젝트 ${period} 한도에 도달했습니다. Project Budget 패널에서 한도를 변경할 수 있습니다.`
  }
  const period = minutes === 10080 ? 'weekly' : minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`
  return `This project has reached its ${period} limit. You can change the limit in Project Budget.`
}
export function reasonFor(policy, cwd, env, now = Date.now(), agent='codex') {
  if (!policy?.enabled || !cwd || !Number.isFinite(policy.updated) || now-policy.updated > 60000 || !isOrca(env)) return
  const norm = p => foldPath(path.resolve(p))
  const here = norm(cwd)
  const match = policy.spaces.map(s=>({...s, path:norm(s.path)}))
    .sort((a,b)=>b.path.length-a.path.length)
    .find(s=>here===s.path || here.startsWith(s.path.endsWith(path.sep)?s.path:s.path+path.sep))
  const reset = match?.resets?.[agent] ??
    (agent === 'antigravity' ? match?.antigravityReset : agent === 'codex' ? policy.reset : policy.resets?.[agent])
  // A freshly registered hook may run before the worker's first policy refresh.
  const blocked=match?.agents?.[agent] ?? (agent==='codex' && match?.blocked)
  if (reset > now && blocked) {
    return denialMessage(policy.language, match.blockedMinutes?.[agent])
  }
}
function isOrca(env) {
  return env.ORCA_AGENT_SESSION_ID || env.ORCA_TERMINAL_HANDLE || env.ORCA_STRUCTURED_SESSION ||
    env.ORCA_CLI_COMMAND || env.ORCA_PANE_KEY || env.ORCA_WORKTREE_ID
}
export function antigravityPool(model) {
  const name = typeof model === 'string' ? model.toLowerCase() : ''
  if (/\bgemini\b/.test(name)) return 'gemini'
  if (/\b(?:claude|gpt)\b/.test(name)) return 'claude-gpt'
  return null
}
async function recordAntigravityInvocation(event, cwd) {
  if (typeof event.conversationId !== 'string' || !Number.isInteger(event.invocationNum) || !cwd) return
  const id = createHash('sha256').update(JSON.stringify([event.conversationId,event.invocationNum,event.initialNumSteps])).digest('hex')
  const row = {id, cwd, at:Date.now(), pool:antigravityPool(event.modelName)}
  await mkdir(folder,{recursive:true,mode:0o700})
  await withJournalLock(antigravityJournal,()=>appendFile(antigravityJournal,JSON.stringify(row)+'\n',{mode:0o600}),{wait:true})
}

export async function withJournalLock(journal,run,{wait=false}={}) {
  const lock=journal+'.lock'
  const deadline=Date.now()+2000
  let handle
  while (!handle) {
    try {
      handle=await open(lock,'wx',0o600)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!wait) return
      if (Date.now() >= deadline) {
        // 오래된 잠금이 남아도 호출 기록은 계속 쓰되, 잠금 중에는 트리밍하지 않는다.
        const entry=await stat(lock).catch(err=>{if(err.code !== 'ENOENT') throw err})
        if (!entry) continue
        if (Date.now()-entry.mtimeMs > 60000) return run()
        throw error
      }
      await delay(20)
    }
  }
  try {
    return await run()
  } finally {
    await handle.close().finally(()=>unlink(lock).catch(()=>{}))
  }
}
function stoppingGoal({tool_name,tool_input}) {
  return (tool_name === 'update_goal' || tool_name === 'goals__update_goal') &&
    (tool_input?.status === 'blocked' || tool_input?.status === 'paused') &&
    Object.keys(tool_input).length === 1
}
export function denialOutput(agent, event, reason, input={}) {
  if (agent === 'codex' && event === 'PreToolUse' && stoppingGoal(input)) return
  if (agent === 'codex' && event === 'Stop') return {continue:false,stopReason:reason}
  if (agent === 'antigravity' && (event === 'PreInvocation' || event === 'PostInvocation')) return {
    terminationBehavior:'terminate', injectSteps:[{errorMessage:{userMessage:reason}}],
  }
  if (agent === 'antigravity' && event === 'PreToolUse') return {decision:'deny',reason}
  if (event === 'UserPromptSubmit') return {decision:'block',reason}
  if (event === 'PreToolUse') return {
    // Claude can retry a denied call with another tool in the same turn.
    // Codex rejects these extra fields on PreToolUse, so send them only to Claude.
    ...(agent === 'claude' && {continue:false,stopReason:reason}),
    hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason},
  }
}

const readPolicy = async () => JSON.parse(await readFile(file,'utf8'))
const uuid = value => typeof value==='string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)

// Goal continuations skip UserPromptSubmit. Stopping the turn alone leaves the
// goal active, so finish the status change before Codex schedules another turn.
export async function stopCodexGoal(event, policy, {
  env=process.env, profile=profilePath(), withRpc=withCodex, reload=readPolicy,
}={}) {
  const {session_id:threadId,cwd} = event
  const reason = reasonFor(policy,cwd,env)
  if (!reason) return
  const output = denialOutput('codex','Stop',reason)
  try {
    if (!uuid(threadId) || !path.isAbsolute(cwd)) throw Error('Invalid Codex session')
    const home = env.CODEX_HOME || path.join(os.homedir(),'.codex')
    if (!fullyAbsolute(home,process.platform) || await isInsideProfile(home,profile) ||
        await isInsideProfile(path.join(home,'config.toml'),profile)) throw Error('orcaManagedHome')
    const stillBlocked = await withRpc(home,os.homedir(),async call=>{
      const {goal} = await call('thread/goal/get',{threadId})
      if (goal?.status !== 'active') return true
      if (goal.threadId !== threadId) throw Error('Goal mismatch')
      const {thread} = await call('thread/read',{threadId,includeTurns:false})
      if (thread.id !== threadId || !path.isAbsolute(thread.cwd) ||
          foldPath(path.resolve(thread.cwd)) !== foldPath(path.resolve(cwd))) throw Error('Session mismatch')
      if (!reasonFor(await reload(),cwd,env)) return false
      const result = await call('thread/goal/set',{threadId,status:'blocked'})
      if (result.goal?.status !== 'blocked' || result.goal.threadId !== threadId) throw Error('Goal still active')
      return true
    },{env,profile})
    if (!stillBlocked) return
  } catch {
    output.systemMessage = policy.language === 'ko'
      ? 'Project Budget이 Goal 중단을 확인하지 못했습니다. 실행 중인 Goal은 직접 일시 정지해 주세요.'
      : 'Project Budget could not confirm that the goal stopped. Pause any active goal manually.'
  }
  return output
}

// A native denial is visible to the model. Ask it to end the turn, leaving
// Stop to check the Goal even when Codex runs in a regular Orca terminal.
export function guardCodexTool(event,policy,{env=process.env}={}) {
  const reason=reasonFor(policy,event.cwd,env)
  if (!reason) return
  const instruction=policy.language==='ko'
    ? '현재 작업을 종료하세요. 다른 도구로 재시도하지 마세요. 활성 Goal이 있으면 차단 상태로 변경하세요.'
    : 'End this turn now. Do not retry or try another tool. Mark any active Goal as blocked.'
  return denialOutput('codex','PreToolUse',reason+' '+instruction,event)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const agent=process.argv[2] || 'codex'
    if (isOrca(process.env)) {
      let input = ''
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) input += chunk
      const event = JSON.parse(input)
      const cwd = event.cwd || (event.workspacePaths?.length === 1 ? event.workspacePaths[0] : null)
      const name = event.hookEventName ?? event.hook_event_name
      if (agent === 'antigravity' && name === 'PostInvocation') {
        // A journal error must not suppress the post-invocation quota check.
        await recordAntigravityInvocation(event,cwd).catch(()=>{})
      }
      const policy = await readPolicy()
      let output
      if (agent === 'codex' && name === 'Stop') {
        output = await stopCodexGoal(event,policy)
      } else if (agent === 'codex' && name === 'PreToolUse') {
        output = guardCodexTool({...event,cwd},policy)
      } else {
        const reason = reasonFor(policy,cwd,process.env,Date.now(),agent)
        if (reason) output = denialOutput(agent,name,reason,event)
      }
      if(output) process.stdout.write(JSON.stringify(output))
    }
  } catch { /* Orca closed, stale or unavailable: let the session proceed. */ }
}
