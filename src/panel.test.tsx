import {test,assert,mount,mockHost} from 'orca/testing'
import * as panel from './panel'
import type { Budget } from './protocol'

type HookState='missing'|'approval'|'ready'|'unknown'
test('window details use the selected display mode and disabling every rule shows tracking only',async()=>{
 const reset=Date.now()+86400000
 const weekly={key:'weekly',group:null,minutes:10080,reset,limit:20,used:6,enabled:true,blocked:false}
 const short={...weekly,key:'5h',minutes:300,used:3,enabled:false}
 const budget:Budget={enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',reset,account:40,
   projects:[{id:'p',name:'Project',used:6,limit:20,blocked:false,customLimits:{codex:true},windows:{codex:[weekly,short]}}]}
 const host=mockHost({requests:{'budget.focus':()=>({id:'p'}),'budget.get':()=>budget,'budget.hookStatus':()=>({state:'ready'})}})
 const view=await mount(panel,{locale:'ko-KR',persisted:{plugin:{accountDisplayMode:'remaining'}},host})
 try {
   assert.equal(view.find({type:'Heading'})?.text,'14%')
   assert.ok(view.find({text:'14% 남음 / 20%'}))
   assert.ok(view.find({text:/3% 사용/}))
   weekly.used=24
   await view.post('budget.changed',structuredClone(budget))
   assert.ok(view.find({text:'0% 남음 / 20%'}))
   weekly.enabled=false
   budget.projects[0].used=24
   await view.post('budget.changed',structuredClone(budget))
   assert.ok(view.find({role:'status',text:'집계만 켜짐'}),view.findAll({type:'Badge'}).map(b=>b.text).join(', '))
   assert.ok(!view.find({role:'status',text:'한도 도달'}))
 } finally {await view.unmount()}
})
const emptyBudget=(enabled=false):Budget=>({enabledAgents:{codex:enabled,claude:enabled,antigravity:enabled},
  ready:true,error:'',reset:0,account:null,projects:[]})

test('ready hooks need no click and hide every registration and approval control',async()=>{
 const calls:string[]=[]
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':({agent})=>{calls.push(agent);return {state:'ready'}},
   'budget.installHooks':()=>{throw Error('must not register')},
 }})})
 for(const agent of ['codex','claude','antigravity']){
   await view.select({label:'Project Budget tabs'},agent)
   assert.ok(view.find({text:'Hooks connected'}),agent)
   assert.ok(view.find({text:'Directly typed prompts are blocked at the limit.'}),agent)
   assert.ok(!view.find({text:'Register chat blocking hooks'}),agent)
   assert.ok(!view.find({text:'Review Codex hooks'}),agent)
   assert.ok(!view.find({label:/not registered|need approval|Could not check/}),agent)
 }
 assert.deepEqual(calls,['codex','codex','claude','antigravity'])
 await view.unmount()
})

test('a missing hook shows a top banner, registers only on press and re-checks afterwards',async()=>{
 const calls:string[]=[]
 const states:Record<string,HookState>={codex:'ready',claude:'missing',antigravity:'missing'}
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(false),
   'budget.hookStatus':({agent})=>{calls.push('status:'+agent);return {state:states[agent]}},
   'budget.installHooks':({agent})=>{calls.push('register:'+agent);states[agent]='ready';return {registered:2,failed:0}},
 }})})
 await view.select({label:'Project Budget tabs'},'claude')
 assert.ok(view.find({label:'Chat blocking hooks not registered'}))
 assert.ok(view.find({text:/reopen open chats or terminals/}))
 assert.deepEqual(calls,['status:codex','status:claude'])
 await view.press({text:'Register chat blocking hooks'})
 assert.deepEqual(calls,['status:codex','status:claude','register:claude','status:claude'])
 assert.ok(!view.find({text:'Register chat blocking hooks'}))
 assert.ok(!view.find({type:'Callout'}))
 assert.ok(view.find({text:'Hooks connected'}))
 await view.select({label:'Project Budget tabs'},'antigravity')
 assert.ok(view.find({label:'Chat blocking hooks not registered'}))
 await view.unmount()
})

