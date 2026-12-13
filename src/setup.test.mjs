import assert from 'node:assert/strict'
import {test} from 'node:test'
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,utimes,writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {agentHookDefinition,agentHookFiles,cleanupGuards,installAgentHooks,isInsideProfile,pruneAfterUpgrade,registrationState,removeAgentHooks} from './setup.mjs'
import {codexHookApproval} from './codex-hooks.mjs'
import {guardCodexTool,hasInstalledGuard,stopCodexGoal} from './guard.mjs'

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
    const toolCommand=hooks.PreToolUse[0].hooks[0].command
    const tool=run(project,toolCommand,'PreToolUse')
    assert.equal(antigravity ? tool.decision : tool.hookSpecificOutput.permissionDecision,'deny')
    if (agent==='claude') {
      assert.equal(tool.continue,false)
      assert.equal(tool.stopReason,tool.hookSpecificOutput.permissionDecisionReason)
      assert.match(tool.stopReason,/weekly limit/)
    } else {
      assert.equal(Object.hasOwn(tool,'continue'),false)
      assert.equal(Object.hasOwn(tool,'stopReason'),false)
    }
    assert.equal(run(path.join(home,'other-project')),null)
    assert.equal(run(path.join(home,'other-project'),toolCommand,'PreToolUse'),null)
    await writeFile(policyFile,JSON.stringify({...policy,reset:now,resets:{claude:now},
      spaces:[{...policy.spaces[0],antigravityReset:now}]}))
    assert.equal(run(project),null)
    assert.equal(run(project,toolCommand,'PreToolUse'),null)
  }
}))

test('Antigravity PostInvocation records usage and terminates before a follow-up, even if logging fails',()=>withTempHome(async home=>{
  const cwd=path.join(home,'work'),opts={home,profile:path.join(home,'orca'),env:{}}
  const [{file}]=await installAgentHooks('antigravity',opts)
  const {directory}=await agentHookDefinition('antigravity',home)
  const journal=path.join(directory,'antigravity-invocations.jsonl')
  const hooks=JSON.parse(await readFile(file,'utf8'))['orca-project-budget']
  const now=Date.now()
  const policy={enabled:true,updated:now,spaces:[{path:cwd,agents:{antigravity:true},resets:{antigravity:now+60000}}]}
  const write=enabled=>writeFile(path.join(directory,'policy.json'),JSON.stringify({...policy,enabled}))
  const run=()=>{
    const event={hookEventName:'PostInvocation',cwd,conversationId:randomUUID(),invocationNum:1,initialNumSteps:2,modelName:'gemini'}
    const result=spawnSync(hooks.PostInvocation[0].command,{shell:true,encoding:'utf8',timeout:5000,windowsHide:true,
      env:{...process.env,USERPROFILE:home,HOME:home,ORCA_STRUCTURED_SESSION:'1'},input:JSON.stringify(event)})
    assert.equal(result.status,0,result.stderr)
    return result.stdout?JSON.parse(result.stdout):null
  }
  await write(false)
  assert.equal(run(),null)
  await write(true)
  assert.equal(run().terminationBehavior,'terminate')
  assert.equal((await readFile(journal,'utf8')).trim().split('\n').length,2)
  await rm(journal)
  await mkdir(journal)
  assert.equal(run().terminationBehavior,'terminate')
}))

test('upgrading two Codex hooks installs Stop and lets only goal shutdown pass the tool guard',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  const [{file}]=await installAgentHooks('codex',options)
  const config=JSON.parse(await readFile(file,'utf8'))
  const other={hooks:[{type:'command',command:'other-stop'}]}
  config.hooks.Stop=[other]
  await writeFile(file,JSON.stringify(config))
  assert.equal((await registrationState('codex',options)).state,'missing')
  await installAgentHooks('codex',options)
  assert.equal((await registrationState('codex',options)).state,'ready')
  const {hooks}=JSON.parse(await readFile(file,'utf8'))
  assert.deepEqual(hooks.Stop[0],other)
  const now=Date.now(),cwd=path.join(home,'project')
  const env={...process.env,HOME:home,USERPROFILE:home,ORCA_STRUCTURED_SESSION:'1'}
  await writeFile(path.join(home,'.orca-project-budget','policy.json'),JSON.stringify({
    enabled:true,updated:now,reset:now+60000,spaces:[{path:cwd,blocked:true}],
  }))
  const run=(name,fields={})=>{
    const result=spawnSync(hooks[name].at(-1).hooks[0].command,{shell:true,env,encoding:'utf8',timeout:5000,
      input:JSON.stringify({cwd,hook_event_name:name,...fields})})
    assert.equal(result.status,0,result.stderr)
    return result.stdout ? JSON.parse(result.stdout) : null
  }
  for(const status of ['blocked','paused']) {
    assert.equal(run('PreToolUse',{tool_name:'update_goal',tool_input:{status}}),null)
  }
  for(const [tool_name,tool_input] of [
    ['update_goal',{status:'complete'}],['update_goal',{status:'blocked',objective:'other'}],
    ['create_goal',{}],['mcp__other__update_goal',{status:'blocked'}],['Bash',{command:'update_goal'}],
  ]) assert.equal(run('PreToolUse',{tool_name,tool_input}).hookSpecificOutput.permissionDecision,'deny')
  assert.equal(run('Stop').continue,false)
  assert.equal(run('Stop',{cwd:home}),null)
  await removeAgentHooks('codex',options)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).hooks.Stop,[other])
}))

