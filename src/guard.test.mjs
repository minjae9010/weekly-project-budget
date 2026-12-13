import {test,assert} from 'orca/testing'
import path from 'node:path'
import {reasonFor,denialOutput} from './guard.mjs'
test('native chat and terminal use the nearest workspace, switch and reset',()=>{
 const root=path.resolve('work'), nested=path.join(root,'nested')
 const now=Date.now(), p={enabled:true,reset:now+1000,updated:now,spaces:[{path:root,agents:{codex:true}},{path:nested,agents:{codex:false}}]}
 for(const env of [{ORCA_STRUCTURED_SESSION:'1'},{ORCA_TERMINAL_HANDLE:'t'},{ORCA_PANE_KEY:'p'}]){
   assert.ok(reasonFor(p,root,env,now))
   assert.equal(reasonFor(p,nested,env,now),undefined)
   assert.equal(reasonFor({...p,enabled:false},root,env,now),undefined)
   assert.equal(reasonFor(p,root,env,now+1000),undefined)
 }
 assert.equal(reasonFor(p,root,{},now),undefined)
 const legacy={...p,spaces:[{path:root,blocked:true}]}
 const env={ORCA_TERMINAL_HANDLE:'t'}
 assert.ok(reasonFor(legacy,root,env,now))
 assert.equal(reasonFor(legacy,root,env,now,'claude'),undefined)
 assert.equal(reasonFor({...legacy,spaces:[{path:root,blocked:true,agents:{codex:false}}]},root,env,now),undefined)
})

test('Claude denies the tool and stops the turn on the first over-budget call',()=>{
 const reason='over budget'
 for(const tool_name of ['Bash','Read','Write']){
   assert.deepEqual(denialOutput('claude','PreToolUse',reason,{tool_name}),{
     continue:false,stopReason:reason,
     hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason},
   })
 }
 assert.deepEqual(denialOutput('claude','UserPromptSubmit',reason),{decision:'block',reason})
 assert.deepEqual(denialOutput('antigravity','PreToolUse',reason),{decision:'deny',reason})
})

test('Codex prompt and tool hooks emit their event-specific denial formats',()=>{
 assert.deepEqual(denialOutput('codex','UserPromptSubmit','over budget'),{decision:'block',reason:'over budget'})
 assert.deepEqual(denialOutput('codex','PreToolUse','over budget'),{
   hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'over budget'},
 })
})
