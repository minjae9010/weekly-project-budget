import {test,assert,mockHost,mountWorker} from 'orca/testing'
import path from 'node:path'
import {start,deactivate,accountRetryDelay} from './worker.mjs'
import {reasonFor} from './guard.mjs'

const accountWeek=(reset,percent)=>async()=>({claude:{state:'ok',windows:[{minutes:10080,reset,percent}]}})

test('Antigravity blocks at exactly 20% after splitting a weekly reading and after restoring fractional usage',async()=>{
 const cwd=path.resolve('fixture'), at=Date.now(), reset=at+86400000
 const workspace={id:'w',kind:'worktree',branch:'main',name:'Work',projectId:'p',hostId:'local',path:cwd}
 const host=mockHost({storage:{language:'en',antigravityWindows:{
   gemini:{at:at-100,reset,percent:46,projects:{}},
   'claude-gpt':{at:at-100,reset,percent:55,projects:{restored:19.999999999999996}},
 }},results:{
   'workspace.list':{truncated:false,workspaces:[workspace,{...workspace,id:'other',projectId:'restored',path:path.resolve('other')}]},
   'terminal.list':({workspaceId})=>({truncated:false,terminals:[{id:workspaceId+'-terminal'}]}),
 }})
 const calls=Array.from({length:9},(_,i)=>({cwd,at:at-i,pool:'gemini'}))
 const reading=async()=>({antigravity:{state:'ok',observedAt:at,windows:[{minutes:10080,percent:66,reset,group:'Gemini Models'}]}})
 let policy
 const worker=await mountWorker({default:o=>start(o,async()=>[],async value=>{policy={...value,updated:at}},null,null,reading,async()=>calls),deactivate},{host})
 try {
   const snapshot=await worker.request('budget.get')
   assert.equal(snapshot.ready,true,snapshot.error)
   assert.equal(snapshot.projects.length,2)
   for(const project of snapshot.projects){
     assert.equal(project.antigravity.used,20)
     assert.equal(project.antigravity.blocked,true)
   }
   const prompt=()=>worker.hooks.fire('agent.prompt.before',{agent:'antigravity',terminalId:'w-terminal',prompt:'test',inputKind:'orchestration'})
   assert.match(JSON.stringify(await prompt()),/weekly limit/)
   assert.ok(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},at,'antigravity'))
   await worker.request('budget.limit',{agent:'antigravity',id:'p',limit:21})
   assert.ok(!JSON.stringify(await prompt()).includes('weekly limit'))
   assert.equal(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},at,'antigravity'),undefined)
 } finally {await worker.deactivate()}
})

test('hook approval requires a current one-time review',async()=>{
 const host=mockHost({results:{'workspace.list':{workspaces:[],truncated:false}}})
 const privateReview={target:'guard.mjs',command:'node guard.mjs',failed:0,profiles:[{
   file:'hooks.json',hooks:[{event:'PreToolUse',key:'internal key',hash:'current hash',matcher:null}]
 }]}
 let writes=0
 const approve={review:async()=>privateReview,approve:async reviewed=>{
   assert.equal(reviewed,privateReview)
   writes++
   return {approved:1,failed:0}
 }}
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,null,null,null,undefined,async()=>[],approve),deactivate},{host})
 await assert.rejects(()=>worker.request('budget.approveCodexHooks',{token:'invented'}))
 const review=await worker.request('budget.reviewCodexHooks')
 assert.deepEqual(review.profiles,[{file:'hooks.json',hooks:[{event:'PreToolUse',matcher:null}]}])
 assert.equal(writes,0)
 await worker.request('budget.approveCodexHooks',{token:review.token})
 await assert.rejects(()=>worker.request('budget.approveCodexHooks',{token:review.token}))
 assert.equal(writes,1)
 await worker.deactivate()
})