test('Codex Stop blocks only an active goal on the matching thread under a current policy',()=>withTempHome(async home=>{
  const cwd=path.join(home,'work'),profile=path.join(home,'orca')
  const threadId='01a26d26-f84f-7ba2-a59b-75f84bfe940b'
  const event={session_id:threadId,cwd}
  const now=Date.now(),policy={enabled:true,updated:now,spaces:[
    {path:cwd,blocked:true,resets:{codex:now+60000},blockedMinutes:{codex:300}},
  ]}
  const env={CODEX_HOME:path.join(home,'.codex'),ORCA_STRUCTURED_SESSION:'1'}
  const calls=[]
  let goal={threadId,status:'active'},thread={id:threadId,cwd}
  const options={env,profile,reload:async()=>policy,withRpc:async (codexHome,dir,use)=>{
    calls.push(codexHome)
    return use(async(method,params)=>{
      calls.push([method,params])
      if(method==='thread/goal/get') return {goal}
      if(method==='thread/read') return {thread}
      if(method==='thread/goal/set') return {goal:{threadId,status:'blocked'}}
    })
  }}
  const output=await stopCodexGoal(event,policy,options)
  assert.deepEqual(output,{continue:false,stopReason:'This project has reached its 5-hour limit. You can change the limit in Project Budget.'})
  assert.deepEqual(calls.splice(0),[env.CODEX_HOME,['thread/goal/get',{threadId}],
    ['thread/read',{threadId,includeTurns:false}],['thread/goal/set',{threadId,status:'blocked'}]])
  for(const status of ['paused','complete','blocked','budgetLimited',null]) {
    goal=status ? {threadId,status} : null
    await stopCodexGoal(event,policy,options)
    assert.deepEqual(calls.splice(0),[env.CODEX_HOME,['thread/goal/get',{threadId}]])
  }
  goal={threadId,status:'active'}
  assert.equal(await stopCodexGoal(event,policy,{...options,reload:async()=>({...policy,enabled:false})}),undefined)
  thread={id:threadId,cwd:home}
  assert.match((await stopCodexGoal(event,policy,options)).systemMessage,/Pause/)
  assert.ok(!calls.splice(0).some(call=>call[0]==='thread/goal/set'))
  for(const input of [{...policy,enabled:false},{...policy,updated:now-61000},
    {...policy,spaces:[{path:cwd,blocked:true,resets:{codex:now}}]}]) {
    assert.equal(await stopCodexGoal(event,input,options),undefined)
  }
  assert.equal(await stopCodexGoal(event,policy,{...options,env:{}}),undefined)
  assert.equal(await stopCodexGoal({...event,cwd:home},policy,options),undefined)
  await stopCodexGoal({...event,session_id:'invalid'},policy,options)
  await stopCodexGoal(event,policy,{...options,env:{...env,CODEX_HOME:path.join(profile,'managed')}})
  assert.deepEqual(calls,[])
  const failed=await stopCodexGoal(event,{...policy,language:'ko'},{...options,withRpc:async()=>{throw Error('offline')}})
  assert.equal(failed.continue,false)
  assert.match(failed.systemMessage,/일시 정지/)
}))

