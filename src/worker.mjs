import path from 'node:path'
import os from 'node:os'
import { estimate, scanner, recordAccount } from './usage.mjs'
import { readWeeklyLimit } from './account.mjs'
import { savePolicy, denialMessage } from './guard.mjs'
import { tokenAgents, tokenScanner } from './token-budgets.mjs'
import { readOrcaAccountUsage } from './orca-account-usage.mjs'
import { assignAntigravityUsage, readInvocations } from './antigravity.mjs'

let timer
const supportedAgents = ['codex', ...tokenAgents, 'antigravity']
export default function activate(orca) {
  return start(orca, scanner(process.env.CODEX_HOME || path.join(os.homedir(),'.codex')),
    savePolicy, readWeeklyLimit, tokenScanner(), readOrcaAccountUsage)
}
export function start(orca, scan, writePolicy = async()=>{}, readAccount = null, scanTokens = null, readOrcaUsage = null,
  scanInvocations = readInvocations) {
  let language = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('ko') ? 'ko' : 'en'
  async function updateStatusLabel() {
    if (orca.host.has('statusBar.update')) {
      await orca.host.call('statusBar.update', {id:'budget', text:language === 'ko' ? '주간 예산' : 'Weekly budget'}).catch(()=>{})
    }
  }
  let budgets={}, shares={}
  const tokens={}
  let account=null, nextRead=0
  let accountUsage = {}, nextOrcaRead = 0
  let antigravityWindows = {}
  let enabledAgents = {codex: true, claude: true, antigravity: true}
  let limits = {}, managed = {}, spaces = [], sample = {reset:0, account:null, used:{}}, error = '', ready = false
  let queue = Promise.resolve()
  const serial = job => { const running = queue.then(job); queue = running.catch(()=>{}); return running }
  const cap = (id,agent='codex') => (agent==='codex'?limits[id]:shares[agent]?.[id]) ?? 20
  const activeAntigravity = () => Object.values(antigravityWindows).filter(window => window.reset > Date.now())
  const antigravityBlockReset = id => enabledAgents.antigravity
    ? Math.max(0,...activeAntigravity().filter(w => (w.projects[id] || 0) >= cap(id,'antigravity')).map(w => w.reset))
    : 0
  const blocked = (id,agent='codex') => {
    if(enabledAgents[agent] !== true)return false
    if(agent==='codex')return sample.reset>Date.now() && (sample.used[id]||0)>=cap(id)
    if(agent==='antigravity')return antigravityBlockReset(id)>0
    const data=tokens[agent]
    return !!(data && data.reset>Date.now() && budgets[agent]>0 && (data.used[id]||0)/budgets[agent]*100>=cap(id,agent))
  }
  const snapshot = () => ({enabledAgents, ready, error, reset:sample.reset, account:sample.account, accountUsage, budgets,projects:[...new Set(spaces.map(s=>s.projectId))].map(id=>{
    const group = spaces.filter(s=>s.projectId===id)
    const agents=Object.fromEntries(tokenAgents.map(a=>[a,{tokens:tokens[a]?.used[id]||0,reset:tokens[a]?.reset||0,limit:cap(id,a),blocked:blocked(id,a),error:tokens[a]?.error||''}]))
    const windows=activeAntigravity()
    const measured=windows.some(w => Object.keys(w.projects).length > 0)
    const antigravity={used:measured ? Math.max(...windows.map(w => w.projects[id] || 0)) : null,
      limit:cap(id,'antigravity'),blocked:blocked(id,'antigravity')}
    return {id,name:group[0].project || group[0].name,limit:cap(id),used:sample.used[id] || 0,blocked:blocked(id),agents,antigravity}
  })})
  const publish = () => orca.panels.post('budget.changed',snapshot())
  async function updateOrcaUsage() {
    if (!readOrcaUsage || Date.now() < nextOrcaRead) return
    nextOrcaRead = Date.now() + 30000
    try {
      accountUsage = await readOrcaUsage()
    } catch {
      const unavailable = {state:'unavailable', windows:[]}
      accountUsage = {claude:unavailable, antigravity:unavailable}
    }
    await serial(async()=>{
      if (accountUsage.antigravity?.state === 'ok') {
        try {
          const windows=assignAntigravityUsage(antigravityWindows,accountUsage.antigravity,await scanInvocations(),spaces)
          if(windows !== antigravityWindows) {
            await orca.storage.set('antigravityWindows',windows)
            antigravityWindows=windows
            await enforce()
          }
        } catch { /* Keep the last confirmed budget on transient failures. */ }
      }
      publish()
    })
  }
  async function enforce() {
    // Installed native hooks read this boolean first, then the selected agent's blocked flag.
    const enabled = Object.values(enabledAgents).some(Boolean)
    await writePolicy({enabled, language, reset:sample.reset, resets:Object.fromEntries(tokenAgents.map(a=>[a,tokens[a]?.reset||0])),spaces:spaces.map(s=>{
      const antigravityReset=antigravityBlockReset(s.projectId)
      return {path:s.path,blocked:blocked(s.projectId),antigravityReset,agents:{
        ...Object.fromEntries(tokenAgents.map(a=>[a,blocked(s.projectId,a)])),antigravity:antigravityReset>0,
      }}
    })})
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
        } else error = 'retry | ' + e.message
      }
    }
  }
  async function refresh() {
    void updateOrcaUsage().catch(()=>{})
    try {
      const {workspaces,truncated} = await orca.host.call('workspace.list',{})
      if(truncated) throw Error('partial')
      spaces = workspaces.filter(s=>s.projectId && (!s.hostId || s.hostId==='local'))
      if(scanTokens) await Promise.all(tokenAgents.map(async a=>{
        try {tokens[a]=await scanTokens(a,spaces)}
        catch {tokens[a]={used:{},reset:0,...tokens[a],error:'logs'}}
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
      if(readAccount && (!account || Date.now()-account.at>90000)) error='delayed'
      sample = estimate(events,spaces,Date.now(),account)
      ready = true
      await enforce()
    } catch(e) { error = String(e.message || e); ready = false }
    publish()
  }
  serial(async()=>{
    const saved = await orca.storage.get('language')
    if (saved === 'en' || saved === 'ko') language = saved
    const legacyEnabled = await orca.storage.get('enabled') !== false
    const storedAgents = await orca.storage.get('enabledAgents')
    enabledAgents = Object.fromEntries(supportedAgents.map(agent => [
      agent, typeof storedAgents?.[agent] === 'boolean' ? storedAgents[agent]
        : agent === 'antigravity' && storedAgents ? true : legacyEnabled,
    ]))
    limits = await orca.storage.get('limits') || {}
    managed = await orca.storage.get('managed') || {}
    account = await orca.storage.get('accountWindow')
    budgets = await orca.storage.get('tokenBudgets') || {}
    shares = await orca.storage.get('tokenShares') || {}
    antigravityWindows = await orca.storage.get('antigravityWindows') || {}
    await refresh()
    await updateStatusLabel()
  })
  orca.hooks.on('agent.launch.before',(event,next)=>{
    const id=event.workspaceId || ''
    let project=spaces.find(w=>w.id===id)?.projectId
    // Some worktree launchers pass Orca's repoId::path form instead of its listing identity.
    const separator=id.indexOf('::')
    if(!project && separator>0){
      const repo=id.slice(0,separator), folder=id.slice(separator+2)
      project=spaces.find(w=>(w.projectId===repo || w.projectId==='repo:'+repo) && path.relative(w.path,folder)==='')?.projectId
    }
    if(project && blocked(project,event.agent)) return {deny:denialMessage(language)}
    return next(event)
  })
  let polling = false
  timer = setInterval(()=>{ if(!polling) { polling=true; serial(refresh).finally(()=>{polling=false}).catch(()=>{}) } },5000)
  timer.unref?.()
  orca.panels.handle('budget.get',()=>serial(snapshot))
  orca.panels.handle('budget.focus',(input)=>serial(async()=>{
    if ((input?.language === 'ko' || input?.language === 'en') && input.language !== language) {
      await orca.storage.set('language', input.language)
      language = input.language
      await updateStatusLabel()
    }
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
  orca.panels.handle('budget.toggle',({agent,value})=>serial(async()=>{
    if(!supportedAgents.includes(agent) || typeof value!=='boolean') throw Error('invalidToggle')
    const next = {...enabledAgents, [agent]:value}
    await orca.storage.set('enabledAgents',next)
    enabledAgents = next
    await enforce(); publish(); return snapshot()
  }))
  orca.panels.handle('budget.total',({agent,total})=>serial(async()=>{
    if(!tokenAgents.includes(agent)||!Number.isSafeInteger(total)||total<0)throw Error('invalidTotal')
    const next={...budgets,[agent]:total}; await orca.storage.set('tokenBudgets',next); budgets=next
    await enforce();publish();return snapshot()
  }))
  orca.panels.handle('budget.limit',({id,limit,agent='codex'})=>serial(async()=>{
    if(!spaces.some(s=>s.projectId===id) || !Number.isInteger(limit) || limit<1 || limit>100) throw Error('invalidLimit')
    if(agent==='codex'){
      const next = {...limits,[id]:limit}; await orca.storage.set('limits',next); limits=next
    } else {
      if(!supportedAgents.includes(agent))throw Error('unsupported')
      const next={...shares,[agent]:{...shares[agent],[id]:limit}}
      await orca.storage.set('tokenShares',next);shares=next
    }
    await enforce(); publish(); return snapshot()
  }))

}
export function deactivate(){ clearInterval(timer) }
