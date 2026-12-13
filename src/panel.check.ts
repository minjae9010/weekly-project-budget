import {defineCheck} from 'orca/testing'
import type {Agent, Budget, HookStatus} from './protocol'

const project = {id:'alpha',name:'Alpha',workspaceIds:['w-a'],limit:20}
function scenario(used:number, selectedAgent:Agent='codex', hooks:HookStatus['state']='ready') {
  const reset=1893456000000
  const usage={used:8.25,reset,limit:20,blocked:false,error:''}
  return {persisted:{plugin:{selectedAgent}},requests:{
    'budget.focus':()=>({id:'alpha'}),
    'budget.hookStatus':():HookStatus=>({state:hooks}),
    'budget.reviewCodexHooks':()=>({token:'t',target:'~/.orca-project-budget/guard.mjs',command:'node guard.mjs',failed:0,
      profiles:[{file:'~/.codex/hooks.json',hooks:[{event:'UserPromptSubmit',matcher:null},{event:'PreToolUse',matcher:null},{event:'Stop',matcher:null}]}]}),
    'budget.get':():Budget=>({enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',reset,account:41,
      projects:[{...project,used,blocked:used>=20,agents:{claude:usage},
        antigravity:{used:24,limit:20,blocked:true,reset}}],
      accountUsage:{
        claude:{state:'pending', windows:[]},
        antigravity:{state:'ok',windows:[{percent:65,minutes:10080,reset,group:'Gemini Models'}]},
      }})
  }}
}

const settingsScenario = scenario(8.25)

export default defineCheck({
  active: scenario(8.25),
  remaining: {
    ...settingsScenario,
    persisted: {plugin:{accountDisplayMode:'remaining'}},
  },
  blocked: scenario(20),
  claude: scenario(0, 'claude', 'missing'),
  antigravity: scenario(0, 'antigravity', 'unknown'),
  codexApproval: scenario(8.25, 'codex', 'approval'),
  settings: {
    ...settingsScenario,
    persisted: {plugin:{settingsOpen:true}},
  },
})
