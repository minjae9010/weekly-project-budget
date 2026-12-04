import {assert,test} from 'orca/testing'
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {agentHookDefinition,installAgentHooks,registrationState} from './setup.mjs'
import {codexHookApproval} from './codex-hooks.mjs'

async function withTempHome(run) {
  const tempRoot=await realpath(os.tmpdir())
  const home=await mkdtemp(path.join(tempRoot,'project-budget-setup-'))
  try {
    await run(home)
  } finally {
    const resolved=await realpath(home)
    if(path.dirname(resolved)===tempRoot && path.basename(resolved).startsWith('project-budget-setup-')){
      await rm(resolved,{recursive:true,force:true})
    }
  }
}

test('registers hooks for default and managed profiles without overwriting other settings',()=>withTempHome(async home=>{
    const profile=path.join(home,'orca')
    const codex=path.join(profile,'codex-accounts','account','home')
    const runtime=path.join(profile,'codex-runtime-home','home')
    const claude=path.join(profile,'claude-profiles','account','home')
    const antigravity=path.join(profile,'antigravity-chat')
    await Promise.all([codex,runtime,claude,antigravity].map(dir=>mkdir(dir,{recursive:true})))
    const file=path.join(codex,'hooks.json')
    const existing={description:'Existing settings',hooks:{PreToolUse:[{hooks:[{type:'command',command:'another-hook'}]}]}}
    await writeFile(file,JSON.stringify(existing))
    const options={home,profile,env:{},includeManaged:true}
    const results=await installAgentHooks('codex',options)
    assert.equal(results.length,3)
    assert.ok(results.every(result=>result.changed && !result.error))
    const config=JSON.parse(await readFile(file,'utf8'))
    assert.equal(config.description,existing.description)
    assert.deepEqual(config.hooks.PreToolUse[0],existing.hooks.PreToolUse[0])
    assert.match(config.hooks.UserPromptSubmit[0].hooks[0].command,/project-budget-[0-9a-f]+\.mjs/)
    assert.ok((await installAgentHooks('codex',options)).every(result=>result.changed===false))

    await writeFile(path.join(claude,'settings.json'),'{ invalid JSON')
    const claudeResults=await installAgentHooks('claude',options)
    assert.equal(claudeResults.filter(result=>result.changed).length,1)
    assert.equal(claudeResults.filter(result=>result.error).length,1)
    assert.equal(await readFile(path.join(claude,'settings.json'),'utf8'),'{ invalid JSON')

    const agResults=await installAgentHooks('antigravity',options)
    assert.equal(agResults.filter(result=>result.changed).length,2)
    const agConfig=JSON.parse(await readFile(path.join(antigravity,'config','hooks.json'),'utf8'))
    assert.deepEqual(Object.keys(agConfig['orca-project-budget']),['PreInvocation','PostInvocation','PreToolUse'])
}))

test('installed hook commands deny the configured project, then allow it after reset',()=>withTempHome(async home=>{
  const project=path.join(home,'project')
  const policyFile=path.join(home,'.orca-project-budget','policy.json')
  const env={...process.env,HOME:home,USERPROFILE:home,ORCA_STRUCTURED_SESSION:'1'}
  for(const agent of ['codex','claude','antigravity']){
    const [result]=await installAgentHooks(agent,{home,profile:home,env:{}})
    assert.equal(result.error,undefined)
    const settings=JSON.parse(await readFile(result.file,'utf8'))
    const antigravity=agent==='antigravity'
    const hooks=antigravity ? settings['orca-project-budget'] : settings.hooks
    const event=antigravity ? 'PreInvocation' : 'UserPromptSubmit'
    const command=(antigravity ? hooks[event][0] : hooks[event][0].hooks[0]).command
    const now=Date.now(),reset=now+60000
    const policy={enabled:true,updated:now,reset,resets:{claude:reset},
      spaces:[{path:project,blocked:true,antigravityReset:reset,agents:{claude:true,antigravity:true}}]}
    const run=(cwd,commandToRun=command,hookEventName=event)=>{
      const process=spawnSync(commandToRun,{shell:true,env,encoding:'utf8',timeout:5000,
        input:JSON.stringify({cwd,hookEventName,hook_event_name:hookEventName})})
      assert.equal(process.status,0,process.stderr)
      return process.stdout ? JSON.parse(process.stdout) : null
    }
    await writeFile(policyFile,JSON.stringify(policy))
    assert.equal(antigravity ? run(project).terminationBehavior : run(project).decision,
      antigravity ? 'terminate' : 'block')
    const tool=run(project,hooks.PreToolUse[0].hooks[0].command,'PreToolUse')
    assert.equal(antigravity ? tool.decision : tool.hookSpecificOutput.permissionDecision,'deny')
    assert.equal(run(path.join(home,'other-project')),null)
    await writeFile(policyFile,JSON.stringify({...policy,reset:now,resets:{claude:now},
      spaces:[{...policy.spaces[0],antigravityReset:now}]}))
    assert.equal(run(project),null)
  }
}))

