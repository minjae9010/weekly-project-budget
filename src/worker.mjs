import path from 'node:path'
import os from 'node:os'
import { estimate, scanner, recordAccount } from './usage.mjs'
import { readWeeklyLimit } from './account.mjs'
import { savePolicy } from './guard.mjs'
import { tokenAgents, tokenScanner } from './token-budgets.mjs'

let timer
export default function activate(orca) {
  return start(orca, scanner(process.env.CODEX_HOME || path.join(os.homedir(),'.codex')), savePolicy, readWeeklyLimit, tokenScanner())
}
export function start(orca, scan, writePolicy = async()=>{}, readAccount = null, scanTokens = null) {
  let budgets={}, shares={}
  const tokens={}
  let account=null, nextRead=0
  let enabled = true
  let limits = {}, managed = {}, spaces = [], sample = {reset:0, account:null, used:{}}, error = '', ready = false
  let queue = Promise.resolve()
  const serial = job => { const running = queue.then(job); queue = running.catch(()=>{}); return running }
  const cap = (id,agent='codex') => (agent==='codex'?limits[id]:shares[agent]?.[id]) ?? 20
  const blocked = (id,agent='codex') => {
    if(!enabled)return false
    if(agent==='codex')return sample.reset>Date.now() && (sample.used[id]||0)>=cap(id)
    const data=tokens[agent]
    return !!(data && data.reset>Date.now() && budgets[agent]>0 && (data.used[id]||0)/budgets[agent]*100>=cap(id,agent))
  }
  const snapshot = () => ({enabled, ready, error, reset:sample.reset, account:sample.account, budgets,projects:[...new Set(spaces.map(s=>s.projectId))].map(id=>{
    const group = spaces.filter(s=>s.projectId===id)
    const agents=Object.fromEntries(tokenAgents.map(a=>[a,{tokens:tokens[a]?.used[id]||0,reset:tokens[a]?.reset||0,limit:cap(id,a),blocked:blocked(id,a),error:tokens[a]?.error||''}]))
    return {id,name:group[0].project || group[0].name,limit:cap(id),used:sample.used[id] || 0,blocked:blocked(id),agents}
  })})
  const publish = () => orca.panels.post('budget.changed',snapshot())
  async function enforce() {
    await writePolicy({enabled, reset:sample.reset, resets:Object.fromEntries(tokenAgents.map(a=>[a,tokens[a]?.reset||0])),spaces:spaces.map(s=>({path:s.path,blocked:blocked(s.projectId),agents:Object.fromEntries(tokenAgents.map(a=>[a,blocked(s.projectId,a)]))}))})
    for(const [terminal,id] of Object.entries(managed)) if(blocked(id)) {
      try {
        await orca.host.call('terminal.close',{terminalId:terminal})
        delete managed[terminal]
        await orca.storage.set('managed',managed)
      } catch(e) {
        // Forget manually closed terminals only after a complete workspace listing confirms their absence.
        const ws = spaces.filter(w=>w.projectId===id)
        const listings = await Promise.all(ws.map(w=>orca.host.call('terminal.list',{workspaceId:w.id})))
        if(ws.length && listings.every(l=>!l.truncated && !l.terminals.some(t=>t.id===terminal))) {
          delete managed[terminal]; await orca.storage.set('managed',managed)
        } else error = '세션 중단 재시도 중 · ' + e.message
      }
    }
  }
  async function refresh() {
    try {
      const {workspaces,truncated} = await orca.host.call('workspace.list',{})
      if(truncated) throw Error('워크스페이스 목록이 일부만 반환됐습니다.')
      spaces = workspaces.filter(s=>s.projectId && (!s.hostId || s.hostId==='local'))
      if(scanTokens) await Promise.all(tokenAgents.map(async a=>{
        try {tokens[a]=await scanTokens(a,spaces)}
        catch {tokens[a]={used:{},reset:0,...tokens[a],error:'사용 기록을 읽을 수 없습니다.'}}
      }))
      const events=await scan()
      error = ''
      if(readAccount && Date.now()>=nextRead){
        try {
          const reading=await readAccount()
          account=recordAccount(account,reading,events)
          await orca.storage.set('accountWindow',account)
          nextRead=Date.now()+60000
        } catch {
          nextRead=Date.now()+10000
        }
      }
      if(readAccount && (!account || Date.now()-account.at>90000)) error='계정 사용률 조회가 지연되고 있습니다.'
      sample = estimate(events,spaces,Date.now(),account)
      ready = true
      await enforce()
    } catch(e) { error = String(e.message || e); ready = false }
    publish()
  }
  serial(async()=>{ enabled = await orca.storage.get('enabled') !== false; limits = await orca.storage.get('limits') || {}; managed = await orca.storage.get('managed') || {}; account=await orca.storage.get('accountWindow'); budgets=await orca.storage.get('tokenBudgets')||{}; shares=await orca.storage.get('tokenShares')||{}; await refresh() })
  orca.hooks.on('agent.launch.before',(event,next)=>{
    const id=event.workspaceId || ''
    let project=spaces.find(w=>w.id===id)?.projectId
    // Some worktree launchers pass Orca's repoId::path form instead of its listing identity.
    const separator=id.indexOf('::')
    if(!project && separator>0){
      const repo=id.slice(0,separator), folder=id.slice(separator+2)
      project=spaces.find(w=>(w.projectId===repo || w.projectId==='repo:'+repo) && path.relative(w.path,folder)==='')?.projectId
    }
    if(project && blocked(project,event.agent)) return {deny:'프로젝트 주간 예산 한도에 도달했습니다.'}
    return next(event)
  })
  let polling = false
  timer = setInterval(()=>{ if(!polling) { polling=true; serial(refresh).finally(()=>{polling=false}).catch(()=>{}) } },5000)
  timer.unref?.()
  orca.panels.handle('budget.get',()=>snapshot())
  orca.panels.handle('budget.focus',()=>serial(async()=>{
    const context=await orca.host.call('workspace.readContext',{})
    const id=context?.workspaceId
    if(!id) return {id:null}
    let active=spaces.find(w=>w.id===id)
    if(!active){
      const {workspaces}=await orca.host.call('workspace.list',{})
      active=workspaces.find(w=>w.id===id && (!w.hostId || w.hostId==='local'))
    }
    return {id:active?.projectId || null}
  }))
  orca.panels.handle('budget.toggle',({value})=>serial(async()=>{
    if(typeof value!=='boolean') throw Error('적용 여부를 지정하세요.')
    await orca.storage.set('enabled',value); enabled=value
    await enforce(); publish(); return snapshot()
  }))
  orca.panels.handle('budget.total',({agent,total})=>serial(async()=>{
    if(!tokenAgents.includes(agent)||!Number.isSafeInteger(total)||total<0)throw Error('주간 토큰 총량을 확인하세요.')
    const next={...budgets,[agent]:total}; await orca.storage.set('tokenBudgets',next); budgets=next
    await enforce();publish();return snapshot()
  }))
  orca.panels.handle('budget.limit',({id,limit,agent='codex'})=>serial(async()=>{
    if(!spaces.some(s=>s.projectId===id) || !Number.isInteger(limit) || limit<1 || limit>100) throw Error('한도는 1~100 사이의 정수여야 합니다.')
    if(agent==='codex'){
      const next = {...limits,[id]:limit}; await orca.storage.set('limits',next); limits=next
    } else {
      if(!tokenAgents.includes(agent))throw Error('지원하지 않는 에이전트입니다.')
      const next={...shares,[agent]:{...shares[agent],[id]:limit}}
      await orca.storage.set('tokenShares',next);shares=next
    }
    await enforce(); publish(); return snapshot()
  }))

}
export function deactivate(){ clearInterval(timer) }
