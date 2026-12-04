import {spawn} from 'node:child_process'
import {access,readdir} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'

export async function codexExecutable() {
  if(process.platform === 'win32'){
    const roaming=process.env.APPDATA || path.join(os.homedir(),'AppData','Roaming')
    const root=path.join(process.env.ORCA_USER_DATA_PATH || path.join(roaming,'orca'),'agent-runtimes','codex')
    const entries=await readdir(root,{withFileTypes:true}).catch(()=>[])
    const versions=entries.filter(e=>e.isDirectory() && /^\d+\.\d+\.\d+$/.test(e.name)).map(e=>e.name)
    for(const version of versions.sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))){
      const bin=path.join(root,version,'bin','codex.exe')
      if(await access(bin).then(()=>true,()=>false)) return bin
    }
  }
  return process.platform==='win32'?'codex.exe':'codex'
}

export async function readWeeklyLimit(){
  const bin=await codexExecutable()
  return new Promise((resolve,reject)=>{
    const child=spawn(bin,['app-server','--listen','stdio://'],{stdio:['pipe','pipe','ignore'],windowsHide:true,cwd:os.homedir()})
    const lines=createInterface({input:child.stdout})
    const timeout=setTimeout(()=>finish(Error('사용률 조회 시간 초과')),10000)
    let done=false
    function finish(error,value){
      if(done) return
      done=true; clearTimeout(timeout); lines.close(); child.kill()
      if(error) reject(error); else resolve(value)
    }
    const send=msg=>child.stdin.write(JSON.stringify(msg)+'\n')
    child.once('error',e=>finish(e))
    child.stdin.on('error',e=>finish(e))
    child.once('close',()=>finish(Error('Codex 사용률 조회 종료')))
    lines.on('line',line=>{
      let reply
      try {reply=JSON.parse(line)} catch {return}
      if(reply.id!==1 && reply.id!==2) return
      if(reply.error) return finish(Error('Codex 계정 사용률 조회 실패'))
      if(reply.id===1){
        send({method:'initialized'})
        send({id:2,method:'account/rateLimits/read',params:{}})
        return
      }
      const data=reply.result
      const bucket=data?.rateLimitsByLimitId?.codex ?? data?.rateLimits
      const week=[bucket?.primary,bucket?.secondary].find(w=>w?.windowDurationMins===10080 && Number.isFinite(w.usedPercent) && w.usedPercent>=0 && w.usedPercent<=100 && Number.isFinite(w.resetsAt))
      if(!week || week.resetsAt*1000<=Date.now()) return finish(Error('현재 주간 한도 없음'))
      finish(null,{reset:week.resetsAt*1000,percent:week.usedPercent,at:Date.now()})
    })
    send({id:1,method:'initialize',params:{clientInfo:{name:'weekly_project_budget',version:'0.2.4'},capabilities:{}}})
  })
}