test('a registration whose check still fails keeps the banner and says so',async()=>{
 const view=await mount(panel,{locale:'en-US',persisted:{plugin:{selectedAgent:'antigravity'}},host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>({state:'missing'}),
   'budget.installHooks':()=>({registered:0,failed:1}),
 }})})
 await view.press({text:'Register chat blocking hooks'})
 assert.ok(view.find({text:/Some local hook settings could not be updated/}))
 assert.ok(view.find({text:'Register chat blocking hooks'}))
 await view.unmount()
})

test('Codex approval only writes after the user reviews and confirms the shown hooks',async()=>{
 const calls:string[]=[]
 let state:HookState='missing'
 const file='sample/.codex/hooks.json'
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>{calls.push('status');return {state}},
   'budget.installHooks':()=>{calls.push('register');state='approval';return {registered:1,failed:0}},
   'budget.reviewCodexHooks':()=>{calls.push('review');return {token:'reviewed',target:'sample/guard.mjs',command:'node sample/guard.mjs',
     failed:0,profiles:[{file,hooks:[{event:'UserPromptSubmit',matcher:null},{event:'PreToolUse',matcher:null},{event:'Stop',matcher:null}]}]}},
   'budget.approveCodexHooks':({token})=>{calls.push(token);state='ready';return {approved:1,failed:0}},
 }})})
 assert.ok(!view.find({text:'Approve shown hooks'}))
 await view.press({text:'Register chat blocking hooks'})
 assert.deepEqual(calls,['status','register','status','review'])
 assert.ok(view.find({label:'Hooks need approval'}))
 assert.ok(view.find({text:file}))
 assert.ok(view.find({text:'UserPromptSubmit, PreToolUse, Stop'}))
 assert.ok(view.find({text:'node sample/guard.mjs'}))
 await view.press({text:'Approve shown hooks'})
 assert.deepEqual(calls,['status','register','status','review','reviewed','status'])
 assert.ok(!view.find({label:'Hooks need approval'}))
 assert.ok(!view.find({text:'Approve shown hooks'}))
 assert.ok(view.find({text:'Hooks connected'}))
 await view.unmount()
})

test('Codex already awaiting approval asks for an explicit review before approving',async()=>{
 const calls:string[]=[]
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>({state:'approval'}),
   'budget.reviewCodexHooks':()=>{calls.push('review');return {token:'t',target:'g',command:'c',failed:0,
     profiles:[{file:'f',hooks:[{event:'PreToolUse',matcher:null}]}]}},
   'budget.approveCodexHooks':()=>{calls.push('approve');return {approved:1,failed:0}},
 }})})
 assert.ok(view.find({label:'Hooks need approval'}))
 assert.ok(!view.find({text:'Approve shown hooks'}))
 assert.ok(!view.find({text:'Register chat blocking hooks'}))
 await view.press({text:'Review Codex hooks'})
 assert.deepEqual(calls,['review'])
 assert.ok(view.find({text:'Approve shown hooks'}))
 await view.unmount()
})

test('approving in /hooks elsewhere leaves nothing to review, so the banner re-checks and goes away',async()=>{
 const calls:string[]=[]
 let state:HookState='approval'
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>{calls.push('status');return {state}},
   'budget.reviewCodexHooks':()=>{calls.push('review');return {token:null,target:'g',command:'c',failed:0,profiles:[]}},
 }})})
 assert.ok(view.find({label:'Hooks need approval'}))
 state='ready' // approved in a Codex terminal's /hooks
 await view.press({text:'Review Codex hooks'})
 assert.deepEqual(calls,['status','review','status'])
 assert.ok(!view.find({label:'Hooks need approval'}))
 assert.ok(view.find({text:'Hooks connected'}))
 await view.unmount()
})

test('an empty review that still reports approval keeps the explicit review path',async()=>{
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>({state:'approval'}),
   'budget.reviewCodexHooks':()=>({token:null,target:'g',command:'c',failed:0,profiles:[]}),
 }})})
 await view.press({text:'Review Codex hooks'})
 assert.ok(view.find({label:'Hooks need approval'}))
 assert.ok(view.find({text:/No Project Budget hooks are awaiting approval/}))
 assert.ok(!view.find({text:'Approve shown hooks'}))
 await view.unmount()
})

