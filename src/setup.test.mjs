import assert from 'node:assert/strict'
import {test} from 'node:test'
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {agentHookDefinition,agentHookFiles,cleanupGuards,installAgentHooks,isInsideProfile,registrationState,removeAgentHooks} from './setup.mjs'
import {codexHookApproval} from './codex-hooks.mjs'
import {hasInstalledGuard} from './guard.mjs'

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

test('registers and removes only user hooks while leaving all managed files byte-identical',()=>withTempHome(async home=>{
  const profile=path.join(home,'orca')
  const managedHome=path.join(profile,'codex-accounts','account','home')
  const managed=[
    path.join(managedHome,'hooks.json'),
    path.join(profile,'codex-runtime-home','home','hooks.json'),
    path.join(profile,'claude-profiles','account','home','settings.json'),
    path.join(profile,'antigravity-chat','config','hooks.json'),
  ]
  const bytes=Buffer.from('{\r\n  "untouched": true\r\n}\r\n')
  for(const file of managed) {
    await mkdir(path.dirname(file),{recursive:true})
    await writeFile(file,bytes)
  }
  const options={home,profile,env:{}}
  const existing={description:'Existing settings',hooks:{PreToolUse:[{hooks:[{type:'command',command:'another-hook'}]}]}}
  const [file]=await agentHookFiles('codex',options)
  await mkdir(path.dirname(file))
  await writeFile(file,JSON.stringify(existing))
  for(const agent of ['codex','claude','antigravity']){
    const results=await installAgentHooks(agent,options)
    assert.equal(results.length,1)
    assert.equal(results[0].changed,true)
    assert.equal(results[0].error,undefined)
    assert.equal((await installAgentHooks(agent,options))[0].changed,false)
  }
  const config=JSON.parse(await readFile(file,'utf8'))
  assert.equal(config.description,existing.description)
  assert.deepEqual(config.hooks.PreToolUse[0],existing.hooks.PreToolUse[0])
  assert.match(config.hooks.UserPromptSubmit[0].hooks[0].command,/project-budget-[0-9a-f]+\.mjs/)
  const managedOptions={...options,env:{CODEX_HOME:managedHome}}
  await assert.rejects(installAgentHooks('codex',managedOptions),{message:'orcaManagedHome'})
  await assert.rejects(removeAgentHooks('codex',{...options,targetHome:managedHome}),{message:'orcaManagedHome'})
  assert.deepEqual(await registrationState('codex',managedOptions),
    {file:null,files:[file],state:'unknown',installed:true,reason:'orcaManagedHome'})
  for(const agent of ['codex','claude','antigravity']) {
    assert.equal((await removeAgentHooks(agent,managedOptions))[0].removed,true)
  }
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),existing)
  for(const file of managed) assert.deepEqual(await readFile(file),bytes)
}))