test('lowering the cap blocks relaunch without closing any terminal',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), reset=now+86400000
 const events=[41,54].map((percent,i)=>({cwd,weight:10,reset,percent,at:now-5+i}))
 // 이전 버전이 남긴 managed 저장값이 있어도 터미널을 닫지 않습니다.
 const host=mockHost({storage:{language:'ko',managed:{owned:'p'}},results:{'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'main',projectId:'p',project:'Project',hostId:'local',path:cwd}]}}})
 const worker=await mountWorker({default:orca=>start(orca,async()=>events),deactivate},{host})
 const snapshot=await worker.request('budget.limit',{id:'p',limit:10})
 assert.equal(snapshot.projects[0].blocked,true)
 assert.deepEqual(host.callsOf('terminal.close'),[])
 const launch={workspaceId:'w',workspaceKind:'worktree',agent:'codex',command:'codex',env:{}}
 const deniedLaunch=await worker.hooks.fire('agent.launch.before',launch)
 assert.ok(JSON.stringify(deniedLaunch).includes('한도'))
 const off=await worker.request('budget.toggle',{agent:'codex',value:false})
 assert.equal(off.projects[0].blocked,false)
 assert.deepEqual(host.data().storage.enabledAgents,{codex:false,claude:true,antigravity:true})
 const allowed=await worker.hooks.fire('agent.launch.before',launch)
 assert.equal(JSON.stringify(allowed).includes('한도'),false)
 const on=await worker.request('budget.toggle',{agent:'codex',value:true})
 assert.equal(on.projects[0].blocked,true)
 await worker.deactivate()
})

test('Orca blocks Codex and Claude prompts by terminal and Claude tool calls by workspace', async()=>{
 const root=path.resolve('fixture'), now=Date.now(), reset=now+86400000
 const spaces=['over','under'].map(id=>({id,kind:'worktree',branch:'main',name:id,projectId:id,
   hostId:'local',path:path.join(root,id)}))
 const events=[40,64].map((percent,i)=>({cwd:spaces[0].path,weight:10,reset,percent,at:now-5+i}))
 const host=mockHost({storage:{language:'en',tokenBudgets:{claude:1000}},results:{
   'workspace.list':{truncated:false,workspaces:spaces},
   'terminal.list':({workspaceId})=>({terminals:[{id:workspaceId+'-terminal'}],truncated:false}),
   'workspace.readContext':{workspaceId:'under',displayName:'Under',branch:'main',terminals:[{id:'under-terminal'}]},
 }})
 const worker=await mountWorker({default:o=>start(o,async()=>events,async()=>{},null,
   async()=>({used:{over:210},total:300,reset}),accountWeek(reset,30)),deactivate},{host})
 await worker.request('budget.get')
 const prompt=(agent,terminalId)=>worker.hooks.fire('agent.prompt.before',
   {agent,terminalId,prompt:'fixture',inputKind:'orchestration'})
 for(const agent of ['codex','claude']){
   assert.match(JSON.stringify(await prompt(agent,'over-terminal')), /weekly limit/)
   assert.ok(!JSON.stringify(await prompt(agent,'under-terminal')).includes('weekly limit'))
 }
 assert.ok(!JSON.stringify(await prompt(null,'over-terminal')).includes('weekly limit'))
 const tool=(agent,workspaceId,terminalId)=>worker.hooks.fire('agent.tool.before',
   {agent,workspaceId,terminalId,tool:'fixture',input:{}})
 assert.match(JSON.stringify(await tool('claude','over')), /weekly limit/)
 assert.match(JSON.stringify(await tool('claude',null,'over-terminal')), /weekly limit/)
 assert.ok(!JSON.stringify(await tool('claude','under')).includes('weekly limit'))
 assert.ok(!JSON.stringify(await tool('codex','over')).includes('weekly limit'))
 await worker.request('budget.toggle',{agent:'codex',value:false})
 assert.ok(!JSON.stringify(await prompt('codex','over-terminal')).includes('weekly limit'))
 assert.match(JSON.stringify(await prompt('claude','over-terminal')), /weekly limit/)
 await worker.deactivate()
})

test('legacy global pause migrates to independent settings that survive restart and reach native hooks',async()=>{
 const cwd=path.resolve('fixture'), reset=Date.now()+86400000
 const host=mockHost({storage:{language:'en',enabled:false,tokenBudgets:{claude:1000,gemini:1000},
   antigravityWindows:{gemini:{reset,projects:{p:22}}}},results:{
   'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'Work',project:'Work',projectId:'p',hostId:'local',path:cwd}]}
 }})
 let policy
 const module={default:o=>start(o,async()=>[],async value=>{policy={...value,updated:Date.now()}},null,
   async()=>({used:{p:250},total:500,reset}),accountWeek(reset,50)),deactivate}
 let worker=await mountWorker(module,{host})
 const initial=await worker.request('budget.get')
 assert.equal(initial.ready,true,initial.error)
 assert.deepEqual(initial.enabledAgents,{codex:false,claude:false,antigravity:false})
 await worker.request('budget.limit',{id:'p',agent:'antigravity',limit:21})
 await worker.request('budget.toggle',{agent:'antigravity',value:true})
 const env={ORCA_STRUCTURED_SESSION:'1'}
 assert.ok(reasonFor(policy,cwd,env,Date.now(),'antigravity'))
 assert.equal(reasonFor(policy,cwd,env,reset,'antigravity'),undefined)
 const launch={workspaceId:'w',workspaceKind:'worktree',agent:'antigravity',command:'agy',env:{}}
 assert.ok(JSON.stringify(await worker.hooks.fire('agent.launch.before',launch)).includes('weekly limit'))
 assert.equal(reasonFor(policy,cwd,env,Date.now(),'claude'),undefined)
 assert.equal(reasonFor(policy,cwd,env,Date.now(),'codex'),undefined)
 await worker.deactivate()
 worker=await mountWorker(module,{host})
 const restored=await worker.request('budget.get')
 assert.deepEqual(restored.enabledAgents,{codex:false,claude:false,antigravity:true})
 assert.equal(restored.projects[0].agents.claude.used,25)
 assert.equal(restored.projects[0].agents.claude.blocked,false)
 assert.equal(restored.projects[0].antigravity.blocked,true)
 await worker.deactivate()
})

test('each AI uses its own project allocation and weekly denominator',async()=>{
 const cwd=path.resolve('fixture')
 const host=mockHost({storage:{language:'ko'},results:{'workspace.readContext':{workspaceId:'w',displayName:'main',branch:'main',terminals:[]},'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'main',projectId:'p',project:'Project',hostId:'local',path:cwd}]}}})
 const reset=Date.now()+100000
 const worker=await mountWorker({default:o=>start(o,async()=>[],async()=>{},null,async()=>({used:{p:200},total:400,reset}),accountWeek(reset,40)),deactivate},{host})
 const data=await worker.request('budget.get')
 assert.equal(data.projects[0].agents.claude.blocked,true)
 assert.equal(data.projects[0].antigravity.blocked,false)
 const launch=agent=>worker.hooks.fire('agent.launch.before',{workspaceId:'w',workspaceKind:'worktree',agent,command:agent,env:{}})
 await worker.request('budget.focus',{language:'en'})
 assert.ok(JSON.stringify(await launch('claude')).includes('weekly limit'))
 const raw=await worker.hooks.fire('agent.launch.before',{workspaceId:'p::'+cwd,workspaceKind:'worktree',agent:'claude',command:'claude',env:{}})
 assert.ok(JSON.stringify(raw).includes('weekly limit'))
 assert.equal(JSON.stringify(await launch('antigravity')).includes('weekly limit'),false)
 const relaxed=await worker.request('budget.limit',{id:'p',agent:'claude',limit:30})
 assert.equal(relaxed.projects[0].agents.claude.blocked,false)
 await worker.deactivate()
})

const emptyHost=(storage={})=>mockHost({storage,results:{'workspace.list':{workspaces:[],truncated:false}}})

test('removing hooks revokes Codex approvals before removing files, cleans guards and voids a pending review',async()=>{
 const calls=[]
 const approval={
   review:async()=>({target:'g',command:'c',failed:0,profiles:[{file:'hooks.json',hooks:[{event:'PreToolUse',key:'k',hash:'h',matcher:null}]}]}),
   approve:async()=>{calls.push('approve');return {approved:1,failed:0}},
   revoke:async()=>{calls.push('revoke');return {revoked:2,failed:0,trustLeft:0}},
 }
 const remove=async agent=>{calls.push('remove:'+agent);return [{file:agent+'.json',removed:agent!=='antigravity'}]}
 const clean=async()=>{calls.push('clean');return {deleted:[],kept:[]}}
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,null,null,null,undefined,async()=>[],approval,remove,clean),deactivate},{host:emptyHost()})
 try {
   const review=await worker.request('budget.reviewCodexHooks')
   assert.ok(review.token)
   assert.deepEqual(await worker.request('budget.removeHooks',{}),{removed:2,failed:0,revoked:2,trustLeft:0})
   assert.deepEqual(calls,['revoke','remove:codex','remove:claude','remove:antigravity','clean'])
   await assert.rejects(()=>worker.request('budget.approveCodexHooks',{token:review.token}))
   assert.ok(!calls.includes('approve'))
   calls.length=0
   assert.deepEqual(await worker.request('budget.removeHooks',{agents:['claude']}),{removed:1,failed:0,revoked:0,trustLeft:0})
   assert.deepEqual(calls,['remove:claude','clean'])
   await assert.rejects(()=>worker.request('budget.removeHooks',{agents:['other']}))
 } finally {await worker.deactivate()}
})

test('a hook removal that partly fails still removes the rest and reports what is left',async()=>{
 const calls=[]
 const approval={review:async()=>({profiles:[],failed:0}),revoke:async()=>{calls.push('revoke');throw Error('codexMissing')}}
 const remove=async agent=>{
   calls.push('remove:'+agent)
   if(agent==='claude') throw Error('locked')
   return [{file:agent+'.json',removed:true},{file:agent+'-other.json',removed:false,error:Error('changed')}]
 }
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,null,null,null,undefined,async()=>[],approval,remove,async()=>{throw Error('busy')}),deactivate},{host:emptyHost()})
 try {
   assert.deepEqual(await worker.request('budget.removeHooks'),{removed:2,failed:3,revoked:0,trustLeft:1})
   assert.deepEqual(calls,['revoke','remove:codex','remove:claude','remove:antigravity'])
 } finally {await worker.deactivate()}
})

