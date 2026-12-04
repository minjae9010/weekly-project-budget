import {test,assert,mockHost,mountWorker} from 'orca/testing'
import path from 'node:path'
import {start,deactivate} from './worker.mjs'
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

test('lowering the cap stops only the managed terminal and blocks relaunch',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), reset=now+86400000
 const events=[41,54].map((percent,i)=>({cwd,weight:10,reset,percent,at:now-5+i}))
 const host=mockHost({storage:{language:'ko',managed:{owned:'p'}},results:{'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'main',projectId:'p',project:'Project',hostId:'local',path:cwd}]},'terminal.close':{closed:true}}})
 const worker=await mountWorker({default:orca=>start(orca,async()=>events),deactivate},{host})
 const snapshot=await worker.request('budget.limit',{id:'p',limit:10})
 assert.equal(snapshot.projects[0].blocked,true)
 assert.deepEqual(host.callsOf('terminal.close'),[{terminalId:'owned'}])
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