test('installed hook commands deny the configured project, then allow it after reset',()=>withTempHome(async home=>{
  const project=path.join(home,'project')
  const policyFile=path.join(home,'.orca-project-budget','policy.json')
  const env={...process.env,HOME:home,USERPROFILE:home,ORCA_STRUCTURED_SESSION:'1'}
  for(const agent of ['codex','claude','antigravity']){
    const [result]=await installAgentHooks(agent,{home,profile:path.join(home,'orca'),env:{}})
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
 const profile=path.join(home,'orca')
 const [{file}]=await installAgentHooks('codex',{home,profile,env:{}})
 const {command}=await agentHookDefinition('codex',home)
 const make=(key,eventName,sourcePath=file)=>({key,eventName,sourcePath,command,source:'user',handlerType:'command',
   enabled:true,isManaged:false,async:false,matcher:null,currentHash:'sha256:'+'1'.repeat(64),trustStatus:'untrusted'})
 const prompt=make('budget-prompt','userPromptSubmit'), tool=make('budget-tool','preToolUse')
 const hooks=[prompt,tool,{...make('other-command','userPromptSubmit'),command:'irrelevant'},
   make('other-source','preToolUse',path.join(home,'other-hooks.json')),
   {...make('disabled','preToolUse'),enabled:false}]
 const writes=[]
 const ledger=path.join(home,'.orca-project-budget','codex-trust.json')
 const prior={trusted_hash:'sha256:'+'0'.repeat(64),enabled:true}
 const approval=codexHookApproval({home,env:{},profile,withRpc:async(codexHome,cwd,use)=>{
   assert.equal(codexHome,path.dirname(file))
   return use(async(method,params)=>{
     if(method==='hooks/list') return {data:[{cwd,hooks,errors:[]}]}
     if(method==='config/read') return {layers:[{
       name:{type:'user',file:path.join(codexHome,'config.toml')},version:'v1',
       config:{hooks:{state:{'budget-prompt':prior}}},
     }]}
     assert.equal(method,'config/batchWrite')
     assert.equal(params.expectedVersion,'v1')
     assert.deepEqual(JSON.parse(await readFile(ledger,'utf8')),[
       {codexHome,key:prompt.key,hash:prompt.currentHash,previous:prior},
       {codexHome,key:tool.key,hash:tool.currentHash},
     ])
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
 const options={home,profile:path.join(home,'orca'),env:{}}
 for(const agent of ['codex','claude','antigravity']){
   assert.equal((await registrationState(agent,options)).state,'missing')
   const [{file}]=await installAgentHooks(agent,options)
   assert.deepEqual(await registrationState(agent,options),{state:'ready',installed:true,file,files:[file]})
   const config=JSON.parse(await readFile(file,'utf8'))
   if(agent==='claude'){
     await writeFile(file,JSON.stringify({...config,disableAllHooks:true}))
     assert.equal((await registrationState(agent,options)).state,'unknown')
     delete config.disableAllHooks
   }
   delete (agent==='antigravity' ? config['orca-project-budget'] : config.hooks).PreToolUse
   await writeFile(file,JSON.stringify(config))
   assert.deepEqual(await registrationState(agent,options),{state:'missing',installed:true,file,files:[file]})
 }
}))

test('removes old, legacy and current handlers across events without deleting unrelated data',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const [codex]=await agentHookFiles('codex',options)
  const [claude]=await agentHookFiles('claude',options)
  const [ag]=await agentHookFiles('antigravity',options)
  const {directory,relative,command}=await agentHookDefinition('codex',home)
  const old=command.replace(relative,'project-budget-0123456789abcdef.mjs')
  const legacy=path.join(directory,'weekly-budget-0123456789ABCDEF.cmd').replaceAll('\\','/')
  const external=path.join(home,'not-ours','weekly-budget-0123456789ABCDEF.cmd')
  const other={type:'command',command:'another-hook'}
  const outside={type:'command',command:external}
  const owned=command=>({type:'command',command})
  const group=hooks=>({matcher:'Bash',hooks})
  for(const file of [codex,claude,ag]) await mkdir(path.dirname(file),{recursive:true})
  await writeFile(codex,'\uFEFF'+JSON.stringify({unrelated:true,hooks:{
    PreToolUse:[group([owned(old),other]),group([owned(command)])],
    PostToolUse:[group([owned('"'+legacy+'"')])], Stop:[group([outside])],
  }}))
  await writeFile(claude,JSON.stringify({hooks:{Stop:[group([owned(old)])]}}))
  await writeFile(ag,JSON.stringify({
    'orca-project-budget':{PostInvocation:[owned(old),other],PreToolUse:[group([owned(old)])]},
    sibling:{PreInvocation:[owned(old)]},
  }))
  assert.equal((await removeAgentHooks('codex',options))[0].removed,true)
  assert.equal((await removeAgentHooks('claude',options))[0].removed,true)
  assert.equal((await removeAgentHooks('antigravity',options))[0].removed,true)
  const raw=await readFile(codex,'utf8')
  assert.equal(raw[0],'\uFEFF')
  assert.deepEqual(JSON.parse(raw.slice(1)),{unrelated:true,hooks:{PreToolUse:[group([other])],Stop:[group([outside])]}})
  assert.deepEqual(JSON.parse(await readFile(claude,'utf8')),{})
  assert.deepEqual(JSON.parse(await readFile(ag,'utf8')),{
    'orca-project-budget':{PostInvocation:[other]},sibling:{PreInvocation:[owned(old)]},
  })
  assert.deepEqual(await removeAgentHooks('codex',options),[{file:codex,removed:false}])
}))

test('rejects managed ancestors and non-regular settings without modifying them',()=>withTempHome(async home=>{
  const profile=path.join(home,'orca')
  const managed=path.join(profile,'user')
  const alias=path.join(home,'alias')
  const options={home,profile,env:{}}
  await mkdir(managed,{recursive:true})
  await symlink(managed,alias,process.platform==='win32'?'junction':'dir')
  assert.equal(await isInsideProfile(path.join(alias,'not-yet-created','hooks.json'),profile),true)
  assert.equal(await isInsideProfile(path.join(home,'orca-extra'),profile),false)
  await assert.rejects(installAgentHooks('codex',{...options,targetHome:alias}),{message:'orcaManagedHome'})
  const agHome=path.join(home,'ag')
  await mkdir(agHome)
  await symlink(managed,path.join(agHome,'config'),process.platform==='win32'?'junction':'dir')
  await assert.rejects(installAgentHooks('antigravity',{...options,targetHome:agHome}),{message:'orcaManagedHome'})
  const [file]=await agentHookFiles('codex',options)
  await mkdir(path.dirname(file))
  const unrelated=path.join(managed,'hook-settings.json')
  await writeFile(unrelated,'{"untouched":true}')
  try {
    await symlink(unrelated,file,'file')
  } catch(error) {
    if(process.platform!=='win32' || !['EPERM','EACCES'].includes(error.code)) throw error
    await mkdir(file)
  }
  assert.ok((await installAgentHooks('codex',options))[0].error)
  const [result]=await removeAgentHooks('codex',options)
  assert.equal(result.removed,false)
  assert.ok(result.error)
  assert.equal(await readFile(unrelated,'utf8'),'{"untouched":true}')
  const [claude]=await agentHookFiles('claude',options)
  await mkdir(path.dirname(claude))
  await writeFile(claude,'\uFEFF{ broken')
  assert.ok((await removeAgentHooks('claude',options))[0].error)
  assert.equal(await readFile(claude,'utf8'),'\uFEFF{ broken')
}))

test('cleanup keeps cross-agent and explicit-home guards and conservatively handles corrupt input',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const {directory,relative,target,command}=await agentHookDefinition('codex',home)
  const newName='project-budget-0123456789abcdef.mjs'
  const extraName='project-budget-fedcba9876543210.mjs'
  const legacyName='weekly-budget-0123456789abcdef.cmd'
  const policyFile=path.join(directory,'policy.json')
  const journalFile=path.join(directory,'antigravity-invocations.jsonl')
  const ledgerFile=path.join(directory,'codex-trust.json')
  const extraFile=path.join(home,'custom','hooks.json')
  const claude=await agentHookDefinition('claude',home)
  const [claudeFile]=await agentHookFiles('claude',options)
  const old=path.join(directory,newName)
  const extra=path.join(directory,extraName)
  const legacy=path.join(directory,legacyName)
  for(const file of [old,extra,legacy,target,policyFile,journalFile,ledgerFile,claudeFile,extraFile]) {
    await mkdir(path.dirname(file),{recursive:true})
    await writeFile(file,'{}')
  }
  await writeFile(claudeFile,JSON.stringify({hooks:{Stop:[{hooks:[{command:claude.command.replace(relative,newName)}]}]}}))
  await writeFile(extraFile,JSON.stringify({hooks:{Stop:[{hooks:[{command:command.replace(relative,extraName)}]}]}}))
  let result=await cleanupGuards({...options,extraFiles:[extraFile]})
  assert.deepEqual(new Set(result.deleted),new Set([target,legacy]))
  assert.deepEqual(new Set(result.kept),new Set([old,extra]))
  await writeFile(claudeFile,'{ broken')
  result=await cleanupGuards({...options,extraFiles:[extraFile]})
  assert.deepEqual(result.deleted,[])
  assert.deepEqual(new Set(result.kept),new Set([old,extra]))
  for(const file of [policyFile,journalFile,ledgerFile]) assert.equal(await readFile(file,'utf8'),'{}')
}))

test('revoke reverses only recorded hashes with guarded writes and retains journal entries on failure',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const [file]=await agentHookFiles('codex',options)
  const codexHome=path.dirname(file)
  const ledgerFile=path.join(home,'.orca-project-budget','codex-trust.json')
  const approvalKey='C:\\space.dir\\hooks.json:"quote":user_prompt_submit:0:0'
  const fieldKey='hook-field'
  const oldKey='hook-old'
  const newKey='hook-reapproved'
  const goneKey='hook-gone'
  const hash='sha256:'+'1'.repeat(64)
  const oldHash='sha256:'+'2'.repeat(64)
  const reapprovedHash='sha256:'+'3'.repeat(64)
  const wholeKey=key=>'hooks.state."'+key.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"'
  const state={
    [approvalKey]:{trusted_hash:hash},[fieldKey]:{trusted_hash:hash,enabled:false},[oldKey]:{trusted_hash:hash,enabled:true},
    [newKey]:{trusted_hash:reapprovedHash},unrelated:{trusted_hash:oldHash,enabled:true},
  }
  let runs=0
  let fail=true
  const writes=[]
  const approval=codexHookApproval({...options,withRpc:async(actualHome,cwd,use)=>{
    assert.equal(actualHome,codexHome)
    runs++
    return use(async(method,params)=>{
      if(method==='config/read') {
        assert.equal(params.includeLayers,true)
        return {config:{hooks:{state:{}}},layers:[
          {name:{type:'user',file:path.join(home,'other','config.toml')},version:'wrong',config:{hooks:{state}}},
          {name:{type:'user',file:path.join(codexHome,'config.toml')},version:'v1',config:{hooks:{state}}},
        ]}
      }
      assert.equal(method,'config/batchWrite')
      writes.push(params)
      if(fail) throw Error('conflict')
      for(const {keyPath,value} of params.edits){
        if(keyPath===wholeKey(approvalKey)) delete state[approvalKey]
        else if(keyPath===wholeKey(fieldKey)+'.trusted_hash') delete state[fieldKey].trusted_hash
        else if(keyPath===wholeKey(oldKey)) state[oldKey]=value
        else assert.fail('Unexpected edit '+keyPath)
      }
    })
  }})
  assert.deepEqual(await approval.revoke(),{revoked:0,failed:0,trustLeft:0})
  assert.equal(runs,0)
  await mkdir(path.dirname(ledgerFile),{recursive:true})
  const original=[approvalKey,fieldKey,oldKey,newKey,goneKey].map(key=>({
    codexHome,key,hash,...(key===oldKey && {previous:{trusted_hash:oldHash,enabled:false}}),
  }))
  await writeFile(ledgerFile,JSON.stringify(original))
  assert.deepEqual(await approval.revoke(),{revoked:0,failed:1,trustLeft:5})
  assert.deepEqual(JSON.parse(await readFile(ledgerFile,'utf8')),original)
  fail=false
  assert.deepEqual(await approval.revoke(),{revoked:3,failed:0,trustLeft:0})
  assert.deepEqual(writes[1],{expectedVersion:'v1',reloadUserConfig:true,edits:[
    {keyPath:wholeKey(approvalKey),value:null,mergeStrategy:'replace'},
    {keyPath:wholeKey(fieldKey)+'.trusted_hash',value:null,mergeStrategy:'replace'},
    {keyPath:wholeKey(oldKey),value:{trusted_hash:oldHash,enabled:true},mergeStrategy:'replace'},
  ]})
  assert.deepEqual(state,{
    [fieldKey]:{enabled:false},[oldKey]:{trusted_hash:oldHash,enabled:true},
    [newKey]:{trusted_hash:reapprovedHash},unrelated:{trusted_hash:oldHash,enabled:true},
  })
  await assert.rejects(readFile(ledgerFile),{code:'ENOENT'})
  assert.deepEqual(await approval.revoke(),{revoked:0,failed:0,trustLeft:0})
  assert.equal(runs,2)
}))