test('an unknown hook state offers a retry',async()=>{
 let attempts=0
 const view=await mount(panel,{locale:'ko-KR',persisted:{plugin:{selectedAgent:'claude'}},host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>{attempts++;if(attempts===1)throw Error('boom');return {state:'ready'}},
 }})})
 assert.ok(view.find({label:'훅 상태를 확인하지 못했습니다'}))
 await view.press({text:'다시 확인'})
 assert.equal(attempts,2)
 assert.ok(!view.find({label:'훅 상태를 확인하지 못했습니다'}))
 assert.deepEqual(view.errors,[])
 await view.unmount()
})

test('entering a tab re-checks its hooks, so setup done elsewhere needs no click',async()=>{
 const states:Record<string,HookState>={codex:'missing',claude:'missing',antigravity:'ready'}
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':({agent})=>({state:states[agent]}),
 }})})
 assert.ok(view.find({label:'Chat blocking hooks not registered'}))
 await view.select({label:'Project Budget tabs'},'antigravity')
 assert.ok(!view.find({label:'Chat blocking hooks not registered'}))
 // Registered from a terminal with setup-hooks.mjs while another tab was open.
 states.codex='ready'
 await view.select({label:'Project Budget tabs'},'codex')
 assert.ok(!view.find({label:'Chat blocking hooks not registered'}))
 assert.ok(view.find({text:'Hooks connected'}))
 await view.select({label:'Project Budget tabs'},'claude')
 assert.ok(view.find({label:'Chat blocking hooks not registered'}))
 await view.unmount()
})

