import {spawn} from 'node:child_process'
import {constants} from 'node:fs'
import {access,lstat,readdir,realpath,stat} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {profilePath} from './orca-account-usage.mjs'
import {isInsideProfile} from './setup.mjs'

const pathFor=platform=>platform==='win32' ? path.win32 : path.posix
const executableName=platform=>platform==='win32' ? 'codex.exe' : 'codex'
const runtimeVersion=/^\d+\.\d+\.\d+$/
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

async function orcaCodex(profile,platform,env) {
  // Orca exposes codex-path (helper tools) on PATH, not the sibling bin directory.
  const parser=pathFor(platform)
  const root=await realpath(profile).catch(()=>null)
  if(!root) return null
  const runtimes=parser.join(root,'agent-runtimes','codex')
  const actual=await realpath(runtimes).catch(()=>null)
  if(!actual || parser.relative(runtimes,actual)!=='') return null
  const entries=await readdir(runtimes,{withFileTypes:true}).catch(()=>[])
  const versions=entries.filter(entry=>entry.isDirectory() && runtimeVersion.test(entry.name))
    .map(({name})=>({name,parts:name.split('.').map(Number)}))
    .sort((a,b)=>b.parts[0]-a.parts[0] || b.parts[1]-a.parts[1] || b.parts[2]-a.parts[2])
    .map(({name})=>name)
  const active=[]
  for(const dir of pathDirs(env,platform)) {
    const leaf=parser.basename(dir)
    if(leaf!=='codex-path' && leaf!=='bin') continue
    const install=parser.dirname(dir)
    const parent=parser.dirname(install)
    if(parser.relative(runtimes,parent)==='' || parser.relative(parser.join(profile,'agent-runtimes','codex'),parent)==='')
      active.push(parser.basename(install))
  }
  active.push(env.CODEX_VERSION)
  const installed=new Set(versions)
  for(const name of new Set([...active,...versions])) {
    if(!installed.has(name)) continue
    const install=parser.join(runtimes,name)
    const file=parser.join(install,'bin',executableName(platform))
    try {
      if(!(await lstat(parser.join(install,'.install-complete.json'))).isFile()) continue
      // Allow only the installed binary, never account homes or redirected binaries.
      if(!(await lstat(file)).isFile() || parser.relative(file,await realpath(file))!=='') continue
      if(platform!=='win32') await access(file,constants.X_OK)
      return file
    } catch {
      // The runtime may have been removed or still be installing.
    }
  }
  return null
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
  const managedBin=await orcaCodex(profile,platform,env)
  if(managedBin) return {command:managedBin,args:[],resolved:managedBin}
  try {
    const bin=await codexExecutable({...options,includeStandardDirs:true})
    return {command:bin,args:[],resolved:bin}
  } catch(error) {
    if(error.message!=='codexMissing' || platform!=='win32') throw error
    const dirs=[...pathDirs(env,'win32'),...standardSearchDirs(env,'win32')]
    for(const dir of dirs){
      if(!fullyAbsolute(dir,'win32')) continue
      const script=await npmCodexScript(dir,profile).catch(()=>null)
      if(script) return {command:process.execPath,args:[script],resolved:script}
    }
    throw error
  }
}

export function codexWindowKey(minutes) {
  if (minutes === 10080) return 'weekly'
  if (minutes === 300) return '5h'
  return `${minutes}m`
}

export async function readAccountLimits(options={}){
  const {env,profile}=options
  const childEnv={...process.env,...env}
  const cwd=os.homedir()
  // Windows에서는 Node가 중복된 환경 변수 이름 중 정렬상 첫 값을 전달한다.
  const homeKey=process.platform==='win32'
    ? Object.keys(childEnv).sort().find(key=>key.toUpperCase()==='CODEX_HOME')
    : 'CODEX_HOME'
  const codexHome=path.resolve(cwd,childEnv[homeKey] || '.codex')
  if(await isInsideProfile(codexHome,profile)) throw Error('orcaManagedHome')
  if(process.platform==='win32') for(const key of Object.keys(childEnv)) {
    if(key.toUpperCase()==='CODEX_HOME') delete childEnv[key]
  }
  // 자식의 HOME 값이나 상대 경로 동작이 검증한 홈을 바꾸지 못하게 한다.
  childEnv.CODEX_HOME=codexHome
  const launch=await resolveCodexSpawn(options)
  return new Promise((resolve,reject)=>{
    const child=spawn(launch.command,[...launch.args,'app-server','--listen','stdio://'],{
      stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,cwd,env:childEnv,
    })
    const lines=createInterface({input:child.stdout})
    const timeout=setTimeout(()=>finish(Error('Codex rate limit request timed out')),10000)
    let done=false
    function finish(error,value){
      if(done) return
      done=true; clearTimeout(timeout); lines.close(); child.kill()
      if(error) reject(error); else resolve(value)
    }
    const send=msg=>child.stdin.write(JSON.stringify(msg)+'\n')
    child.once('error',e=>finish(e))
    child.stdin.on('error',e=>finish(e))
    child.once('close',()=>finish(Error('Codex rate limit reader closed')))
    lines.on('line',line=>{
      let reply
      try {reply=JSON.parse(line)} catch {return}
      if(reply.id!==1 && reply.id!==2) return
      if(reply.error) return finish(Error('Codex account usage lookup failed'))
      if(reply.id===1){
        send({method:'initialized'})
        send({id:2,method:'account/rateLimits/read',params:{}})
        return
      }
      const data=reply.result
      const bucket=data?.rateLimitsByLimitId?.codex ?? data?.rateLimits
      const now=Date.now()
      // 5시간 한도와 주간 한도 등 유효한 모든 활성 한도 창을 수집합니다.
      const windows={}
      for(const item of [bucket?.primary,bucket?.secondary]){
        if(!item || !Number.isFinite(item.windowDurationMins) || item.windowDurationMins<=0 ||
          !Number.isFinite(item.usedPercent) || item.usedPercent<0 || item.usedPercent>100 ||
          !Number.isFinite(item.resetsAt)) continue
        const reset=item.resetsAt*1000
        if(reset<=now) continue
        const key=codexWindowKey(item.windowDurationMins)
        if(!windows[key]) windows[key]={key,minutes:item.windowDurationMins,reset,percent:item.usedPercent}
      }
      if(!Object.keys(windows).length) return finish(Error('No active rate limit'))
      const week=windows.weekly
      finish(null,{...(week ? {reset:week.reset,percent:week.percent} : {}),at:now,windows})
    })
    send({id:1,method:'initialize',params:{clientInfo:{name:'weekly_project_budget',version:'0.9.0'},capabilities:{}}})
  })
}

export async function readWeeklyLimit(options={}){
  const reading=await readAccountLimits(options)
  if(!reading.windows?.weekly) throw Error('No active weekly limit')
  return reading
}