test('Codex approval is limited to reviewed hashes from the registered user hook file',()=>withTempHome(async home=>{
 const [{file}]=await installAgentHooks('codex',{home,env:{}})
 const {command}=await agentHookDefinition('codex',home)
 const make=(key,eventName,sourcePath=file)=>({key,eventName,sourcePath,command,source:'user',handlerType:'command',
   enabled:true,isManaged:false,async:false,matcher:null,currentHash:'sha256:'+'1'.repeat(64),trustStatus:'untrusted'})
 const prompt=make('budget-prompt','userPromptSubmit'), tool=make('budget-tool','preToolUse')
 const hooks=[prompt,tool,{...make('other-command','userPromptSubmit'),command:'irrelevant'},
   make('other-source','preToolUse',path.join(home,'other-hooks.json')),
   {...make('disabled','preToolUse'),enabled:false}]
 const writes=[]
 const approval=codexHookApproval({home,env:{},profile:home,withRpc:async(codexHome,cwd,use)=>{
   assert.equal(codexHome,path.dirname(file))
   return use(async(method,params)=>{
     if(method==='hooks/list') return {data:[{cwd,hooks,errors:[]}]}
     assert.equal(method,'config/batchWrite')
     writes.push(params)
     for(const hook of hooks) if(Object.hasOwn(params.edits[0].value,hook.key)) hook.trustStatus='trusted'
   })
 }})
 const reviewed=await approval.review()
 assert.deepEqual(reviewed.profiles[0].hooks.map(hook=>hook.key),['budget-prompt','budget-tool'])
 assert.equal(writes.length,0)
 tool.currentHash='sha256:'+'2'.repeat(64)
 assert.deepEqual(await approval.approve(reviewed),{approved:0,failed:1})
 assert.equal(writes.length,0)
 assert.deepEqual(await approval.approve(await approval.review()),{approved:1,failed:0})
 assert.deepEqual(writes[0].edits,[{keyPath:'hooks.state',mergeStrategy:'upsert',value:{
   'budget-prompt':{trusted_hash:prompt.currentHash},'budget-tool':{trusted_hash:tool.currentHash},
 }}])
 assert.equal((await approval.review()).profiles.length,0)
 tool.enabled=false
 assert.equal((await approval.review()).failed,1)
}))

test('hook status reads existing profiles and detects partial or disabled registrations',()=>withTempHome(async home=>{
 const options={home,profile:path.join(home,'orca'),env:{},includeManaged:true}
 for(const agent of ['codex','claude','antigravity']){
   assert.equal(await registrationState(agent,options),'missing')
   const [{file}]=await installAgentHooks(agent,options)
   assert.equal(await registrationState(agent,options),'ready')
   const config=JSON.parse(await readFile(file,'utf8'))
   if(agent==='claude'){
     await writeFile(file,JSON.stringify({...config,disableAllHooks:true}))
     assert.equal(await registrationState(agent,options),'unknown')
   }
   delete (agent==='antigravity' ? config['orca-project-budget'] : config.hooks).PreToolUse
   await writeFile(file,JSON.stringify(config))
   assert.equal(await registrationState(agent,options),'missing')
 }
}))
