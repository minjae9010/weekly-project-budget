import {test,assert,mount,mockHost} from 'orca/testing'
import * as panel from './panel'
test('shows the project limit',async()=>{
 const budget={enabled:true,ready:true,error:'',account:33,reset:Date.now()+50000,projects:[{id:'b',name:'Beta',workspaceIds:['w-b'],used:3,limit:35,blocked:false},{id:'a',name:'Alpha',workspaceIds:['w-a'],used:21,limit:20,blocked:true}]}
 const context={workspaceId:'w-a',displayName:'main',branch:'main',terminals:[]}
 let active:string|null='a'
 const view=await mount(panel,{host:mockHost({requests:{'budget.get':()=>budget,'budget.focus':()=>({id:active})}})})
 assert.equal(view.find({role:'status'})?.text,'한도 도달')
 assert.ok(!view.find({text:'Codex 시작'}))
 assert.ok(!view.find({label:'워크스페이스'}))
 await view.type({label:'주간 한도 (%)'},'15',{replace:true})
 active='b'
 await view.emit('workspace.changed',{context:{...context,workspaceId:undefined}})
 assert.equal(view.find({label:'프로젝트'})?.props.value,'b')
 assert.equal(view.find({label:'주간 한도 (%)'})?.props.value,'35')
 assert.ok(view.find({text:'3%'}))
 active=null
 await view.emit('workspace.changed',{context:null})
 assert.ok(!view.find({label:'주간 한도 (%)'}))
 assert.deepEqual(view.errors,[])
 await view.unmount()
})

test('token agent settings are saved for the selected AI and project',async()=>{
 const usage={tokens:47,reset:Date.now()+86400000,limit:20,blocked:false,error:''}
 const budget={enabled:true,ready:true,error:'',account:33,reset:usage.reset,budgets:{gemini:1000},projects:[{id:'p',name:'Alpha',used:0,limit:20,blocked:false,agents:{gemini:usage}}]}
 let saved
 const view=await mount(panel,{host:mockHost({requests:{'budget.get':()=>budget,'budget.focus':()=>({id:'p'}),'budget.limit':input=>{saved=input;return budget}}})})
 await view.select({label:'AI 에이전트'},'gemini')
 assert.ok(view.find({text:'47 토큰'}))
 await view.type({label:'주간 한도 (%)'},'35',{replace:true})
 await view.press({text:'한도 저장'})
 assert.deepEqual(saved,{agent:'gemini',id:'p',limit:35})
 await view.unmount()
})