test('shows the project limit',async()=>{
 const budget={enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',account:33,reset:Date.now()+50000,projects:[{id:'b',name:'Beta',workspaceIds:['w-b'],used:3,limit:35,blocked:false},{id:'a',name:'Alpha',workspaceIds:['w-a'],used:21,limit:20,blocked:true}]}
 const context={workspaceId:'w-a',displayName:'main',branch:'main',terminals:[]}
 let active:string|null='a'
 const view=await mount(panel,{locale:'ko-KR',host:mockHost({requests:{'budget.get':()=>budget,'budget.focus':()=>({id:active})}})})
 assert.equal(view.find({role:'status'})?.text,'한도 도달')
 assert.ok(!view.find({text:'Codex 시작'}))
 assert.ok(!view.find({label:'워크스페이스'}))
 await view.toggle({label:'예산 설정'})
 await view.type({label:'프로젝트 배분율 (%)'},'15',{replace:true})
 active='b'
 await view.emit('workspace.changed',{context:{...context,workspaceId:undefined}})
 assert.equal(view.find({label:'프로젝트'})?.props.value,'b')
 await view.toggle({label:'예산 설정'})
 assert.equal(view.find({label:'프로젝트 배분율 (%)'})?.props.value,'35')
 assert.ok(view.find({text:'3%'}))
 active=null
 await view.emit('workspace.changed',{context:null})
 assert.ok(!view.find({label:'프로젝트 배분율 (%)'}))
 assert.deepEqual(view.errors,[])
 await view.unmount()
})

test('Antigravity settings are saved for the selected project',async()=>{
 const budget={enabledAgents:{codex:false,claude:false,antigravity:true},ready:true,error:'',account:33,reset:0,
   projects:[{id:'p',name:'Alpha',used:0,limit:20,blocked:false,antigravity:{used:4.7,limit:20,blocked:false}}]}
 let saved
 const view=await mount(panel,{host:mockHost({requests:{'budget.get':()=>budget,'budget.focus':()=>({id:'p'}),'budget.limit':input=>{saved=input;return budget},'budget.toggle':input=>{
   assert.deepEqual(input,{agent:'antigravity',value:false})
   return {...budget,enabledAgents:{...budget.enabledAgents,antigravity:false}}
 }}})})
 await view.select({label:'Project Budget tabs'},'antigravity')
 assert.ok(view.find({text:'4.7%'}))
 assert.ok(!view.find({type:'Card'})?.text.includes('tokens'))
 assert.equal(view.find({label:'Share of project limit used'})?.props.value,23.5)
 await view.toggle({label:'Budget settings'})
 await view.type({label:'Project share (%)'},'35',{replace:true})
 await view.press({text:'Save share'})
 assert.deepEqual(saved,{agent:'antigravity',id:'p',limit:35})
 await view.toggle({label:'Enforce Antigravity limits'})
 assert.ok(view.find({text:'Tracking only'}))
 await view.select({label:'Project Budget tabs'},'claude')
 assert.equal(view.find({label:'Enforce Claude Code limits'})?.props.checked,false)
 await view.unmount()
})

test('Claude can set a percentage before the weekly reading',async()=>{
 const budget={enabledAgents:{codex:false,claude:false,antigravity:false},ready:true,error:'',account:null,reset:0,budgets:{},projects:[
   {id:'p',name:'Alpha',used:0,limit:20,blocked:false,agents:{claude:{used:null,reset:Date.now()+10000,limit:20,blocked:false,error:''}}}]}
 const view=await mount(panel,{locale:'fr-FR',host:mockHost({requests:{
   'budget.focus':()=>({id:'p'}),'budget.get':()=>budget}})})
 assert.ok(!view.find({label:'Share of project limit used'}))
 await view.select({label:'Project Budget tabs'},'claude')
 assert.ok(view.find({text:'Awaiting data'}))
 await view.toggle({label:'Budget settings'})
 assert.ok(!view.find({label:'Weekly tokens across all projects'}))
 await view.type({label:'Project share (%)'},'101',{replace:true})
 assert.ok(view.find({text:'Enter a whole number from 1 to 100.'}))
 assert.equal(view.find({text:'Save share'})?.props.disabled,true)
 await view.unmount()
})

test('Claude uses one weekly percentage base for project, remaining and combined usage',async()=>{
 const reset = Date.now()+86400000
 const usage = (used:number) => ({used,reset,limit:20,blocked:used>=20,error:''})
 const project = (id:string,claude:number) => ({id,name:id,used:0,limit:20,blocked:false,
   agents:{claude:usage(claude)}})
 const budget = {enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',account:90,reset,
   projects:[project('a',4.7),project('b',5.3)]}
 const view = await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.get':()=>budget,'budget.focus':()=>({id:'a'})}})})
 await view.select({label:'Project Budget tabs'},'claude')
 assert.equal(view.find({type:'Heading'})?.text,'4.7%')
 const items = view.find({type:'KeyValue'})?.props.items as {label:string;value:string}[]
 assert.deepEqual(items.slice(0,3),[
   {label:'Project limit',value:'20%'},{label:'Remaining',value:'15.3%'},{label:'All local projects',value:'10%'},
 ])
 assert.equal(view.find({label:'Share of project limit used'})?.props.value,23.5)
 await view.unmount()
})

test('saving a Claude percentage updates the project limit and Antigravity distinguishes a known account from project usage',async()=>{
 const reset=Date.now()+86400000
 const budget:Budget={enabledAgents:{codex:false,claude:true,antigravity:true},ready:true,error:'',reset,account:null,
   projects:[{id:'p',name:'Alpha',limit:20,used:0,blocked:false,agents:{claude:{used:2,reset,limit:20,blocked:false,error:''}},
     antigravity:{used:null,limit:20,blocked:false}}],accountUsage:{antigravity:{state:'ok',windows:[{minutes:10080,percent:64,reset,group:'Gemini'}]}}}
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:'p'}),'budget.get':()=>budget,
   'budget.limit':({agent,limit,id})=>{
     assert.equal(agent,'claude');assert.equal(id,'p')
     budget.projects[0].agents!.claude!.limit=limit
     return budget
   }
 }})})
 await view.select({label:'Project Budget tabs'},'claude')
 await view.toggle({label:'Budget settings'})
 await view.type({label:'Project share (%)'},'101%',{replace:true})
 assert.equal(view.find({text:'Save share'})?.props.disabled,true)
 await view.type({label:'Project share (%)'},'35%',{replace:true})
 await view.press({text:'Save share'})
 assert.equal(budget.projects[0].agents!.claude!.limit,35)
 assert.ok(view.find({text:'2%'}))
 await view.select({label:'Project Budget tabs'},'antigravity')
 assert.ok(view.find({text:'No project allocation yet'}))
 assert.ok(view.find({text:'64% used'}))
 await view.unmount()
})