test('Codex denies retries and interrupts only the verified running Orca turn after blocking its goal',()=>withTempHome(async home=>{
  const cwd=path.join(home,'project'), profile=path.join(home,'orca')
  const sessionId=randomUUID(),threadId=randomUUID(),turnId=randomUUID()
  const env={ORCA_AGENT_SESSION_ID:sessionId,ORCA_STRUCTURED_SESSION:'1',CODEX_HOME:path.join(home,'.codex')}
  const now=Date.now(),policy={enabled:true,updated:now,spaces:[{path:cwd,blocked:true,resets:{codex:now+60000}}]}
  const event={session_id:threadId,turn_id:turnId,cwd,tool_name:'Bash'}
  const current={ok:true,providerSession:{key:'session_id',id:threadId},
    page:{sessionId,working:true,fence:7,latestTurn:{turn:{turnId,state:'running'}}}}
  const calls=[]
  let history=current
  const connect=async()=>async(method,params)=>{
    calls.push({method,params})
    if(method==='agentSession.history')return history
    return {ok:true,value:{cancelled:true,turnId}}
  }
  const withRpc=async(_home,_cwd,use)=>use(async(method,params)=>{
    calls.push({method,params})
    if(method==='thread/read')return {thread:{id:threadId,cwd}}
    return {goal:{status:method==='thread/goal/get'?'active':'blocked',threadId}}
  })
  const opts={env,profile,connect,withRpc,reload:async()=>policy}
  const result=await guardCodexTool(event,policy,opts)
  assert.equal(result.hookSpecificOutput.permissionDecision,'deny')
  assert.equal(Object.hasOwn(result,'continue'),false)
  assert.deepEqual(calls.map(x=>x.method),['agentSession.history','thread/goal/get','thread/read','thread/goal/set','agentSession.cancel'])
  assert.deepEqual(calls[0].params,{sessionId,direction:'tail',limit:1})
  assert.deepEqual(calls[3].params,{threadId,status:'blocked'})
  const {envelope,turnId:cancelled}=calls[4].params
  assert.equal(cancelled,turnId)
  assert.equal(envelope.sessionId,sessionId)
  assert.equal(envelope.expectedRuntimeFence,7)
  assert.match(envelope.clientOperationId,/^\d{13}-[a-f0-9]{32}$/)
  assert.equal(envelope.payloadFingerprint,createHash('sha256').update(JSON.stringify({
    fields:{turnId},method:'agentSession.cancel',sessionId,
  })).digest('hex'))
  calls.length=0
  for(const mismatch of [{page:{...current.page,sessionId:randomUUID()}},{providerSession:{key:'session_id',id:randomUUID()}},
    {page:{...current.page,working:false}},{page:{...current.page,fence:0}},
    {page:{...current.page,latestTurn:{turn:{turnId:randomUUID(),state:'running'}}}}]){
    history={...current,...mismatch}
    const rejected=await guardCodexTool(event,policy,opts)
    assert.equal(rejected.hookSpecificOutput.permissionDecision,'deny')
    assert.match(rejected.hookSpecificOutput.permissionDecisionReason,/Do not retry/)
    assert.deepEqual(calls.splice(0).map(x=>x.method),['agentSession.history'])
  }
  history=current
  assert.equal(await guardCodexTool(event,{...policy,enabled:false},opts),undefined)
  assert.equal(await guardCodexTool({...event,tool_name:'update_goal',tool_input:{status:'blocked'}},policy,opts),undefined)
  const failed=await guardCodexTool(event,policy,{...opts,connect:async()=>{throw Error('unavailable')}})
  assert.equal(failed.hookSpecificOutput.permissionDecision,'deny')
  const terminal=await guardCodexTool(event,policy,{...opts,env:{ORCA_TERMINAL_HANDLE:'t'}})
  assert.equal(terminal.hookSpecificOutput.permissionDecision,'deny')
  assert.deepEqual(calls,[])
  assert.equal(await guardCodexTool(event,policy,{...opts,reload:async()=>({...policy,enabled:false})}),undefined)
  assert.deepEqual(calls.map(x=>x.method),['agentSession.history'])
}))