test('review propagates executable lookup errors and approval does not write without a safe ledger',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const [{file}]=await installAgentHooks('codex',options)
  const directory=path.join(home,'.orca-project-budget')
  const {command}=await agentHookDefinition('codex',home)
  for(const reason of ['codexMissing','codexPathInvalid']){
    await assert.rejects(codexHookApproval({...options,withRpc:async()=>{throw Error(reason)}}).review(),{message:reason})
  }
  const hooks=['userPromptSubmit','preToolUse'].map((eventName,index)=>({
    key:'hook-'+index,eventName,sourcePath:file,command,source:'user',handlerType:'command',
    enabled:true,isManaged:false,async:false,currentHash:'sha256:'+'1'.repeat(64),trustStatus:'untrusted',
  }))
  const ledger=path.join(directory,'codex-trust.json')
  await writeFile(ledger,'{ corrupt')
  let writes=0
  const approval=codexHookApproval({...options,withRpc:async(codexHome,cwd,use)=>use(async(method)=>{
    if(method==='hooks/list') return {data:[{cwd,hooks,errors:[]}]}
    if(method==='config/read') return {layers:[{name:{type:'user',file:path.join(codexHome,'config.toml')},version:'v1',config:{}}]}
    writes++
  })})
  assert.deepEqual(await approval.approve(await approval.review()),{approved:0,failed:1})
  assert.equal(writes,0)
  assert.equal(await readFile(ledger,'utf8'),'{ corrupt')
}))