test('Antigravity shows Orca quota without a project and Claude shows pending', async () => {
 const budget:Budget={enabledAgents:{codex:true,claude:true,antigravity:false},ready:true,error:'',reset:0,account:null,
   projects:[],accountUsage:{claude:{state:'pending',windows:[]},antigravity:{state:'ok',
     windows:[{percent:65,minutes:10080,reset:null,group:'Gemini Models'}]}}}
 const view = await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.get':()=>budget,'budget.focus':()=>({id:null}),
 }})})
 await view.select({label:'Project Budget tabs'},'antigravity')
 assert.equal(view.find({label:'Gemini Models · Weekly limit'})?.props.value,65)
 assert.ok(view.find({text:'65% used'}))
 assert.ok(view.find({text:/Remaining 35%/}))
 assert.ok(view.find({label:'Enforce Antigravity limits'}))
 await view.select({label:'Project Budget tabs'},'claude')
 assert.ok(view.find({text:'Waiting for Orca to report account usage.'}))
 assert.ok(view.find({label:'Enforce Claude Code limits'}))
 await view.unmount()
})

test('every agent shows the same sections in the same order',async()=>{
 const reset=Date.now()+86400000
 const budget:Budget={enabledAgents:{codex:false,claude:true,antigravity:true},ready:true,error:'',reset,account:40,
   accountUsage:{claude:{state:'ok',windows:[{percent:10,minutes:10080,reset,group:null}]},
     antigravity:{state:'ok',windows:[{percent:65,minutes:10080,reset,group:'Gemini'},{percent:5,minutes:10080,reset:reset+1,group:'Claude'}]}},
   projects:[{id:'p',name:'P',used:25,limit:20,blocked:false,agents:{claude:{used:10,reset,limit:20,blocked:false,error:''}},
     antigravity:{used:4,limit:20,blocked:false,reset:reset+86400000}}]}
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{'budget.get':()=>budget,'budget.focus':()=>({id:'p'})}})})
 assert.equal(view.find({role:'status'})?.text,'Over limit · not blocking')
 for(const agent of ['codex','claude','antigravity']){
   await view.select({label:'Project Budget tabs'},agent)
   const cards=view.findAll({type:'Card'})
   assert.equal(cards.length,2,agent)
   assert.equal(cards[1].props.title,'Account usage',agent)
   const items=view.find({type:'KeyValue'})?.props.items as {label:string}[]
   const projectReset=items.find(item=>item.label==='Resets') as {value:string}|undefined
   assert.ok(projectReset,agent)
   if(agent==='antigravity') assert.equal(projectReset?.value,new Date(reset+86400000).toLocaleString('en-US',
     {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))
   assert.ok(view.find({label:'Budget settings'}),agent)
   await view.toggle({label:'Budget settings'})
   assert.ok(view.find({label:'Project share (%)'}),agent)
   assert.ok(!view.find({label:'Usage display'}),agent)
   assert.ok(!view.find({label:'Codex executable (optional)'}),agent)
   assert.ok(!view.find({text:'Remove all Project Budget hooks'}),agent)
   await view.toggle({label:'Budget settings'})
 }
 await view.unmount()
})

test('installed hooks can be removed from the agent tab after an inline confirmation',async()=>{
 const calls:string[]=[]
 let state:{state:HookState;installed:boolean;file:string}={state:'ready',installed:true,file:'home/.claude/settings.json'}
 const view=await mount(panel,{locale:'en-US',persisted:{plugin:{selectedAgent:'claude'}},host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':({agent})=>{calls.push('status:'+agent);return state},
   'budget.removeHooks':input=>{
     calls.push('remove:'+JSON.stringify(input))
     state={state:'missing',installed:false,file:'home/.claude/settings.json'}
     return {removed:1,failed:0,revoked:0,trustLeft:0}
   },
 }})})
 assert.ok(view.find({text:'Hooks connected'}))
 await view.press({text:'Remove hooks'})
 assert.ok(view.find({text:/Remove the Project Budget hooks from home\/\.claude\/settings\.json\?/}))
 await view.press({text:'Cancel'})
 assert.ok(!view.find({text:'Remove'}))
 assert.deepEqual(calls,['status:claude'])
 await view.press({text:'Remove hooks'})
 await view.press({text:'Remove'})
 assert.deepEqual(calls,['status:claude','remove:{"agents":["claude"]}','status:claude'])
 assert.ok(view.find({text:'Removed Project Budget hooks from 1 settings file(s).'}))
 assert.ok(view.find({label:'Chat blocking hooks not registered'}))
 assert.ok(view.find({text:'Settings file: home/.claude/settings.json'}))
 assert.ok(!view.find({text:'Remove hooks'}))
 await view.unmount()
})