async function cliFixture(home) {
  const cwd=path.join(home,'project'),profile=path.join(home,'orca'),directory=path.join(home,'.orca-project-budget')
  const threadId=randomUUID(),turnId=randomUUID(),terminal='term_'+randomUUID(),incarnationId=randomUUID()
  const pane={handle:terminal,incarnationId,tabId:randomUUID(),leafId:randomUUID(),worktreeId:'project',
    connected:true,writable:true,orphaned:false,executionHostId:'local',agentIdentity:'codex'}
  const env={CODEX_HOME:path.join(home,'.codex'),ORCA_TERMINAL_HANDLE:terminal,ORCA_WORKTREE_ID:pane.worktreeId,
    ORCA_TAB_ID:pane.tabId,ORCA_PANE_KEY:pane.tabId+':'+pane.leafId}
  const file=path.join(env.CODEX_HOME,'sessions','2026','12','13','rollout-test-'+threadId+'.jsonl')
  const event={session_id:threadId,turn_id:turnId,transcript_path:file,cwd,tool_name:'exec_command'}
  const now=Date.now(),policy={enabled:true,updated:now,spaces:[{path:cwd,blocked:true,resets:{codex:now+60000}}]}
  const records=[
    {type:'session_meta',payload:{id:threadId,source:'cli'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:turnId}},
    {type:'turn_context',payload:{turn_id:turnId,cwd}},
  ]
  const save=rows=>writeFile(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  await mkdir(directory)
  await mkdir(path.dirname(file),{recursive:true})
  await save(records)
  const calls=[]
  const proc={foregroundProcess:'codex',foregroundProcessEvidence:{ptyId:terminal,ptyIncarnationId:incarnationId}}
  const send={handle:terminal,accepted:true,writeSettlement:{outcome:'accepted'}}
  const call=async(method,params)=>{
    calls.push({method,params})
    if(method==='terminal.list')return {terminals:[pane]}
    if(method==='terminal.inspectProcess')return {process:proc}
    if(method==='terminal.send')return {send}
    if(method==='thread/read')return {thread:{id:threadId,cwd}}
    if(method==='thread/goal/get'||method==='thread/goal/set')
      return {goal:{status:method==='thread/goal/get'?'active':'blocked',threadId}}
    throw Error('Unexpected method '+method)
  }
  const opts={env,profile,directory,connect:async()=>call,withRpc:async(_home,_cwd,use)=>use(call),reload:async()=>policy}
  const run=(changes={},options={})=>guardCodexTool({...event,...changes},policy,{...opts,...options})
  return {run,calls,env,policy,profile,terminal,incarnationId,pane,proc,send,records,save,threadId,turnId}
}

test('Codex terminal blocks the Goal before sending a single Esc for parallel denied tools',()=>withTempHome(async home=>{
  const {run,calls,terminal,incarnationId,threadId}=await cliFixture(home)
  const results=await Promise.all([run(),run({tool_name:'apply_patch'})])
  for(const result of results)assert.equal(result.hookSpecificOutput.permissionDecision,'deny')
  const sent=calls.filter(c=>c.method==='terminal.send')
  assert.deepEqual(sent.map(c=>c.params),[{terminal,expectedIncarnationId:incarnationId,text:'\u001b',requireWriteSettlement:true}])
  const goal=calls.find(c=>c.method==='thread/goal/set')
  assert.deepEqual(goal.params,{threadId,status:'blocked'})
  assert.ok(calls.indexOf(goal)<calls.indexOf(sent[0]))
  assert.deepEqual(calls.find(c=>c.method==='terminal.inspectProcess').params,
    {terminal,expectedIncarnationId:incarnationId,scanChildProcesses:true})
  assert.equal(calls.some(c=>c.method.startsWith('agentSession.')),false)
}))

test('Codex terminal denies without typing in stale, remote, background or unverified sessions',()=>withTempHome(async home=>{
  const {run,calls,env,pane,proc,records,save,send,turnId}=await cliFixture(home)
  const denied=async(...args)=>{
    const result=await run(...args)
    assert.equal(result.hookSpecificOutput.permissionDecision,'deny')
    assert.match(result.hookSpecificOutput.permissionDecisionReason,/Do not retry/)
    assert.ok(!calls.splice(0).some(c=>c.method==='terminal.send'))
  }
  for (const changes of [{ORCA_TAB_ID:randomUUID()},{ORCA_PANE_KEY:'other'},{ORCA_WORKTREE_ID:'other'},
    {ORCA_AGENT_SESSION_ID:randomUUID()},{ORCA_STRUCTURED_SESSION:'1'},{ORCA_TERMINAL_HANDLE:'active'}])
    await denied({},{env:{...env,...changes}})
  for (const changes of [{agentIdentity:'claude'},{executionHostId:'remote'},{connected:false},{writable:false},
    {orphaned:true},{incarnationId:randomUUID()},{handle:'term_'+randomUUID()}]) {
    const original={...pane}
    Object.assign(pane,changes)
    await denied()
    Object.assign(pane,original)
  }
  for (const changes of [{transcript_path:undefined},{turn_id:randomUUID()},{session_id:randomUUID()},
    {cwd:path.join(records[2].payload.cwd,'other')}])await denied(changes)
  await denied({},{profile:env.CODEX_HOME})
  const original={...proc}
  for(const changes of [{foregroundProcess:'pwsh'},{foregroundProcessEvidence:null},
    {foregroundProcessEvidence:{...original.foregroundProcessEvidence,ptyId:'other'}}]){
    Object.assign(proc,changes)
    await denied()
    Object.assign(proc,original)
  }
  for(const type of ['task_complete','turn_aborted','task_started']){
    await save([...records,{type:'event_msg',payload:{type,turn_id:type==='task_started'?randomUUID():turnId}}])
    await denied()
  }
  await save([{...records[0],payload:{...records[0].payload,source:'exec'}},...records.slice(1)])
  await denied()
  await save(records)
  send.accepted=false
  assert.match((await run()).hookSpecificOutput.permissionDecisionReason,/Do not retry/)
  assert.equal(calls.filter(c=>c.method==='terminal.send').length,1)
}))

test('Codex terminal rechecks the active turn and quota after the Goal RPC',()=>withTempHome(async home=>{
  const {run,calls,policy,records,save}=await cliFixture(home)
  const withRpc=async()=>{
    await save([...records,{type:'event_msg',payload:{type:'turn_aborted'}}])
    return true
  }
  assert.equal((await run({},{withRpc})).hookSpecificOutput.permissionDecision,'deny')
  await save(records)
  let reads=0
  const reload=async()=>++reads===1?policy:{...policy,enabled:false}
  assert.equal(await run({},{reload,withRpc:async()=>true}),undefined)
  assert.equal(calls.some(c=>c.method==='terminal.send'),false)
}))

test('Codex terminal automatically reclaims only stale empty turn locks',()=>withTempHome(async home=>{
  const directory=path.join(home,'.orca-project-budget')
  await mkdir(directory)
  const lock=i=>path.join(directory,'codex-stop-'+String(i).repeat(64)+'.lock')
  const old=new Date(Date.now()-120000)
  for(const i of [1,2,3]){
    await writeFile(lock(i),i===2?'keep':'')
    if(i!==3)await utimes(lock(i),old,old)
  }
  await pruneAfterUpgrade({home,profile:path.join(home,'orca'),env:{}})
  await assert.rejects(stat(lock(1)),{code:'ENOENT'})
  assert.equal(await readFile(lock(2),'utf8'),'keep')
  assert.equal(await readFile(lock(3),'utf8'),'')
}))

test('hook upgrades keep the commands already loaded by live chats executable',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{},getOldestStart:async()=>0}
  const {directory,guard,relative,target}=await agentHookDefinition('codex',home)
  const oldGuard=guard+'\n// Previous release fixture.\n'
  const hash=createHash('sha256').update(oldGuard).digest('hex').slice(0,16)
  const oldName=`project-budget-${hash}.mjs`
  const oldTarget=path.join(directory,oldName)
  const agents=['codex','claude','antigravity']
  for(const agent of agents) {
    const [{file,error}]=await installAgentHooks(agent,options)
    assert.equal(error,undefined)
    const settings=await readFile(file,'utf8')
    await writeFile(file,settings.replaceAll(relative,oldName))
  }
  await writeFile(oldTarget,oldGuard)
  for(const agent of agents) {
    const [updated]=await installAgentHooks(agent,options)
    assert.equal(updated.error,undefined)
    assert.equal(updated.changed,true)
    assert.equal((await registrationState(agent,options)).state,'ready')
  }
  assert.equal(await readFile(oldTarget,'utf8'),oldGuard)
  await removeAgentHooks('claude',options)
  assert.ok((await cleanupGuards(options)).kept.includes(oldTarget))
  for(const agent of agents) {
    const {command}=await agentHookDefinition(agent,home)
    const result=spawnSync(command.replace(relative,oldName),{shell:true,encoding:'utf8',timeout:5000,
      env:{...process.env,HOME:home,USERPROFILE:home,ORCA_STRUCTURED_SESSION:'1'},
      input:JSON.stringify({cwd:home,hookEventName:agent==='antigravity'?'PreInvocation':'UserPromptSubmit'})})
    assert.equal(result.status,0,result.stderr)
    assert.equal(result.stderr,'')
  }
  const afterRestart={...options,getOldestStart:async()=>Date.now()+5000}
  assert.deepEqual((await pruneAfterUpgrade(afterRestart)).deleted,[oldTarget])
  assert.equal(await readFile(target,'utf8'),guard)
  assert.deepEqual((await pruneAfterUpgrade(afterRestart)).deleted,[])
  for(const agent of ['codex','antigravity']) await removeAgentHooks(agent,options)
  assert.deepEqual((await cleanupGuards(options)).deleted,[])
  assert.deepEqual((await pruneAfterUpgrade(afterRestart)).deleted,[target])
}))

