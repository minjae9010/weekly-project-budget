import {test,assert} from 'orca/testing'
import path from 'node:path'
import {reasonFor} from './guard.mjs'
test('native chat and terminal use the nearest workspace, switch and reset',()=>{
 const root=path.resolve('work'), nested=path.join(root,'nested')
 const now=Date.now(), p={enabled:true,reset:now+1000,updated:now,spaces:[{path:root,blocked:true},{path:nested,blocked:false}]}
 for(const env of [{ORCA_STRUCTURED_SESSION:'1'},{ORCA_TERMINAL_HANDLE:'t'}]){
   assert.ok(reasonFor(p,root,env,now))
   assert.equal(reasonFor(p,nested,env,now),undefined)
   assert.equal(reasonFor({...p,enabled:false},root,env,now),undefined)
   assert.equal(reasonFor(p,root,env,now+1000),undefined)
 }
 assert.equal(reasonFor(p,root,{},now),undefined)
})