test('hook status passes the settings file, installation and Codex executable problems to the panel',async()=>{
 const states={
   codex:{state:'ready',installed:true,file:'codex/hooks.json'},
   claude:{state:'missing',installed:true,file:'claude/settings.json'},
 }
 const check=async agent=>{
   if(agent==='antigravity') throw Error('orcaManagedHome')
   return states[agent]
 }
 let reviewError=Error('codexMissing')
 const approval={review:async()=>{if(reviewError) throw reviewError;return {profiles:[{file:'f',hooks:[]}],failed:0}}}
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,null,null,null,undefined,
   async()=>{throw Error('orcaManagedHome')},approval,undefined,undefined,check),deactivate},{host:emptyHost()})
 try {
   assert.deepEqual(await worker.request('budget.hookStatus',{agent:'codex'}),
     {state:'unknown',installed:true,file:'codex/hooks.json',reason:'codexMissing'})
   reviewError=null
   assert.deepEqual(await worker.request('budget.hookStatus',{agent:'codex'}),
     {state:'approval',installed:true,file:'codex/hooks.json'})
   assert.deepEqual(await worker.request('budget.hookStatus',{agent:'claude'}),
     {state:'missing',installed:true,file:'claude/settings.json'})
   assert.deepEqual(await worker.request('budget.hookStatus',{agent:'antigravity'}),{state:'unknown',reason:'orcaManagedHome'})
   assert.deepEqual(await worker.request('budget.installHooks',{agent:'claude'}),{registered:0,failed:1,reason:'orcaManagedHome'})
 } finally {await worker.deactivate()}
})