test('removing one agent keeps the retired command until processes started before removal exit',()=>withTempHome(async home=>{
  const opts={home,profile:path.join(home,'orca'),env:{},getOldestStart:async()=>0}
  const {directory,relative}=await agentHookDefinition('codex',home)
  const [{file:active}]=await installAgentHooks('claude',opts)
  const custom={...opts,targetHome:path.join(home,'custom')}
  const [{file}]=await installAgentHooks('codex',custom)
  const name='project-budget-'+createHash('sha256').update('retired').digest('hex').slice(0,16)+'.mjs'
  const retired=path.join(directory,name)
  await writeFile(retired,'retired')
  await writeFile(file,(await readFile(file,'utf8')).replaceAll(relative,name))
  const before=Date.now()-60000
  const {utimes}=await import('node:fs/promises')
  await utimes(active,new Date(before),new Date(before))
  assert.equal((await removeAgentHooks('codex',custom))[0].removed,true)
  const live={...opts,getOldestStart:async()=>before+30000}
  assert.deepEqual((await cleanupGuards(live)).deleted,[])
  assert.deepEqual((await pruneAfterUpgrade(live)).deleted,[])
  assert.equal(await readFile(retired,'utf8'),'retired')
  assert.deepEqual((await pruneAfterUpgrade({...opts,getOldestStart:async()=>Infinity})).deleted,[retired])
  assert.equal((await registrationState('claude',opts)).state,'ready')
}))