test('CLI --remove is idempotent, scopes Codex homes and uses distinct error codes',()=>withTempHome(async home=>{
  const cli=fileURLToPath(new URL('../setup-hooks.mjs',import.meta.url))
  const profile=path.join(home,'orca')
  const env={...process.env,HOME:home,USERPROFILE:home,ORCA_USER_DATA_PATH:profile}
  for(const name of ['CODEX_HOME','CLAUDE_CONFIG_DIR','GEMINI_HOME','PROJECT_BUDGET_CODEX_PATH']) delete env[name]
  const run=(...args)=>spawnSync(process.execPath,[cli,...args],{env,encoding:'utf8',timeout:10000,windowsHide:true})
  for(const args of [[],['--remove','--all','codex'],['--remove','claude','--codex-home',home],['--remove','--codex-bin','relative']]){
    const result=run(...args)
    assert.equal(result.status,2,result.stderr)
  }
  const custom=path.join(home,'my codex')
  const managed=path.join(profile,'codex','home')
  await mkdir(custom)
  await mkdir(managed,{recursive:true})
  const blocked=run('--remove','--codex-home',managed)
  assert.equal(blocked.status,1,blocked.stderr)
  assert.match(blocked.stderr,/orcaManagedHome/)
  const installed=run('codex','claude','--codex-home',custom)
  assert.equal(installed.status,0,installed.stderr)
  const removed=run('--remove','codex','--codex-home',custom,'--codex-bin',path.join(home,'unused exe'))
  assert.equal(removed.status,0,removed.stderr)
  assert.deepEqual(JSON.parse(await readFile(path.join(custom,'hooks.json'),'utf8')),{})
  const repeated=run('--remove','codex','--codex-home',custom)
  assert.equal(repeated.status,0,repeated.stderr)
  const claude=path.join(home,'.claude','settings.json')
  await writeFile(claude,'{ invalid JSON')
  const partial=run('--remove')
  assert.equal(partial.status,1,partial.stderr)
  assert.equal(await readFile(claude,'utf8'),'{ invalid JSON')
  await writeFile(claude,'{}')
  const done=run('--remove','--all')
  assert.equal(done.status,0,done.stderr)
}))

