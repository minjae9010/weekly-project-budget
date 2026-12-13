import {test,assert} from 'orca/testing'
import {mkdtemp,mkdir,writeFile,appendFile,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {tokenScanner} from './token-budgets.mjs'
import {reasonFor} from './guard.mjs'

test('Claude usage is deduplicated and expires with the Claude account window',async()=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'weekly-budget-test-'))
 try {
  const claude=path.join(temp,'claude'),project=path.join(temp,'project')
  await mkdir(claude)
  const now=Date.now(),timestamp=new Date(now).toISOString()
  const row={type:'assistant',cwd:project,timestamp,message:{id:'response',usage:{input_tokens:12,output_tokens:3,cache_read_input_tokens:5}}}
  const reset=now+86400000
  const cfile=path.join(claude,'log.jsonl')
  await writeFile(cfile,JSON.stringify(row)+'\n')
  const scan=tokenScanner({claude}),spaces=[{path:project,projectId:'p'}]
  assert.deepEqual((await scan('claude',spaces,{reset},now)).used,{p:20})
  assert.deepEqual((await scan('claude',[{path:path.toNamespacedPath(project),projectId:'p'}],{reset},now)).used,{p:20})
  row.message.usage.output_tokens=6
  await appendFile(cfile,JSON.stringify(row)+'\n')
  assert.deepEqual((await scan('claude',spaces,{reset},now)).used,{p:23})
  const elsewhere={...row,cwd:path.join(temp,'unmapped'),message:{id:'elsewhere',usage:{input_tokens:7}}}
  const newer={...row,timestamp:new Date(now+1000).toISOString(),message:{id:'newer',usage:{output_tokens:5}}}
  await writeFile(path.join(claude,'copy.jsonl'),[row,elsewhere,newer].map(r=>JSON.stringify(r)).join('\n')+'\n')
  assert.deepEqual(await scan('claude',spaces,{reset},now),{used:{p:23},total:30,reset})
  assert.deepEqual(await scan('claude',spaces,{reset},now+1000),{used:{p:28},total:35,reset})
  assert.deepEqual(await scan('claude',spaces,{reset},now+1000,now+1),{used:{p:5},total:5,reset})
  assert.deepEqual((await scan('claude',spaces,{reset:reset+7*86400000},reset+1000)).used,{})
  const policy={updated:now,enabled:true,reset:now+10000,resets:{claude:now+1000},spaces:[{path:project,blocked:false,agents:{claude:true}}]}
  assert.ok(reasonFor(policy,project,{ORCA_TERMINAL_HANDLE:'t'},now,'claude'))
  assert.equal(reasonFor(policy,project,{ORCA_TERMINAL_HANDLE:'t'},now,'gemini'),undefined)
 } finally {await rm(temp,{recursive:true,force:true})}
})

test('Claude token scanner scopes 5-hour windows separately from weekly windows',async()=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'weekly-budget-5h-'))
 try {
  const claude=path.join(temp,'claude'),project=path.join(temp,'project')
  await mkdir(claude)
  const now=Date.now()
  const oldRow={type:'assistant',cwd:project,timestamp:new Date(now-24*3600000).toISOString(),
    message:{id:'old',usage:{input_tokens:100}}}
  const recentRow={type:'assistant',cwd:project,timestamp:new Date(now-30*60000).toISOString(),
    message:{id:'recent',usage:{input_tokens:25}}}
  await writeFile(path.join(claude,'log.jsonl'),[oldRow,recentRow].map(r=>JSON.stringify(r)).join('\n')+'\n')
  const scan=tokenScanner({claude}),spaces=[{path:project,projectId:'p'}]
  const weekScan=await scan('claude',spaces,{reset:now+3*86400000,minutes:10080},now)
  const fiveHourScan=await scan('claude',spaces,{reset:now+2*3600000,minutes:300},now)
  assert.deepEqual(weekScan.used,{p:125})
  assert.deepEqual(fiveHourScan.used,{p:25})
 } finally {await rm(temp,{recursive:true,force:true})}
})
