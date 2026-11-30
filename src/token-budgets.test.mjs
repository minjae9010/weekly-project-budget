import {test,assert} from 'orca/testing'
import {mkdtemp,mkdir,writeFile,appendFile,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {tokenScanner,weekBounds} from './token-budgets.mjs'
import {reasonFor} from './guard.mjs'

test('Claude and Gemini usage is deduplicated and expires on Monday',async()=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'weekly-budget-test-'))
 try {
  const claude=path.join(temp,'claude'),gemini=path.join(temp,'gemini'),project=path.join(temp,'project')
  const chats=path.join(gemini,'sample','chats')
  await mkdir(chats,{recursive:true});await mkdir(claude)
  const now=Date.now(),timestamp=new Date(now).toISOString()
  const row={type:'assistant',cwd:project,timestamp,message:{id:'response',usage:{input_tokens:12,output_tokens:3,cache_read_input_tokens:5}}}
  const cfile=path.join(claude,'log.jsonl')
  await writeFile(cfile,JSON.stringify(row)+'\n')
  await writeFile(path.join(gemini,'sample','.project_root'),project)
  const msg={type:'gemini',id:'abc',timestamp,tokens:{total:47}}
  await writeFile(path.join(chats,'session-t.jsonl'),JSON.stringify(msg)+'\n'+JSON.stringify(msg)+'\n')
  const scan=tokenScanner({claude,gemini}),spaces=[{path:project,projectId:'p'}]
  assert.deepEqual((await scan('claude',spaces,now)).used,{p:20})
  row.message.usage.output_tokens=6
  await appendFile(cfile,JSON.stringify(row)+'\n')
  assert.deepEqual((await scan('claude',spaces,now)).used,{p:23})
  assert.deepEqual((await scan('gemini',spaces,now)).used,{p:47})
  assert.deepEqual((await scan('claude',spaces,weekBounds(now).reset+1000)).used,{})
  const policy={updated:now,enabled:true,reset:now+10000,resets:{claude:now+1000,gemini:now+1000},spaces:[{path:project,blocked:false,agents:{claude:true,gemini:false}}]}
  assert.ok(reasonFor(policy,project,{ORCA_TERMINAL_HANDLE:'t'},now,'claude'))
  assert.equal(reasonFor(policy,project,{ORCA_TERMINAL_HANDLE:'t'},now,'gemini'),undefined)
 } finally {await rm(temp,{recursive:true,force:true})}
})