test('existing regular settings keep their original mode and a one-time backup',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const [file]=await agentHookFiles('claude',options)
  const backup=file+'.orca-project-budget.bak'
  const original='\uFEFF{\n  "keep": true\n}\n'
  await mkdir(path.dirname(file),{recursive:true})
  await writeFile(file,original,{mode:0o640})
  if(process.platform!=='win32') await chmod(file,0o640)
  const mode=(await stat(file)).mode & 0o777
  const [registration]=await installAgentHooks('claude',options)
  assert.equal(registration.error,undefined)
  assert.equal((await stat(file)).mode & 0o777,mode)
  assert.equal((await stat(backup)).mode & 0o777,mode)
  assert.equal(await readFile(backup,'utf8'),original)
  const [removal]=await removeAgentHooks('claude',options)
  assert.equal(removal.removed,true)
  assert.equal((await stat(file)).mode & 0o777,mode)
  assert.equal(await readFile(backup,'utf8'),original)
}))

test('configuration preserves a safe link, mode and the very first backup', t=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const [file]=await agentHookFiles('claude',options)
  const source=path.join(home,'actual-settings.json')
  const original='{\n  "keep": true\n}\n'
  await mkdir(path.dirname(file),{recursive:true})
  await writeFile(source,original,{mode:0o640})
  if(process.platform!=='win32') await chmod(source,0o640)
  const mode=(await stat(source)).mode & 0o777
  try {
    await symlink(source,file,'file')
  } catch(error) {
    if(process.platform!=='win32' || !['EPERM','EACCES'].includes(error.code)) throw error
    return t.skip('Windows file symlink permission is unavailable')
  }
  const backup=source+'.orca-project-budget.bak'
  const [registered]=await installAgentHooks('claude',options)
  assert.equal(registered.error,undefined)
  assert.equal(registered.changed,true)
  assert.equal(await realpath(file),source)
  assert.equal((await lstat(file)).isSymbolicLink(),true)
  assert.equal((await stat(source)).mode & 0o777,mode)
  assert.equal((await stat(backup)).mode & 0o777,mode)
  assert.equal(await readFile(backup,'utf8'),original)
  const state=await registrationState('claude',options)
  assert.deepEqual(state.files,[file])
  const config=JSON.parse(await readFile(source,'utf8'))
  await writeFile(source,JSON.stringify({...config,since:'changed'}))
  assert.equal((await removeAgentHooks('claude',options))[0].removed,true)
  assert.equal((await lstat(file)).isSymbolicLink(),true)
  assert.equal(await readFile(backup,'utf8'),original)
  assert.equal((await stat(source)).mode & 0o777,mode)
  assert.deepEqual(JSON.parse(await readFile(source,'utf8')),{keep:true,since:'changed'})
}))