test('Codex account reads no longer receive the saved manual executable path',async()=>{
 const host=emptyHost({codexPath:'/abs/saved/codex'})
 const reads=[]
 const readAccount=async (...args)=>{reads.push(args);throw Error('codexMissing')}
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,readAccount),deactivate},{host})
 try {
   const snapshot=await worker.request('budget.get')
   assert.equal(snapshot.error,'codexMissing')
   assert.deepEqual(reads,[[]])
 } finally {await worker.deactivate()}
})

test('remaining Codex approvals are reported once, not also as failed settings files',async()=>{
 const approval={review:async()=>({profiles:[],failed:0}),revoke:async()=>({revoked:0,failed:1,trustLeft:2})}
 const remove=async agent=>[{file:agent+'.json',removed:true}]
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,null,null,null,undefined,async()=>[],approval,remove,async()=>({})),deactivate},{host:emptyHost()})
 try {
   assert.deepEqual(await worker.request('budget.removeHooks',{agents:['codex']}),{removed:1,failed:0,revoked:0,trustLeft:2})
 } finally {await worker.deactivate()}
})

test('failed Codex account reads back off exponentially and report an Orca-managed CODEX_HOME',async()=>{
 assert.deepEqual([1,2,3,4,5,6,7].map(accountRetryDelay),[10000,20000,40000,80000,160000,300000,300000])
 let reads=0
 const readAccount=async()=>{reads++;throw Error('orcaManagedHome')}
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,readAccount),deactivate},{host:emptyHost()})
 try {
   const snapshot=await worker.request('budget.get')
   assert.equal(snapshot.error,'orcaManagedHome')
   assert.equal(snapshot.ready,true)
   assert.equal(reads,1)
 } finally {await worker.deactivate()}
})