test('last removal protects custom references, altered scripts and unverifiable launchers',()=>withTempHome(async home=>{
  const opts={home,profile:path.join(home,'orca'),env:{},getOldestStart:async()=>Infinity}
  const {target,directory}=await agentHookDefinition('codex',home)
  const custom={...opts,targetHome:path.join(home,'custom')}
  const [{file}]=await installAgentHooks('codex',custom)
  const config=JSON.parse(await readFile(file,'utf8'))
  const manual={type:'command',command:'node "'+target+'" codex'}
  config.hooks.UserPromptSubmit.push({hooks:[manual]})
  await writeFile(file,JSON.stringify(config))
  const extras=['project-budget-aaaaaaaaaaaaaaaa.mjs','weekly-budget-0123456789abcdef.cmd']
  for(const name of extras)await writeFile(path.join(directory,name),'modified')
  assert.equal((await removeAgentHooks('codex',custom))[0].removed,true)
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).hooks.UserPromptSubmit,[{hooks:[manual]}])
  for(const result of [await cleanupGuards(opts),await pruneAfterUpgrade(opts),await cleanupGuards({...opts,pruneUnused:true})]){
    assert.deepEqual(result.deleted,[])
    assert.ok(result.kept.includes(target))
  }
  for(const name of extras)assert.equal(await readFile(path.join(directory,name),'utf8'),'modified')
}))

test('automatic cleanup waits for the last custom registration to upgrade',()=>withTempHome(async home=>{
  let checks=0
  const options={home,profile:path.join(home,'orca'),env:{},getOldestStart:async()=>{checks++;return Infinity}}
  const custom={...options,targetHome:path.join(home,'custom')}
  const {directory,relative,target,guard}=await agentHookDefinition('codex',home)
  const [{file}]=await installAgentHooks('codex',options)
  const [{file:other}]=await installAgentHooks('claude',custom)
  const oldName='project-budget-'+createHash('sha256').update('old').digest('hex').slice(0,16)+'.mjs'
  const previous=path.join(directory,oldName)
  await writeFile(previous,'old')
  for (const settings of [file,other]) {
    await writeFile(settings,(await readFile(settings,'utf8')).replaceAll(relative,oldName))
  }
  assert.equal((await installAgentHooks('codex',options))[0].changed,true)
  assert.equal(await readFile(previous,'utf8'),'old')
  assert.equal(checks,0)
  const before=await readFile(file,'utf8')
  assert.equal((await installAgentHooks('claude',custom))[0].changed,true)
  assert.equal(checks,1)
  await assert.rejects(readFile(previous),{code:'ENOENT'})
  assert.equal(await readFile(target,'utf8'),guard)
  assert.equal(await readFile(file,'utf8'),before)
  assert.equal((await installAgentHooks('claude',custom))[0].changed,false)
  assert.equal(checks,1)
}))

test('automatic cleanup defers on scan failure, unreadable settings or a concurrent registration',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{},getOldestStart:async()=>Infinity}
  const {directory,target,guard,relative}=await agentHookDefinition('codex',home)
  const [{file}]=await installAgentHooks('codex',options)
  const oldName='project-budget-'+createHash('sha256').update('old').digest('hex').slice(0,16)+'.mjs'
  const previous=path.join(directory,oldName)
  await writeFile(previous,'old')
  await writeFile(file,(await readFile(file,'utf8')).replaceAll(relative,oldName))
  const [update]=await installAgentHooks('codex',{...options,getOldestStart:async()=>{throw Error('unavailable')}})
  assert.equal(update.changed,true)
  assert.equal(update.error,undefined)
  assert.equal(await readFile(previous,'utf8'),'old')
  const [other]=await agentHookFiles('claude',options)
  await mkdir(path.dirname(other),{recursive:true})
  await writeFile(other,'{ invalid')
  assert.equal(await pruneAfterUpgrade(options),null)
  await writeFile(other,'{}')
  const raced=await pruneAfterUpgrade({...options,getOldestStart:async()=>{
    await writeFile(other,JSON.stringify({command:'node '+oldName}))
    return Infinity
  }})
  assert.deepEqual(raced.deleted,[])
  assert.deepEqual((await pruneAfterUpgrade(options)).deleted,[])
  await writeFile(other,'{}')
  await writeFile(target,'broken')
  assert.deepEqual((await pruneAfterUpgrade(options)).deleted,[])
  await writeFile(target,guard)
  assert.deepEqual((await pruneAfterUpgrade(options)).deleted,[previous])
}))