test('registered custom homes protect guards and are included in scoped and all removal',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const custom=path.join(home,'custom Codex')
  const another=path.join(home,'another Codex')
  const {target,directory}=await agentHookDefinition('codex',home)
  const registry=path.join(directory,'registered-homes.json')
  assert.equal(await hasInstalledGuard(home),false)
  await mkdir(directory)
  await writeFile(path.join(directory,'policy.json'),'{}')
  await mkdir(path.join(directory,'project-budget-0123456789abcdef.mjs'))
  assert.equal(await hasInstalledGuard(home),false)
  const [registered]=await installAgentHooks('codex',{...options,targetHome:custom})
  assert.equal(registered.error,undefined)
  assert.equal(registered.changed,true)
  const [second]=await installAgentHooks('codex',{...options,targetHome:another})
  assert.equal(second.error,undefined)
  assert.equal(await hasInstalledGuard(home),true)
  assert.deepEqual(JSON.parse(await readFile(registry,'utf8')),[{agent:'codex',home:custom},{agent:'codex',home:another}])
  if(process.platform!=='win32') {
    assert.equal((await stat(registry)).mode & 0o777,0o600)
    assert.equal((await stat(path.dirname(registered.file))).mode & 0o777,0o700)
  }
  const status=await registrationState('codex',options)
  assert.equal(status.state,'missing')
  assert.equal(status.installed,true)
  assert.deepEqual(status.files,[registered.file,second.file])
  assert.ok((await cleanupGuards(options)).kept.includes(target))
  assert.equal((await removeAgentHooks('codex',{...options,targetHome:custom}))[0].removed,true)
  assert.deepEqual(JSON.parse(await readFile(registry,'utf8')),[{agent:'codex',home:another}])
  assert.ok((await cleanupGuards(options)).kept.includes(target))
  const removed=await removeAgentHooks('codex',options)
  assert.ok(removed.some(result=>result.file===second.file && result.removed))
  await assert.rejects(readFile(registry),{code:'ENOENT'})
  assert.ok((await cleanupGuards(options)).deleted.includes(target))
  assert.equal(await hasInstalledGuard(home),false)
}))

test('approval reversion still targets a custom home after its hooks and registration are removed',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const custom=path.join(home,'custom')
  const [{file}]=await installAgentHooks('codex',{...options,targetHome:custom})
  const ledger=path.join(home,'.orca-project-budget','codex-trust.json')
  const hash='sha256:'+'3'.repeat(64)
  await writeFile(ledger,JSON.stringify([{codexHome:custom,key:'guard-key',hash}]))
  const state={'guard-key':{trusted_hash:hash}}
  let calls=0,block=true
  const approval=codexHookApproval({...options,withRpc:async(actual,cwd,use)=>{
    assert.equal(actual,custom)
    assert.equal(path.dirname(file),actual)
    calls++
    if(block) throw Error('codexMissing')
    return use(async(method,params)=>{
      if(method==='config/read') return {layers:[{name:{type:'user',file:path.join(custom,'config.toml')},
        version:'version',config:{hooks:{state}}}]}
      assert.equal(method,'config/batchWrite')
      assert.deepEqual(params.edits,[{keyPath:'hooks.state."guard-key"',value:null,mergeStrategy:'replace'}])
      delete state['guard-key']
    })
  }})
  assert.deepEqual(await approval.revoke(),{revoked:0,failed:1,trustLeft:1})
  assert.ok((await removeAgentHooks('codex',options)).some(result=>result.file===file && result.removed))
  await assert.rejects(readFile(path.join(home,'.orca-project-budget','registered-homes.json')),{code:'ENOENT'})
  block=false
  assert.deepEqual(await approval.revoke(),{revoked:1,failed:0,trustLeft:0})
  assert.equal(calls,2)
  await assert.rejects(readFile(ledger),{code:'ENOENT'})
}))
