import {test,assert,mount,mockHost} from 'orca/testing'
import * as panel from './panel'
import type { Budget } from './protocol'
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
 await view.select({label:'AI agent'},'antigravity')
 assert.ok(view.find({text:'4.7%'}))
 assert.ok(!view.find({type:'Card'})?.text.includes('tokens'))
 assert.equal(view.find({label:'Share of project limit used'})?.props.value,23.5)
 await view.toggle({label:'Budget settings'})
 await view.type({label:'Project share (%)'},'35',{replace:true})
 await view.press({text:'Save share'})
 assert.deepEqual(saved,{agent:'antigravity',id:'p',limit:35})
 await view.toggle({label:'Enforce Antigravity limits'})
 assert.ok(view.find({text:'Tracking only'}))
 await view.select({label:'AI agent'},'claude')
 assert.equal(view.find({label:'Enforce Claude Code limits'})?.props.checked,false)
 await view.unmount()
})

test('unconfigured agent keeps the compact overview and counts tokens while paused',async()=>{
 const budget={enabledAgents:{codex:false,claude:false,antigravity:false},ready:true,error:'',account:null,reset:0,budgets:{},projects:[
   {id:'p',name:'Alpha',used:0,limit:20,blocked:false,agents:{claude:{tokens:1350,reset:Date.now()+10000,limit:20,blocked:false,error:''}}}]}
 const view=await mount(panel,{locale:'fr-FR',host:mockHost({requests:{
   'budget.focus':()=>({id:'p'}),'budget.get':()=>budget}})})
 assert.ok(!view.find({label:'Share of project limit used'}))
 await view.select({label:'AI agent'},'claude')
 assert.ok(view.find({text:'Tracking only'}))
 assert.equal(view.find({type:'Heading'})?.text,'—')
 assert.ok(!view.find({label:'Share of project limit used'}))
 assert.equal(view.find({label:'Budget settings'})?.props.open,false)
 await view.toggle({label:'Budget settings'})
 assert.ok(view.find({label:'Weekly tokens across all projects'}))
 await view.type({label:'Project share (%)'},'101',{replace:true})
 assert.ok(view.find({text:'Enter a whole number from 1 to 100.'}))
 assert.equal(view.find({text:'Save share'})?.props.disabled,true)
 await view.unmount()
})

test('Claude uses one weekly percentage base for project, remaining and combined usage',async()=>{
 const reset = Date.now()+86400000
 const usage = (tokens:number) => ({tokens,reset,limit:20,blocked:tokens>=200,error:''})
 const project = (id:string,claude:number) => ({id,name:id,used:0,limit:20,blocked:false,
   agents:{claude:usage(claude)}})
 const budget = {enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',account:90,reset,
   budgets:{claude:1000},projects:[project('a',47),project('b',53)]}
 const view = await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.get':()=>budget,'budget.focus':()=>({id:'a'})}})})
 await view.select({label:'AI agent'},'claude')
 assert.equal(view.find({type:'Heading'})?.text,'4.7%')
 const items = view.find({type:'KeyValue'})?.props.items as {label:string;value:string}[]
 assert.deepEqual(items.slice(0,3),[
   {label:'Project limit',value:'20%'},{label:'Remaining',value:'15.3%'},{label:'All local projects',value:'10%'},
 ])
 assert.equal(view.find({label:'Share of project limit used'})?.props.value,23.5)
 await view.unmount()
})

test('Antigravity shows Orca quota without a project and Claude shows pending', async () => {
 const budget:Budget={enabledAgents:{codex:true,claude:true,antigravity:false},ready:true,error:'',reset:0,account:null,
   projects:[],accountUsage:{claude:{state:'pending',windows:[]},antigravity:{state:'ok',
     windows:[{percent:65,minutes:10080,reset:null,group:'Gemini Models'}]}}}
 const view = await mount(panel,{locale:'en-US',host:mockHost({requests:{
   'budget.get':()=>budget,'budget.focus':()=>({id:null}),
 }})})
 await view.select({label:'AI agent'},'antigravity')
 assert.equal(view.find({label:'Gemini Models · Weekly limit'})?.props.value,65)
 assert.deepEqual((view.find({type:'KeyValue'})?.props.items as unknown[]).slice(0,2),[
   {label:'Used',value:'65%'},{label:'Remaining',value:'35%'},
 ])
 assert.ok(view.find({label:'Enforce Antigravity limits'}))
 await view.select({label:'AI agent'},'claude')
 assert.ok(view.find({text:'Waiting for Orca to report account usage.'}))
 assert.ok(view.find({label:'Enforce Claude Code limits'}))
 await view.unmount()
})
