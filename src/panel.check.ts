import {defineCheck} from 'orca/testing'
import type {Agent} from './protocol'
const project = {id:'alpha',name:'Alpha',workspaceIds:['w-a'],limit:20}
function scenario(used:number, selectedAgent:Agent='codex') {
  const reset=1893456000000
  const usage={tokens:8250,reset,limit:20,blocked:false,error:''}
  return {persisted:{plugin:{selectedAgent}},requests:{
    'budget.focus':()=>({id:'alpha'}),
    'budget.get':()=>({enabledAgents:{codex:true,claude:true,gemini:false},ready:true,error:'',reset,account:41,
      budgets:{claude:100000,gemini:0},projects:[{...project,used,blocked:used>=20,agents:{claude:usage,gemini:usage}}]})
  }}
}
export default defineCheck({active:scenario(8.25),blocked:scenario(20),claude:scenario(0,'claude'),gemini:scenario(0,'gemini')})
