import {test,assert,mockHost,mountWorker} from 'orca/testing'
import path from 'node:path'
import {start,deactivate} from './worker.mjs'
import {reasonFor} from './guard.mjs'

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

test('legacy global pause migrates to independent settings that survive restart and reach native hooks',async()=>{
 const cwd=path.resolve('fixture'), reset=Date.now()+86400000
 const host=mockHost({storage:{language:'en',enabled:false,tokenBudgets:{claude:1000,gemini:1000},
   antigravityWindows:{gemini:{reset,projects:{p:22}}}},results:{
   'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'Work',project:'Work',projectId:'p',hostId:'local',path:cwd}]}
 }})
 let policy
 const module={default:o=>start(o,async()=>[],async value=>{policy={...value,updated:Date.now()}},null,
   async()=>({used:{p:250},reset})),deactivate}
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
 assert.equal(restored.projects[0].agents.claude.tokens,250)
 assert.equal(restored.projects[0].agents.claude.blocked,false)
 assert.equal(restored.projects[0].antigravity.blocked,true)
 await worker.deactivate()
})

test('each AI uses its own project allocation and weekly denominator',async()=>{
 const cwd=path.resolve('fixture')
 const host=mockHost({storage:{language:'ko'},results:{'workspace.readContext':{workspaceId:'w',displayName:'main',branch:'main',terminals:[]},'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'main',projectId:'p',project:'Project',hostId:'local',path:cwd}]}}})
 const worker=await mountWorker({default:o=>start(o,async()=>[],async()=>{},null,async()=>({used:{p:200},reset:Date.now()+100000})),deactivate},{host})
 const data=await worker.request('budget.total',{agent:'claude',total:1000})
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
