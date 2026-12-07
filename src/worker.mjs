import path from 'node:path'
import os from 'node:os'
import { estimate, scanner, recordAccount } from './usage.mjs'
import { codexExecutable, readWeeklyLimit, validateCodexPath } from './account.mjs'
import * as guard from './guard.mjs'
import { tokenAgents, tokenScanner } from './token-budgets.mjs'
import { readOrcaAccountUsage } from './orca-account-usage.mjs'
import { assignAntigravityUsage, projectPercent, readInvocations } from './antigravity.mjs'
import { cleanupGuards, installAgentHooks, isInsideProfile, registrationState, removeAgentHooks } from './setup.mjs'
import { codexHookApproval } from './codex-hooks.mjs'
import { randomUUID } from 'node:crypto'

let timer
const supportedAgents = ['codex', ...tokenAgents, 'antigravity']
// 패널에 그대로 전달할 수 있는 Codex 실행 파일 오류 코드입니다.
const codexErrors = ['codexMissing', 'codexPathInvalid', 'orcaManagedHome']
const errorCode = error => error instanceof Error ? error.message : String(error)
const {denialMessage} = guard
// 연속 실패 횟수에 따라 10초에서 시작해 최대 5분까지 늘어나는 재시도 간격입니다.
export const accountRetryDelay = failures => Math.min(300000, 10000 * 2 ** Math.min(Math.max(failures, 1) - 1, 5))
export default function activate(orca) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(),'.codex')
  const scan = scanner(codexHome)
  // CODEX_HOME이 Orca 관리 폴더를 가리키면 그 안의 세션 기록은 읽지 않습니다.
  const safeScan = async () => await isInsideProfile(codexHome) ? [] : scan()
  // 네이티브 훅 가드가 설치된 경우에만 정책 파일을 씁니다.
  const writePolicy = async policy => {
    if (typeof guard.hasInstalledGuard !== 'function' || await guard.hasInstalledGuard()) await guard.savePolicy(policy)
  }
  return start(orca, safeScan, writePolicy, readWeeklyLimit, tokenScanner(), readOrcaAccountUsage)
}
export function start(orca, scan, writePolicy = async()=>{}, readAccount = null, scanTokens = null, readOrcaUsage = null,
  scanInvocations = readInvocations, installHooks = installAgentHooks, hookApproval = null,
  removeHooks = removeAgentHooks, cleanGuards = cleanupGuards, checkHooks = registrationState,
  resolveCodex = codexExecutable, checkCodexPath = validateCodexPath) {
  // 패널에서 지정한 Codex 실행 파일 경로입니다. null이면 환경 변수 또는 PATH에서 찾습니다.
  let codexPath = null, codexError = ''
  hookApproval ??= codexHookApproval({getCodexPath:()=>codexPath})
  let hookReview = null
  let language = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('ko') ? 'ko' : 'en'
  async function updateStatusLabel() {
    if (orca.host.has('statusBar.update')) {
      await orca.host.call('statusBar.update', {id:'budget', text:language === 'ko' ? '주간 예산' : 'Weekly budget'}).catch(()=>{})
    }
  }
  let shares={}
  const tokens={}
  let account=null, nextRead=0, accountFailures=0
  let accountUsage = {}, nextOrcaRead = 0
  let antigravityWindows = {}
  let enabledAgents = {codex: true, claude: true, antigravity: true}
  let limits = {}, spaces = [], sample = {reset:0, account:null, used:{}}, error = '', ready = false
  let queue = Promise.resolve()
  const serial = job => { const running = queue.then(job); queue = running.catch(()=>{}); return running }
  const cap = (id,agent='codex') => (agent==='codex'?limits[id]:shares[agent]?.[id]) ?? 20
  const activeAntigravity = () => Object.values(antigravityWindows).filter(window => window.reset > Date.now())
  const claudeWeek = () => accountUsage.claude?.windows?.find(w=>w.minutes===10080 && !w.group && w.reset>Date.now())
  function claudeShare(id){
    const window=claudeWeek(), data=tokens.claude
    if(!window || !data || data.error || data.reset!==window.reset) return null
    if(window.percent===0) return 0
    return data.total>0 ? window.percent*((data.used[id]||0)/data.total) : null
  }
  const antigravityBlockReset = id => enabledAgents.antigravity
    ? Math.max(0,...activeAntigravity().filter(w => (projectPercent(w,id) ?? 0) >= cap(id,'antigravity')).map(w => w.reset))
    : 0
  const blocked = (id,agent='codex') => {
    if(enabledAgents[agent] !== true)return false
    if(agent==='codex')return sample.reset>Date.now() && (sample.used[id]||0)>=cap(id)
    if(agent==='antigravity')return antigravityBlockReset(id)>0
    return agent==='claude' && (claudeShare(id) ?? 0)>=cap(id,agent)
  }
  const snapshot = () => ({enabledAgents, ready, error, reset:sample.reset, account:sample.account, accountUsage,projects:[...new Set(spaces.map(s=>s.projectId))].map(id=>{
    const group = spaces.filter(s=>s.projectId===id)
    const agents=Object.fromEntries(tokenAgents.map(a=>[a,{used:claudeShare(id),reset:claudeWeek()?.reset||0,limit:cap(id,a),blocked:blocked(id,a),error:tokens[a]?.error||''}]))
    const windows=activeAntigravity()
    const busiest=windows.filter(w=>Object.hasOwn(w.projects,id)).sort((a,b)=>b.projects[id]-a.projects[id]||b.reset-a.reset)[0]
    const antigravity={used:busiest ? projectPercent(busiest,id) : null,
      limit:cap(id,'antigravity'),blocked:blocked(id,'antigravity'),reset:antigravityBlockReset(id)||busiest?.reset||0}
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
    if (accountUsage.antigravity?.state === 'ok') {
      try {
        const windows=assignAntigravityUsage(antigravityWindows,accountUsage.antigravity,await scanInvocations(),spaces)
        if(windows !== antigravityWindows) {
          await orca.storage.set('antigravityWindows',windows)
          antigravityWindows=windows
        }
      } catch { /* Keep the last confirmed budget on transient failures. */ }
    }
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
  }
  async function refresh() {
    try {
      const {workspaces,truncated} = await orca.host.call('workspace.list',{})
      if(truncated) throw Error('partial')
      spaces = workspaces.filter(s=>s.projectId && (!s.hostId || s.hostId==='local'))
      await updateOrcaUsage()
      if(scanTokens) await Promise.all(tokenAgents.map(async a=>{
        try {tokens[a]=await scanTokens(a,spaces,claudeWeek(),accountUsage.claude?.observedAt)}
        catch {tokens[a]={used:{},reset:0,...tokens[a],error:'logs'}}
      }))
      const events=await scan()
      error = ''
      if(readAccount && Date.now()>=nextRead){
        try {
          const reading=await readAccount({configured:codexPath})
          codexError=''
          accountFailures=0
          account=recordAccount(account,reading,events)
          await orca.storage.set('accountWindow',account)
          nextRead=Date.now()+60000
        } catch(e) {
          // 실행 파일을 찾지 못한 경우는 단순 지연과 구분해 패널에 경로 설정을 안내합니다.
          codexError=codexErrors.includes(errorCode(e)) ? errorCode(e) : ''
          accountFailures++
          nextRead=Date.now()+accountRetryDelay(accountFailures)
        }
      }
      if(readAccount && (!account || Date.now()-account.at>90000)) error=codexError || 'delayed'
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
    account = await orca.storage.get('accountWindow')
    shares = await orca.storage.get('tokenShares') || {}
    antigravityWindows = await orca.storage.get('antigravityWindows') || {}
    const savedPath = await orca.storage.get('codexPath')
    codexPath = typeof savedPath === 'string' && savedPath ? savedPath : null
    await refresh()
    await updateStatusLabel()
  })
  function projectForWorkspace(workspaceId) {
    const id=workspaceId || ''
    const listed=spaces.find(w=>w.id===id)?.projectId
    if(listed)return listed
    // Some worktree launchers pass Orca's repoId::path form instead of its listing identity.
    const separator=id.indexOf('::')
    if(separator>0){
      const repo=id.slice(0,separator), folder=id.slice(separator+2)
      return spaces.find(w=>(w.projectId===repo || w.projectId==='repo:'+repo) && path.relative(w.path,folder)==='')?.projectId
    }
  }

  async function blockedTerminal(terminalId, agent) {
    if (!terminalId || !supportedAgents.includes(agent) || !enabledAgents[agent]) return false
    const candidates=spaces.filter(w=>blocked(w.projectId,agent))
    if (!candidates.length) return false
    // The prompt hook only supplies a terminal ID. Resolve it against over-budget
    // workspaces instead of assuming the focused workspace owns the terminal.
    const signal=AbortSignal.timeout(1000)
    try {
      const project=await Promise.any(candidates.map(async workspace=>{
        const {terminals}=await orca.host.call('terminal.list',{workspaceId:workspace.id},{signal})
        if (terminals.some(terminal=>terminal.id===terminalId)) return workspace.projectId
        throw Error('Terminal is outside this workspace')
      }))
      return blocked(project,agent)
    } catch {
      return false
    }
  }

  orca.hooks.on('agent.launch.before',(event,next)=>{
    const project=projectForWorkspace(event.workspaceId)
    if(project && blocked(project,event.agent)) return {deny:denialMessage(language)}
    return next(event)
  })
  orca.hooks.on('agent.prompt.before',async(event,next)=>{
    if(await blockedTerminal(event.terminalId,event.agent)) return {deny:denialMessage(language)}
    return next(event)
  })
  orca.hooks.on('agent.tool.before',async(event,next)=>{
    // Orca runs this as a blocking hook only for Claude Code.
    if(event.agent!=='claude') return next(event)
    const project=projectForWorkspace(event.workspaceId)
    if(project ? blocked(project,'claude') : await blockedTerminal(event.terminalId,'claude')) {
      return {deny:denialMessage(language)}
    }
    return next(event)
  })
  let polling = false
  timer = setInterval(()=>{ if(!polling) { polling=true; serial(refresh).finally(()=>{polling=false}).catch(()=>{}) } },5000)
  timer.unref?.()
  orca.panels.handle('budget.get',()=>serial(snapshot))
  function checkAgent(agent) {
    if(!supportedAgents.includes(agent)) throw Error('unsupported')
  }
  orca.panels.handle('budget.hookStatus',async({agent})=>{
    checkAgent(agent)
    let status
    try {
      status=await checkHooks(agent)
    } catch(e) {
      return {state:'unknown',...(errorCode(e)==='orcaManagedHome' ? {reason:'orcaManagedHome'} : {})}
    }
    // 이전 형식(문자열 상태)도 받아들입니다.
    if(typeof status==='string') status={state:status}
    const base={installed:status.installed===true,file:status.file ?? null,...(status.reason ? {reason:status.reason} : {})}
    if(status.state!=='ready' || agent!=='codex') return {...base,state:status.state}
    try {
      const review=await hookApproval.review()
      if(review.failed) return {...base,state:'unknown'}
      return {...base,state:review.profiles.length ? 'approval' : 'ready'}
    } catch(e) {
      return {...base,state:'unknown',...(codexErrors.includes(errorCode(e)) ? {reason:errorCode(e)} : {})}
    }
  })
  orca.panels.handle('budget.installHooks',({agent})=>serial(async()=>{
    checkAgent(agent)
    if(agent==='codex') hookReview=null
    let results
    try {
      results=await installHooks(agent)
    } catch(e) {
      if(errorCode(e)==='orcaManagedHome') return {registered:0,failed:1,reason:'orcaManagedHome'}
      throw e
    }
    // 이전 해시의 가드 스크립트처럼 더 이상 참조되지 않는 파일만 정리합니다.
    await cleanGuards().catch(()=>{})
    const registered=results.filter(result=>!result.error).length
    return {registered, failed:results.length-registered}
  }))
  orca.panels.handle('budget.removeHooks',input=>serial(async()=>{
    const agents=input?.agents?.length ? input.agents : supportedAgents
    if(!Array.isArray(agents)) throw Error('unsupported')
    agents.forEach(checkAgent)
    let removed=0, failed=0, revoked=0, trustLeft=0
    if(agents.includes('codex')) {
      // 검토 토큰을 무효화하고, hooks.json에서 핸들러를 지우기 전에 승인 기록부터 되돌립니다.
      hookReview=null
      try {
        const trust=hookApproval.revoke ? await hookApproval.revoke() : {revoked:0,failed:0,trustLeft:0}
        revoked+=trust.revoked||0
        trustLeft+=trust.trustLeft||0
        // 남은 승인은 trustLeft로만 알리고, 그 수를 모를 때만 실패로 집계합니다.
        if(trust.failed && !trust.trustLeft) failed+=trust.failed
      } catch(e) {
        // 승인 기록을 되돌리지 못해도 훅 제거는 계속 진행하고 남은 승인으로 보고합니다.
        trustLeft+=1
      }
    }
    for(const agent of new Set(agents)) {
      try {
        for(const result of await removeHooks(agent)) {
          if(result.error) failed++
          else if(result.removed) removed++
        }
      } catch {
        failed++
      }
    }
    await cleanGuards().catch(()=>{})
    return {removed,failed,revoked,trustLeft}
  }))
  orca.panels.handle('budget.reviewCodexHooks',()=>serial(async()=>{
    hookReview=null
    const reviewed=await hookApproval.review()
    const token=reviewed.profiles.length ? randomUUID() : null
    if(token) hookReview={reviewed,token,expires:Date.now()+10*60*1000}
    return {token,command:reviewed.command,target:reviewed.target,failed:reviewed.failed,
      profiles:reviewed.profiles.map(({file,hooks})=>({file,hooks:hooks.map(({event,matcher})=>({event,matcher}))}))}
  }))
  orca.panels.handle('budget.approveCodexHooks',({token})=>serial(async()=>{
    if(!hookReview || hookReview.token!==token || hookReview.expires<Date.now()) throw Error('reviewAgain')
    const {reviewed}=hookReview
    hookReview=null
    return hookApproval.approve(reviewed)
  }))
  orca.panels.handle('budget.codexPath',input=>serial(async()=>{
    if(input && input.path!==undefined) {
      const value=typeof input.path==='string' ? input.path.trim() : input.path
      if(value===null || value==='') {
        codexPath=null
      } else {
        if(typeof value!=='string') throw Error('codexPathInvalid')
        let valid
        try {valid=await checkCodexPath(value)} catch {throw Error('codexPathInvalid')}
        codexPath=typeof valid==='string' && valid ? valid : value
      }
      await orca.storage.set('codexPath',codexPath)
      // 다음 주기에 새 경로로 바로 사용률을 다시 읽습니다.
      codexError=''
      accountFailures=0
      nextRead=0
    }
    try {
      return {path:codexPath,resolved:await resolveCodex({configured:codexPath})}
    } catch(e) {
      return {path:codexPath,resolved:null,error:errorCode(e)}
    }
  }))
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
