import {test,assert,mockHost,mountWorker} from 'orca/testing'
import path from 'node:path'
import {start,deactivate} from './worker.mjs'

test('lowering the cap stops only the managed terminal and blocks relaunch',async()=>{
 const cwd=path.resolve('fixture'), now=Date.now(), reset=now+86400000
 const events=[41,54].map((percent,i)=>({cwd,weight:10,reset,percent,at:now-5+i}))
 const host=mockHost({storage:{managed:{owned:'p'}},results:{'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'main',projectId:'p',project:'Project',hostId:'local',path:cwd}]},'terminal.close':{closed:true}}})
 const worker=await mountWorker({default:orca=>start(orca,async()=>events),deactivate},{host})
 const snapshot=await worker.request('budget.limit',{id:'p',limit:10})
 assert.equal(snapshot.projects[0].blocked,true)
 assert.deepEqual(host.callsOf('terminal.close'),[{terminalId:'owned'}])
 const launch={workspaceId:'w',workspaceKind:'worktree',agent:'codex',command:'codex',env:{}}
 const deniedLaunch=await worker.hooks.fire('agent.launch.before',launch)
 assert.ok(JSON.stringify(deniedLaunch).includes('한도'))
 const off=await worker.request('budget.toggle',{value:false})
 assert.equal(off.projects[0].blocked,false)
 assert.equal(host.data().storage.enabled,false)
 const allowed=await worker.hooks.fire('agent.launch.before',launch)
 assert.equal(JSON.stringify(allowed).includes('한도'),false)
 const on=await worker.request('budget.toggle',{value:true})
 assert.equal(on.projects[0].blocked,true)
 await worker.deactivate()
})

test('each AI uses its own project allocation and weekly denominator',async()=>{
 const cwd=path.resolve('fixture')
 const host=mockHost({results:{'workspace.list':{truncated:false,workspaces:[{id:'w',kind:'worktree',branch:'main',name:'main',projectId:'p',project:'Project',hostId:'local',path:cwd}]}}})
 const worker=await mountWorker({default:o=>start(o,async()=>[],async()=>{},null,async a=>({used:{p:a==='claude'?200:10},reset:Date.now()+100000})),deactivate},{host})
 await worker.request('budget.total',{agent:'claude',total:1000})
 const data=await worker.request('budget.total',{agent:'gemini',total:1000})
 assert.equal(data.projects[0].agents.claude.blocked,true)
 assert.equal(data.projects[0].agents.gemini.blocked,false)
 const launch=agent=>worker.hooks.fire('agent.launch.before',{workspaceId:'w',workspaceKind:'worktree',agent,command:agent,env:{}})
 assert.ok(JSON.stringify(await launch('claude')).includes('한도'))
 const raw=await worker.hooks.fire('agent.launch.before',{workspaceId:'p::'+cwd,workspaceKind:'worktree',agent:'claude',command:'claude',env:{}})
 assert.ok(JSON.stringify(raw).includes('한도'))
 assert.equal(JSON.stringify(await launch('gemini')).includes('한도'),false)
 const relaxed=await worker.request('budget.limit',{id:'p',agent:'claude',limit:30})
 assert.equal(relaxed.projects[0].agents.claude.blocked,false)
 await worker.deactivate()
})
