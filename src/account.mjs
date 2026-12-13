import {spawn} from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {isInsideProfile,profilePath,resolveCodexSpawn} from './guard.mjs'
export {codexExecutable,resolveCodexSpawn} from './guard.mjs'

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