test('a partial hook removal is reported as a warning instead of success',async()=>{
 const view=await mount(panel,{locale:'ko-KR',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>({state:'unknown',installed:true,file:'f'}),
   'budget.removeHooks':()=>({removed:1,failed:1,revoked:0,trustLeft:2}),
 }})})
 await view.press({text:'훅 제거'})
 await view.press({text:'제거'})
 assert.ok(view.find({text:/일부 훅 설정을 수정하지 못했습니다/}))
 assert.ok(view.find({text:/Codex 훅 승인 기록 2개를 지우지 못했습니다/}))
 assert.notEqual(view.find({text:/설정 파일 1개에서/})?.props.tone,'success')
 assert.ok(view.find({label:'훅 상태를 확인하지 못했습니다'}))
 await view.unmount()
})

test('hook problems with the Codex executable or an Orca-managed home explain what to do',async()=>{
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':({agent})=>agent==='codex' ? {state:'unknown',installed:false,file:'f',reason:'codexMissing'}
     : {state:'missing',installed:false,file:null,reason:'orcaManagedHome'},
 }})})
 assert.ok(view.find({text:'Codex CLI not found. Add it to PATH or review hooks with /hooks in the matching Codex session.'}))
 assert.ok(!view.find({text:'Remove hooks'}))
 await view.select({label:'Project Budget tabs'},'claude')
 assert.ok(view.find({text:/Project Budget does not change Orca-managed profiles/}))
 assert.ok(!view.find({text:'Register chat blocking hooks'}))
 await view.unmount()
})

test('the Settings tab offers account display and hook cleanup without any path inputs',async()=>{
 const calls:string[]=[]
 const view=await mount(panel,{locale:'en-US',persisted:{plugin:{selectedAgent:'claude'}},host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>({...emptyBudget(true),connectedAgents:['claude']}),
   'budget.hookStatus':({agent})=>{calls.push('status:'+agent);return {state:'missing',installed:false,file:null}},
   'budget.removeHooks':input=>{calls.push('remove:'+JSON.stringify(input));return {removed:0,failed:0,revoked:0,trustLeft:0}},
 }})})
 await view.select({label:'Project Budget tabs'},'settings')
 assert.ok(view.find({label:'Usage display'}))
 assert.ok(!view.find({type:'Input'}))
 assert.ok(!view.find({label:'Enforce Claude Code limits'}))
 calls.length=0
 await view.press({text:'Remove all Project Budget hooks'})
 assert.ok(view.find({text:/Remove the Project Budget hooks for every agent\?/}))
 await view.press({text:'Remove'})
 assert.deepEqual(calls.slice(0,1),['remove:{}'])
 assert.deepEqual(calls.slice(1).sort(),['status:antigravity','status:claude','status:codex'])
 assert.ok(view.find({text:'No Project Budget hooks were left to remove.'}))
 assert.deepEqual(view.errors,[])
 await view.unmount()
})

test('the Settings tab keeps global edits when the focused workspace changes',async()=>{
 let focused='a'
 const project={name:'Project',used:0,limit:20,blocked:false}
 const budget:Budget={...emptyBudget(true),projects:[{...project,id:'a'},{...project,id:'b'}]}
 const view=await mount(panel,{locale:'ko-KR',persisted:{plugin:{settingsOpen:true}},host:mockHost({requests:{
   'budget.get':()=>budget,
   'budget.focus':()=>({id:focused}),
 }})})
 assert.ok(!view.find({label:'프로젝트'}))
 await view.select({label:'사용량 표시 방식'},'remaining')
 focused='b'
 await view.emit('workspace.changed',{context:null})
 assert.equal(view.find({label:'사용량 표시 방식'})?.props.value,'remaining')
 await view.select({label:'Project Budget 탭'},'codex')
 assert.equal(view.find({label:'프로젝트'})?.props.value,'b')
 assert.ok(!view.find({label:'사용량 표시 방식'}))
 await view.unmount()
})

test('the removal confirmation lists every settings file that holds Project Budget hooks',async()=>{
 const files=['home/.codex/hooks.json','custom/codex/hooks.json']
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>({state:'ready',installed:true,file:files[0],files}),
 }})})
 await view.press({text:'Remove hooks'})
 assert.ok(view.find({text:/from home\/\.codex\/hooks\.json, custom\/codex\/hooks\.json\?/}))
 await view.unmount()
})

