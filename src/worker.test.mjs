import {test,assert,mockHost,mountWorker} from 'orca/testing'
import path from 'node:path'
import {start,deactivate,accountRetryDelay} from './worker.mjs'
import {reasonFor} from './guard.mjs'
import {mock} from 'node:test'

test('restarting through account and log failures retains only matching project allocations',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), reset=now+86400000
 const host=mockHost({results:{'workspace.list':{workspaces:[
   {id:'w',kind:'worktree',branch:'main',projectId:'p',name:'Work',hostId:'local',path:cwd},
 ],truncated:false}}})
 let mode='online',percent=36,identity='first',end=reset,worker,policy
 const read=async()=>{
   if(mode==='offline')throw Error('offline')
   const usage={state:'ok',observedAt:now,windows:[{minutes:10080,percent,reset:end}]}
   return {codex:usage,claude:usage,accountKeys:{codex:identity,claude:identity}}
 }
 const scan=async()=>{
   if(mode==='broken')throw Error('logs')
   return mode==='online' ? [{cwd,at:now-2000,reset:end,percent:0,weight:1},{cwd,at:now-1000,reset:end,percent:36,weight:20}] : []
 }
 const scanTokens=async(_a,_s,win)=>mode==='online'?{used:{p:20},total:20,reset:win.reset}:{used:{},total:0,reset:win.reset}
 const module={default:o=>start(o,scan,async v=>{policy=v},null,scanTokens,read),deactivate}
 const boot=async condition=>{
   if(worker)await worker.deactivate()
   mode=condition
   worker=await mountWorker(module,{host})
   const snapshot=await worker.request('budget.get')
   assert.equal(snapshot.ready,true,snapshot.error)
   return snapshot.projects[0]
 }
 try {
   for (const condition of ['online','offline','broken','empty']) {
     const p=await boot(condition)
     assert.equal(p.used,36,condition)
     assert.equal(p.agents.claude.used,36,condition)
     assert.equal(Object.hasOwn(policy.spaces[0],'blocked'),false,condition)
     assert.equal(policy.spaces[0].agents.codex,true,condition)
     assert.equal(policy.spaces[0].agents.claude,true,condition)
   }
   await worker.request('budget.limit',{agent:'codex',id:'p',limit:40})
   await worker.request('budget.toggle',{agent:'claude',value:false})
   await boot('offline')
   assert.equal(policy.spaces[0].agents.codex,false)
   assert.equal(policy.spaces[0].agents.claude,false)
   await worker.request('budget.toggle',{agent:'claude',value:true})
   await worker.request('budget.limit',{agent:'codex',id:'p',limit:20})
   percent=0
   const zero=await boot('empty')
   assert.equal(zero.blocked,false)
   assert.equal(zero.agents.claude.used,0)
   percent=36
   end=reset+3600000
   assert.equal((await boot('online')).blocked,true)
   end=reset+86400000
   const shifted=await boot('empty')
   assert.equal(shifted.blocked,false)
   assert.equal(shifted.agents.claude.blocked,false)
   end=reset
   assert.equal((await boot('online')).blocked,true)
   identity='another'
   const other=await boot('empty')
   assert.equal(other.blocked,false)
   assert.equal(other.agents.claude.blocked,false)
 } finally {if(worker)await worker.deactivate()}
})

test('Claude retains a confirmed block through a failed poll, honors changes and expires it at reset',async()=>{
 const now=Date.now(), reset=now+90000, cwd=path.resolve('fixture')
 const workspace={id:'w',kind:'worktree',branch:'main',name:'Work',projectId:'p',hostId:'local',path:cwd}
 const host=mockHost({results:{'workspace.list':{workspaces:[workspace],truncated:false}}})
 let reads=0, policy
 const readUsage=async()=>{
   if (++reads>1) throw Error('temporary outage')
   return {claude:{state:'ok',observedAt:now,windows:[{minutes:10080,reset,percent:40}]}}
 }
 mock.timers.enable({apis:['Date','setInterval'],now})
 let worker
 try {
   worker=await mountWorker({default:o=>start(o,async()=>[],async value=>{policy=value},null,
     async()=>({used:{p:100},total:100,reset}),readUsage),deactivate},{host})
   const blocked=async()=> (await worker.request('budget.get')).projects[0].agents.claude.blocked
   assert.equal(await blocked(),true)
   mock.timers.tick(31000)
   assert.equal(await blocked(),true)
   assert.equal(reads,2)
   assert.equal(policy.spaces[0].resets.claude,reset)
   const toggle=value=>worker.request('budget.toggle',{agent:'claude',value})
   await toggle(false)
   assert.equal(await blocked(),false)
   await toggle(true)
   assert.equal(await blocked(),true)
   mock.timers.tick(60000)
   assert.equal(await blocked(),false)
   assert.equal(policy.spaces[0].resets.claude,0)
 } finally {if(worker) await worker.deactivate(); mock.timers.reset()}
})