test('reports only connected agents from Orca accounts.list and enforces per-window limits when customized',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now()
 const reset5h=now+3600000, resetWeek=now+86400000
 const host=mockHost({storage:{language:'en'},results:{
   'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'Work',project:'Work',projectId:'p',hostId:'local',path:cwd}]},
 }})
 const orcaUsage=async()=>({
   connected:['claude'],
   claude:{state:'ok',observedAt:now,windows:[
     {percent:40,minutes:300,reset:reset5h,group:null},
     {percent:10,minutes:10080,reset:resetWeek,group:null},
   ]},
   antigravity:{state:'unavailable',windows:[]},
 })
 const scanTokens=async(_agent,_spaces,window)=>({
   used:{p:window.minutes===300 ? 75 : 50}, total:100, reset:window.reset,
 })
 let policy
 const worker=await mountWorker({default:o=>start(o,async()=>[],async value=>{policy={...value,updated:now}},
   null,scanTokens,orcaUsage),deactivate},{host})
 try {
   const initial=await worker.request('budget.get')
   assert.deepEqual(initial.connectedAgents,['claude'])
   // 기본 모드에서는 주간 한도(5% / 20%)만 적용되므로 5시간 한도(30% / 20%)가 넘어도 차단하지 않습니다.
   assert.equal(initial.projects[0].agents.claude.blocked,false)
   const claudeWindows=initial.projects[0].windows.claude
   assert.equal(claudeWindows.length,2)
   assert.equal(claudeWindows[0].key,'5h')
   assert.equal(claudeWindows[0].enabled,false)
   assert.equal(claudeWindows[0].used,30)
   assert.equal(claudeWindows[1].key,'weekly')
   assert.equal(claudeWindows[1].enabled,true)
   assert.equal(claudeWindows[1].used,5)
   assert.equal(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},now,'claude'),undefined)

   // 세부 한도 설정으로 5시간 한도(25%)를 켜면 즉시 차단되며, 5시간 리셋 시각이 지나면 해제됩니다.
   const custom=await worker.request('budget.windowLimits',{
     id:'p',agent:'claude',custom:true,
     windows:{'5h':{enabled:true,limit:25},weekly:{enabled:false,limit:20}},
   })
   assert.equal(custom.projects[0].customLimits.claude,true)
   assert.equal(custom.projects[0].agents.claude.blocked,true)
   assert.ok(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},now,'claude'))
   assert.equal(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},reset5h,'claude'),undefined)

   // 세부 설정을 끄면 기본 주간 한도 모드로 복귀합니다.
   const reverted=await worker.request('budget.windowLimits',{id:'p',agent:'claude',custom:false})
   assert.equal(reverted.projects[0].customLimits.claude,false)
   assert.equal(reverted.projects[0].agents.claude.blocked,false)
 } finally {await worker.deactivate()}
})

test('uses Orca accounts.list Codex usage without failing when codex is not on PATH',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), resetWeek=now+86400000
 const host=mockHost({storage:{language:'en',codexPath:'/abs/obsolete/codex'},results:{
   'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'Work',project:'Work',projectId:'p',hostId:'local',path:cwd}]},
 }})
 const events=[
   {cwd,at:now-5000,weight:0,reset:resetWeek,percent:50},
   {cwd,at:now-1000,weight:10,reset:resetWeek,percent:68},
 ]
 const orcaUsage=async()=>({
   connected:['codex'],
   codex:{state:'ok',observedAt:now,windows:[{percent:68,minutes:10080,reset:resetWeek,group:null}]},
   claude:{state:'unavailable',windows:[]},
   antigravity:{state:'unavailable',windows:[]},
 })
 let standaloneReads=0
 const missingCodex=async()=>{standaloneReads++;throw Error('codexMissing')}
 const worker=await mountWorker({default:o=>start(o,async()=>events,async()=>{},missingCodex,null,orcaUsage),deactivate},{host})
 try {
   const snapshot=await worker.request('budget.get')
   assert.equal(snapshot.error,'')
   assert.equal(snapshot.account,68)
   assert.equal(snapshot.projects[0].used,18)
   assert.deepEqual(snapshot.connectedAgents,['codex'])
   assert.equal(standaloneReads,0)
 } finally {await worker.deactivate()}
})
