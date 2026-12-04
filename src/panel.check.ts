import {defineCheck} from 'orca/testing'
import type {Agent, Budget} from './protocol'
const project = {id:'alpha',name:'Alpha',workspaceIds:['w-a'],limit:20}
function scenario(used:number, selectedAgent:Agent='codex') {
  const reset=1893456000000
  const usage={tokens:8250,reset,limit:20,blocked:false,error:''}
  return {persisted:{plugin:{selectedAgent}},requests:{
    'budget.focus':()=>({id:'alpha'}),
    'budget.get':():Budget=>({enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',reset,account:41,
      budgets:{claude:100000},projects:[{...project,used,blocked:used>=20,agents:{claude:usage},
        antigravity:{used:24,limit:20,blocked:true,reset}}],
      accountUsage:{
        claude:{state:'pending', windows:[]},
        antigravity:{state:'ok',windows:[{percent:65,minutes:10080,reset,group:'Gemini Models'}]},
      }})
  }}
}
export default defineCheck({active:scenario(8.25),blocked:scenario(20),claude:scenario(0,'claude'),
  antigravity:scenario(0,'antigravity')})