test('Claude log failures retain the last matched split only until recovery or reset',async()=>{
 const now=Date.now(),cwd=path.resolve('fixture'),reset=now+90000
 const workspace={id:'w',kind:'worktree',branch:'main',name:'Work',projectId:'p',hostId:'local',path:cwd}
 const host=mockHost({results:{'workspace.list':{workspaces:[workspace],truncated:false}}})
 let percent=50, end=reset, failure=false, policy, worker
 const read=async()=>({claude:{state:'ok',observedAt:Date.now(),windows:[
   {minutes:10080,reset:end,percent},{minutes:300,reset,percent:10},
 ]}})
 const scan=async(_agent,_spaces,win)=>{
   if(failure && win.minutes===10080)throw Error('offline')
   return {used:{p:50},total:100,reset:win.reset}
 }
 mock.timers.enable({apis:['Date','setInterval'],now})
 try {
   worker=await mountWorker({default:o=>start(o,async()=>[],async value=>{policy=value},null,scan,read),deactivate},{host})
   const project=async()=> (await worker.request('budget.get')).projects[0]
   assert.equal((await project()).agents.claude.used,25)
   failure=true
   percent=10
   mock.timers.tick(31000)
   const stale=await project()
   assert.deepEqual(stale.agents.claude,{used:25,limit:20,reset,blocked:true,error:'logs'})
   assert.equal(stale.windows.claude.find(w=>w.key==='5h').used,5)
   assert.equal(policy.spaces[0].agents.claude,true)
   await worker.request('budget.limit',{agent:'claude',id:'p',limit:30})
   assert.equal(policy.spaces[0].agents.claude,false)
   await worker.request('budget.limit',{agent:'claude',id:'p',limit:20})
   assert.equal(policy.spaces[0].agents.claude,true)
   failure=false
   mock.timers.tick(5000)
   assert.deepEqual((await project()).agents.claude,{used:5,limit:20,reset,blocked:false,error:''})
   failure=true
   end=reset+86400000
   mock.timers.tick(31000)
   assert.equal((await project()).agents.claude.used,null)
   assert.equal(policy.spaces[0].agents.claude,false)
 } finally {if(worker)await worker.deactivate();mock.timers.reset()}
})

test('Antigravity reports weekly usage separately from a larger 5-hour window',async()=>{
 const at=Date.now(), reset=at+86400000
 const workspace={id:'w',kind:'worktree',branch:'main',name:'Work',projectId:'p',hostId:'local',path:path.resolve('fixture')}
 const host=mockHost({storage:{antigravityWindows:{
   gemini:{at,reset,percent:40,minutes:10080,projects:{p:4}},
   'gemini:5h':{at,reset:at+3600000,percent:60,minutes:300,projects:{p:30}},
 }},results:{'workspace.list':{workspaces:[workspace],truncated:false}}})
 const worker=await mountWorker({default:o=>start(o,async()=>[]),deactivate},{host})
 try {
   const project=(await worker.request('budget.get')).projects[0]
   assert.deepEqual(project.antigravity,{used:4,limit:20,blocked:false,reset})
   assert.equal(project.windows.antigravity.find(w=>w.minutes===300).used,30)
 } finally {await worker.deactivate()}
})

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
 const install=async agent=>{calls.push('install:'+agent);return [{file:agent+'.json',changed:true}]}
 const worker=await mountWorker({default:o=>start(o,async()=>[],undefined,null,null,null,undefined,install,approval,remove,clean),deactivate},{host:emptyHost()})
 try {
   assert.deepEqual(await worker.request('budget.installHooks',{agent:'codex'}),{registered:1,failed:0})
   assert.deepEqual(calls.splice(0),['install:codex'])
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
 const host=mockHost({storage:{language:'en',accountWindow:{reset:now-1,percent:45,at:now-60000}},results:{
   'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'Work',project:'Work',projectId:'p',hostId:'local',path:cwd}]},
   'terminal.list':{terminals:[{id:'terminal-w'}],truncated:false},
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
   assert.match(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},now,'claude'),/5-hour limit/)
   assert.match(reasonFor({...policy,language:'ko'},cwd,{ORCA_TERMINAL_HANDLE:'t'},now,'claude'),/5시간 한도/)
   for (const [hook, args] of [
     ['agent.launch.before',{workspaceId:'w',workspaceKind:'worktree',command:'claude',env:{}}],
     ['agent.prompt.before',{terminalId:'terminal-w',prompt:'fixture',inputKind:'orchestration'}],
     ['agent.tool.before',{workspaceId:'w',tool:'fixture',input:{}}],
   ]) assert.match(JSON.stringify(await worker.hooks.fire(hook,{agent:'claude',...args})),/5-hour limit/)
   assert.equal(reasonFor(policy,cwd,{ORCA_TERMINAL_HANDLE:'t'},reset5h,'claude'),undefined)
   const partial=await worker.request('budget.windowLimits',{id:'p',agent:'claude',custom:true,
     windows:{weekly:{enabled:true,limit:50}}})
   const short=partial.projects[0].windows.claude.find(w=>w.key==='5h')
   assert.equal(short.limit,25)
   assert.equal(short.blocked,true)

   // 세부 설정을 끄면 기본 주간 한도 모드로 복귀합니다.
   const reverted=await worker.request('budget.windowLimits',{id:'p',agent:'claude',custom:false})
   assert.equal(reverted.projects[0].customLimits.claude,false)
   assert.equal(reverted.projects[0].agents.claude.blocked,false)
   assert.equal(reverted.projects[0].windows.claude.find(w=>w.key==='5h').enabled,false)
 } finally {await worker.deactivate()}
})