test('Codex approval is limited to reviewed hashes from the registered user hook file',()=>withTempHome(async home=>{
 const profile=path.join(home,'orca')
 const [{file}]=await installAgentHooks('codex',{home,profile,env:{}})
 const {command}=await agentHookDefinition('codex',home)
 const make=(key,eventName,sourcePath=file)=>({key,eventName,sourcePath,command,source:'user',handlerType:'command',
   enabled:true,isManaged:false,async:false,matcher:null,currentHash:'sha256:'+'1'.repeat(64),trustStatus:'untrusted'})
 const prompt=make('budget-prompt','userPromptSubmit'), tool=make('budget-tool','preToolUse')
 const stop=make('budget-stop','stop')
 const hooks=[prompt,tool,stop,{...make('other-command','userPromptSubmit'),command:'irrelevant'},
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
       {codexHome,key:stop.key,hash:stop.currentHash},
     ])
     writes.push(params)
     for(const hook of hooks) if(Object.hasOwn(params.edits[0].value,hook.key)) hook.trustStatus='trusted'
   })
 }})
 const reviewed=await approval.review()
 assert.deepEqual(reviewed.profiles[0].hooks.map(hook=>hook.key),['budget-prompt','budget-tool','budget-stop'])
 assert.equal(writes.length,0)
 tool.currentHash='sha256:'+'2'.repeat(64)
 assert.deepEqual(await approval.approve(reviewed),{approved:0,failed:1})
 assert.equal(writes.length,0)
 assert.deepEqual(await approval.approve(await approval.review()),{approved:1,failed:0})
 assert.deepEqual(writes[0].edits,[{keyPath:'hooks.state',mergeStrategy:'upsert',value:{
   'budget-prompt':{trusted_hash:prompt.currentHash},'budget-tool':{trusted_hash:tool.currentHash},
   'budget-stop':{trusted_hash:stop.currentHash},
 }}])
 assert.equal((await approval.review()).profiles.length,0)
 stop.enabled=false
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

