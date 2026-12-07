import {spawn} from 'node:child_process'
import {constants} from 'node:fs'
import {access,realpath,stat} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {profilePath} from './orca-account-usage.mjs'
import {isInsideProfile} from './setup.mjs'

const pathFor=platform=>platform==='win32' ? path.win32 : path.posix
const specified=value=>value!==undefined && value!==null && (typeof value!=='string' || value.trim()!=='')
function fullyAbsolute(value,platform){
  const parser=pathFor(platform)
  return parser.isAbsolute(value) && (platform!=='win32' || parser.parse(value).root.length>=3)
}

export async function validateCodexPath(configured,{platform=process.platform,profile=profilePath(),fromPath=false}={}){
  try {
    const file=typeof configured==='string' ? configured.trim() : ''
    if(!file || !fullyAbsolute(file,platform) || await isInsideProfile(file,profile)) throw Error()
    const parser=pathFor(platform)
    const name=parser.basename(file)
    const validName=fromPath
      ? (platform==='win32' ? /^codex\.exe$/i.test(name) : name==='codex')
      : (platform==='win32' ? /^codex[\w.-]*\.exe$/i.test(name) : /^codex[\w.-]*$/.test(name))
    if(!validName) throw Error()
    const resolved=await realpath(file)
    if(!fullyAbsolute(resolved,platform) || await isInsideProfile(resolved,profile) || !(await stat(resolved)).isFile() ||
      (platform==='win32' && !/\.exe$/i.test(resolved))) throw Error()
    if(platform!=='win32') await access(resolved,constants.X_OK)
    // 패키지 관리자가 갱신하는 링크 경로를 유지한다.
    return parser.resolve(file)
  } catch {
    throw Error('codexPathInvalid')
  }
}

export async function codexExecutable({configured,env=process.env,platform=process.platform,profile=profilePath()}={}){
  const override=specified(configured) ? configured : env.PROJECT_BUDGET_CODEX_PATH
  if(specified(override)) return validateCodexPath(override,{platform,profile})
  const pathValue=platform==='win32' ? env.PATH ?? Object.entries(env).find(([key])=>key.toUpperCase()==='PATH')?.[1] : env.PATH
  const parser=pathFor(platform)
  for(const entry of (pathValue ?? '').split(parser.delimiter)){
    const dir=entry.trim().replace(/^"([^"]*)"$/,'$1')
    if(!dir || !fullyAbsolute(dir,platform)) continue
    try {
      if(await isInsideProfile(dir,profile)) continue
      // Windows에서는 PATHEXT의 셸 스크립트를 무시하고 네이티브 바이너리만 실행한다.
      return await validateCodexPath(parser.join(dir,platform==='win32'?'codex.exe':'codex'),{platform,profile,fromPath:true})
    } catch {
      // 찾을 수 없거나 검증할 수 없는 후보는 다음 PATH 항목으로 넘긴다.
    }
  }
  throw Error('codexMissing')
}

export async function readWeeklyLimit(options={}){
  const resolvedOptions=typeof options==='function' ? {configured:options()} : options
  const {env,profile}=resolvedOptions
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
  const bin=await codexExecutable(resolvedOptions)
  return new Promise((resolve,reject)=>{
    const child=spawn(bin,['app-server','--listen','stdio://'],{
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
      const week=[bucket?.primary,bucket?.secondary].find(w=>w?.windowDurationMins===10080 && Number.isFinite(w.usedPercent) && w.usedPercent>=0 && w.usedPercent<=100 && Number.isFinite(w.resetsAt))
      if(!week || week.resetsAt*1000<=Date.now()) return finish(Error('No active weekly limit'))
      finish(null,{reset:week.resetsAt*1000,percent:week.usedPercent,at:Date.now()})
    })
    send({id:1,method:'initialize',params:{clientInfo:{name:'weekly_project_budget',version:'0.8.8'},capabilities:{}}})
  })
}