test('uses Orca accounts.list Codex usage without failing when codex is not on PATH',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), resetWeek=now+86400000
 const host=mockHost({storage:{language:'en',codexPath:'/abs/obsolete/codex'},results:{
   'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'Work',project:'Work',projectId:'p',hostId:'local',path:cwd}]},
 }})
 const events=[
   {cwd,at:now-5000,weight:0,reset:resetWeek,percent:50},
   {cwd,at:now-1000,weight:10,reset:0,percent:null},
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
   const capped=await worker.request('budget.limit',{id:'p',agent:'codex',limit:15})
   assert.equal(capped.projects[0].blocked,true)
   assert.deepEqual(snapshot.connectedAgents,['codex'])
   assert.equal(standaloneReads,0)
 } finally {await worker.deactivate()}
})

test('a newer session reading updates the account, project and enforcement in the same Codex window',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), reset=now+86400000
 const host=mockHost({results:{'workspace.list':{truncated:false,workspaces:[
   {id:'w',kind:'worktree',branch:'main',name:'Work',projectId:'p',hostId:'local',path:cwd},
 ]}}})
 const events=[
   {cwd,at:now-65000,weight:10,reset,percent:90},
   {cwd,at:now-2000,weight:10,reset:reset+86400000,percent:80},
   {cwd,at:now-1000,weight:10,reset,percent:40},
   {cwd,at:now+60000,weight:10,reset,percent:70},
 ]
 const readUsage=async()=>({connected:['codex'],codex:{state:'ok',observedAt:now-60000,
   windows:[{minutes:10080,reset,percent:10}]}})
 const worker=await mountWorker({default:o=>start(o,async()=>events,async()=>{},null,null,readUsage),deactivate},{host})
 try {
   const snapshot=await worker.request('budget.get')
   assert.equal(snapshot.account,40)
   assert.equal(snapshot.accountUsage.codex.windows[0].percent,40)
   assert.equal(snapshot.projects[0].used,30)
   assert.equal(snapshot.projects[0].blocked,true)
 } finally {await worker.deactivate()}
})

test('Codex connection requires a current source even while the cached budget is still valid',async()=>{
 const now=Date.now(), cached={reset:now+86400000,percent:42,at:now-60000,minutes:10080}
 const host=mockHost({storage:{accountWindows:{weekly:cached}},results:{
   'workspace.list':{truncated:false,workspaces:[]},
 }})
 let reachable=false
 mock.timers.enable({apis:['Date','setInterval'],now})
 let worker
 try {
   worker=await mountWorker({default:o=>start(o,async()=>[],async()=>{},async()=>{
     if (!reachable) throw Error('codexMissing')
     return {...cached,at:Date.now()}
   },null,async()=>({connected:['claude']})),deactivate},{host})
   const connected=async()=>(await worker.request('budget.get')).connectedAgents
   assert.deepEqual(await connected(),['claude'])
   reachable=true
   mock.timers.tick(11000)
   assert.deepEqual(await connected(),['codex','claude'])
   reachable=false
   mock.timers.tick(61000)
   assert.deepEqual(await connected(),['claude'])
 } finally {if(worker) await worker.deactivate(); mock.timers.reset()}
})