test('registration repairs misplaced, filtered and async hooks and preserves other commands',()=>withTempHome(async home=>{
  const options={home,profile:path.join(home,'orca'),env:{}}
  for(const agent of ['codex','claude','antigravity']){
    const [{file}]=await installAgentHooks(agent,options)
    const {relative,command}=await agentHookDefinition(agent,home)
    const old=command.replace(relative,'project-budget-1234567890abcdef.mjs')
    const config=JSON.parse(await readFile(file,'utf8'))
    const key=agent==='antigravity'?'orca-project-budget':'hooks'
    const other={type:'command',command:'foreign-hook'}
    const owned={type:'command',command:old}
    const hooks=config[key]
    hooks.UnusedEvent=[{hooks:[owned,other]},owned]
    hooks.Retired=[{hooks:[owned]}]
    await writeFile(file,JSON.stringify(config))
    assert.equal((await registrationState(agent,options)).state,'missing')
    hooks.PreToolUse=[
      {matcher:'Bash',hooks:[{...owned,command},other]},
      {hooks:[{...owned,async:true},{...owned,enabled:false},{...owned,timeout:17},owned]},
    ]
    if(agent==='antigravity')hooks.PreInvocation=[{...owned,async:true},other]
    await writeFile(file,JSON.stringify(config))
    const [result]=await installAgentHooks(agent,options)
    assert.equal(result.changed,true)
    assert.equal((await registrationState(agent,options)).state,'ready')
    const raw=await readFile(file,'utf8')
    const after=JSON.parse(raw)[key]
    assert.deepEqual(after.UnusedEvent,[{hooks:[other]}])
    assert.equal(after.Retired,undefined)
    assert.deepEqual(after.PreToolUse,[{matcher:'Bash',hooks:[other]},{hooks:[{type:'command',command,timeout:17}]}])
    if(agent==='antigravity')assert.deepEqual(after.PreInvocation,[other,{type:'command',command}])
    assert.equal((await installAgentHooks(agent,options))[0].changed,false)
    assert.equal(await readFile(file,'utf8'),raw)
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
  assert.deepEqual(result.deleted,[])
  assert.deepEqual(new Set(result.kept),new Set([target,legacy,old,extra]))
  await writeFile(extraFile,'{}')
  await writeFile(claudeFile,'{ broken')
  result=await cleanupGuards({...options,extraFiles:[extraFile]})
  assert.deepEqual(result.deleted,[])
  assert.deepEqual(new Set(result.kept),new Set([target,legacy,old,extra]))
  for(const file of [policyFile,journalFile,ledgerFile]) assert.equal(await readFile(file,'utf8'),'{}')
}))

test('explicit pruning verifies hashes and protects registered, custom and manually referenced versions',()=>withTempHome(async home=>{
  const profile=path.join(home,'orca'),options={home,profile,env:{}}
  const {directory,target,relative}=await agentHookDefinition('codex',home)
  const [{file}]=await installAgentHooks('codex',options)
  const [{file:custom}]=await installAgentHooks('claude',{...options,targetHome:path.join(home,'custom')})
  const [other]=await agentHookFiles('antigravity',options)
  const createVersion=async text=>{
    const name='project-budget-'+createHash('sha256').update(text).digest('hex').slice(0,16)+'.mjs'
    await writeFile(path.join(directory,name),text)
    return name
  }
  const unused=await createVersion('unused'),used=await createVersion('used')
  const manual=await createVersion('manual'),modified=await createVersion('modified')
  await writeFile(path.join(directory,modified),'edited')
  await writeFile(custom,(await readFile(custom,'utf8')).replaceAll(relative,used))
  await mkdir(path.dirname(other),{recursive:true})
  await writeFile(other,'{ invalid')
  await assert.rejects(cleanupGuards({...options,pruneUnused:true}))
  assert.equal(await readFile(path.join(directory,unused),'utf8'),'unused')
  await writeFile(other,JSON.stringify({custom:[{command:'node '+manual}]}))
  const before=await readFile(file,'utf8')
  const result=await cleanupGuards({...options,pruneUnused:true})
  assert.deepEqual(result.deleted,[path.join(directory,unused)])
  assert.deepEqual(new Set(result.kept),new Set([target,...[used,manual,modified].map(name=>path.join(directory,name))]))
  assert.equal(await readFile(file,'utf8'),before)
  assert.equal((await registrationState('codex',options)).state,'ready')
  const cli=fileURLToPath(new URL('../setup-hooks.mjs',import.meta.url))
  const env={...process.env,HOME:home,USERPROFILE:home,ORCA_USER_DATA_PATH:profile}
  for(const name of ['CODEX_HOME','CLAUDE_CONFIG_DIR','GEMINI_HOME'])delete env[name]
  const run=(...args)=>spawnSync(process.execPath,[cli,'--prune-unused',...args],{env,encoding:'utf8',windowsHide:true})
  assert.equal(run('--remove').status,2)
  await createVersion('unused')
  const pruned=run()
  assert.equal(pruned.status,0,pruned.stderr)
  await assert.rejects(readFile(path.join(directory,unused)),{code:'ENOENT'})
  assert.equal(await readFile(path.join(directory,used),'utf8'),'used')
}))

test('failed reapproval preserves recovery for a rejected write or a lost reply across restarts',async()=>{
  for(const mode of ['conflict','lost-reply','success']) await withTempHome(async home=>{
    const options={home,env:{},profile:path.join(home,'orca')}
    const [{file}]=await installAgentHooks('codex',options)
    const {command,directory}=await agentHookDefinition('codex',home)
    const ledger=path.join(directory,'codex-trust.json')
    const previous='sha256:'+'0'.repeat(64), old='sha256:'+'1'.repeat(64), next='sha256:'+'2'.repeat(64)
    const state={key0:{trusted_hash:previous}}
    const hooks=['userPromptSubmit','preToolUse','stop'].map((eventName,i)=>({
      eventName,key:'key'+i,command,currentHash:old,sourcePath:file,source:'user',handlerType:'command',
      enabled:true,isManaged:false,async:false,
    }))
    let offline=false
    const withRpc=async(codexHome,cwd,run)=>run(async(method,params)=>{
      if(offline)throw Error('unavailable')
      if(method==='hooks/list')return {data:[{cwd,errors:[],hooks:hooks.map(h=>({...h,
        trustStatus:state[h.key]?.trusted_hash===h.currentHash?'trusted':'modified'}))}]}
      if(method==='config/read')return {layers:[{name:{type:'user',file:path.join(codexHome,'config.toml')},
        version:'v1',config:{hooks:{state:structuredClone(state)}}}]}
      assert.equal(method,'config/batchWrite')
      for(const edit of params.edits){
        if(edit.keyPath==='hooks.state'){
          if(edit.value.key0.trusted_hash===next && mode==='conflict')throw Error('conflict')
          Object.assign(state,edit.value)
          if(edit.value.key0.trusted_hash===next && mode==='lost-reply'){
            offline=true
            throw Error('timeout')
          }
        } else {
          const key=JSON.parse(edit.keyPath.slice('hooks.state.'.length))
          if(edit.value===null)delete state[key]
          else state[key]=edit.value
        }
      }
    })
    const approval=codexHookApproval({...options,withRpc})
    assert.equal((await approval.approve(await approval.review())).approved,1)
    for(const h of hooks)h.currentHash=next
    assert.equal((await approval.approve(await approval.review())).approved,mode==='success'?1:0)
    const records=JSON.parse(await readFile(ledger,'utf8'))
    assert.equal(records.length,3)
    for(const item of records){
      assert.equal(item.hash,mode==='success'?next:old)
      assert.equal(item.pendingHash,mode==='lost-reply'?next:undefined)
    }
    offline=false
    const restarted=codexHookApproval({...options,withRpc})
    assert.deepEqual(await restarted.revoke(),{revoked:3,failed:0,trustLeft:0})
    assert.deepEqual(state,{key0:{trusted_hash:previous}})
  })
})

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
  await assert.rejects(codexHookApproval({...options,withRpc:async()=>{throw Error('codexMissing')}}).review(),{message:'codexMissing'})
  const hooks=['userPromptSubmit','preToolUse','stop'].map((eventName,index)=>({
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
  for(const name of ['CODEX_HOME','CLAUDE_CONFIG_DIR','GEMINI_HOME']) delete env[name]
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
  const options={home,profile:path.join(home,'orca'),env:{},getOldestStart:async()=>Infinity}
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