test('approvals left after removal show only the approval guidance',async()=>{
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>emptyBudget(true),
   'budget.hookStatus':()=>({state:'ready',installed:true,file:'f'}),
   'budget.removeHooks':()=>({removed:1,failed:0,revoked:0,trustLeft:2}),
 }})})
 await view.press({text:'Remove hooks'})
 await view.press({text:'Remove'})
 assert.ok(view.find({text:/Could not remove 2 Codex hook approval\(s\)\. Add the Codex CLI to PATH/}))
 assert.ok(!view.find({text:/Some hook settings could not be updated/}))
 assert.notEqual(view.find({text:/Removed Project Budget hooks from 1/})?.props.tone,'success')
 await view.unmount()
})

test('shows only connected agent tabs and handles empty connected list cleanly',async()=>{
 const calls:string[]=[]
 const claudeOnly:Budget={...emptyBudget(true),connectedAgents:['claude']}
 const view=await mount(panel,{locale:'en-US',persisted:{plugin:{selectedAgent:'codex'}},host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>claudeOnly,
   'budget.hookStatus':({agent})=>{calls.push(agent);return {state:'ready'}},
 }})})
 const tabs=view.findAll({type:'Tab'}).map(tab=>tab.props.label)
 assert.deepEqual(tabs,['Claude Code','Settings'])
 assert.ok(calls.includes('claude'))
 await view.unmount()

 const noneView=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>({...emptyBudget(true),connectedAgents:[]}),
   'budget.hookStatus':()=>({state:'missing'}),
 }})})
 assert.ok(noneView.find({type:'EmptyState',label:'No connected AI agents'}))
 assert.deepEqual(noneView.findAll({type:'Tab'}).map(tab=>tab.props.label),['Overview','Settings'])
 await noneView.select({label:'Project Budget tabs'},'settings')
 assert.ok(noneView.find({label:'Usage display'}))
 assert.ok(noneView.find({text:'Remove all Project Budget hooks'}))
 assert.ok(!noneView.find({type:'Input'}))
 assert.ok(!noneView.find({type:'EmptyState',label:'No connected AI agents'}))
 await noneView.unmount()
})

test('lets users enable per-window custom limits for 5-hour and weekly quotas',async()=>{
 const reset5h=Date.now()+3600000, resetWeek=Date.now()+86400000
 let savedInput:unknown
 let budget:Budget={
   enabledAgents:{codex:true,claude:true,antigravity:true},
   connectedAgents:['claude'],
   ready:true,error:'',reset:0,account:null,
   accountUsage:{claude:{state:'ok',windows:[
     {percent:40,minutes:300,reset:reset5h,group:null},
     {percent:10,minutes:10080,reset:resetWeek,group:null},
   ]}},
   projects:[{
     id:'p',name:'Alpha',used:0,limit:20,blocked:false,
     agents:{claude:{used:5,reset:resetWeek,limit:20,blocked:false,error:''}},
     windows:{claude:[
       {key:'5h',minutes:300,group:null,used:30,limit:20,enabled:false,blocked:false,reset:reset5h},
       {key:'weekly',minutes:10080,group:null,used:5,limit:20,enabled:true,blocked:false,reset:resetWeek},
     ]},
     customLimits:{claude:false},
   }],
 }
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:'p'}),
   'budget.get':()=>budget,
   'budget.hookStatus':()=>({state:'ready'}),
   'budget.windowLimits':input=>{
     savedInput=input
     budget={
       ...budget,
       projects:[{
         ...budget.projects[0],
         customLimits:{claude:input.custom},
         windows:{claude:[
           {key:'5h',minutes:300,group:null,used:30,limit:input.windows?.['5h']?.limit ?? 20,
             enabled:input.custom ? input.windows?.['5h']?.enabled ?? false : false,blocked:input.custom,reset:reset5h},
           {key:'weekly',minutes:10080,group:null,used:5,limit:input.windows?.weekly?.limit ?? 20,
             enabled:input.custom ? input.windows?.weekly?.enabled ?? true : true,blocked:false,reset:resetWeek},
         ]},
       }],
     }
     return budget
   },
 }})})
 assert.ok(view.find({text:'Quota limits'}))
 assert.ok(view.find({text:/Not enforced/}))
 await view.toggle({label:'Budget settings'})
 await view.toggle({label:'Customize limits per window'})
 await view.toggle({type:'Switch',label:'5-hour limit'})
 await view.type({label:'5-hour limit (%)'},'25',{replace:true})
 await view.press({text:'Save limit rules'})
 assert.deepEqual(savedInput,{
   id:'p',agent:'claude',custom:true,
   windows:{'5h':{enabled:true,limit:25},weekly:{enabled:true,limit:20}},
 })
 assert.ok(view.find({text:'Limit rules saved.'}))
 assert.ok(view.find({role:'status',text:'Limit reached'}))
 await view.toggle({label:'Customize limits per window'})
 assert.deepEqual(savedInput,{id:'p',agent:'claude',custom:false})
 assert.ok(view.find({text:'Using default weekly limit.'}))
 await view.unmount()
})

test('switches Account usage card between used and remaining quota display modes',async()=>{
 const reset=Date.now()+86400000
 const budget:Budget={
   ...emptyBudget(true),
   connectedAgents:['antigravity'],
   accountUsage:{antigravity:{state:'ok',windows:[{percent:65,minutes:10080,reset,group:'Gemini Models'}]}},
 }
 const view=await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.focus':()=>({id:null}),'budget.get':()=>budget,'budget.hookStatus':()=>({state:'ready'}),
 }})})
 assert.equal(view.find({label:'Gemini Models · Weekly limit'})?.props.value,65)
 assert.ok(view.find({text:/Remaining 35%/}))
 await view.select({label:'Project Budget tabs'},'settings')
 await view.select({label:'Usage display'},'remaining')
 assert.ok(!view.find({label:'Gemini Models · Weekly limit'}))
 await view.select({label:'Project Budget tabs'},'antigravity')
 assert.equal(view.find({label:'Gemini Models · Weekly limit'})?.props.value,35)
 assert.ok(view.find({text:/Used 65%/}))
 await view.unmount()
})
test('the usage display setting switches both cards’ labels with the numbers and back',async()=>{
 const reset=Date.now()+86400000
 const budget:Budget={...emptyBudget(true),connectedAgents:['codex'],reset,account:79,
   projects:[{id:'p',name:'Project',used:8.75,limit:20,blocked:false}]}
 for (const [locale,tabs,display,projectUsed,projectLeft,accountUsed,accountLeft,remainingHelp,progressUsed,progressLeft,leftValue] of [
   ['en-US','Project Budget tabs','Usage display','This project this week','Project budget left this week',
     'Account usage','Account quota remaining','Project limit minus estimated usage.',
     'Share of project limit used','Share of project limit remaining','21% left'],
   ['ko-KR','Project Budget 탭','사용량 표시 방식','이번 주 프로젝트 사용량','이번 주 프로젝트 남은 한도',
     '계정 전체 사용량','계정 전체 남은 한도','프로젝트 한도에서 추정 사용량을 뺀 값입니다.',
     '프로젝트 한도 소진율','프로젝트 한도 잔여율','21% 남음'],
 ]) {
   const view=await mount(panel,{locale,host:mockHost({requests:{
     'budget.focus':()=>({id:'p'}),'budget.get':()=>budget,'budget.hookStatus':()=>({state:'ready'}),
   }})})
   assert.ok(view.find({text:projectUsed}))
   assert.equal(view.findAll({type:'Card'})[1].props.title,accountUsed)
   assert.ok(view.find({text:'8.75%'}))
   assert.ok(view.find({label:progressUsed}))
   await view.select({label:tabs},'settings')
   await view.select({label:display},'remaining')
   await view.select({label:tabs},'codex')
   assert.ok(view.find({text:projectLeft}))
   assert.ok(!view.find({text:projectUsed}))
   assert.equal(view.findAll({type:'Card'})[1].props.title,accountLeft)
   assert.ok(view.find({text:remainingHelp}))
   assert.ok(view.find({text:'11.25%'}))
   assert.ok(view.find({text:'/ 20%'}))
   assert.equal(view.find({label:progressLeft})?.props.value,56.25)
   assert.ok(view.find({text:leftValue}))
   await view.select({label:tabs},'settings')
   await view.select({label:display},'used')
   await view.select({label:tabs},'codex')
   assert.ok(view.find({text:projectUsed}))
   assert.equal(view.findAll({type:'Card'})[1].props.title,accountUsed)
   assert.ok(!view.find({text:remainingHelp}))
   assert.deepEqual(view.errors,[])
   await view.unmount()
 }
})
