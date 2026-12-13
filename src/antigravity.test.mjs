import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,realpath,readFile,rm,stat,writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {assignAntigravityUsage,readInvocations} from './antigravity.mjs'
import {denialOutput} from './guard.mjs'

test('Antigravity splits observed deltas by model pool and starts fresh after reset', () => {
  const cwd = path.resolve('fixture')
  const spaces = [{path:cwd,projectId:'p'}]
  const reading = (percent, observedAt, reset=5000) => ({state:'ok', observedAt,
    windows:[{percent,minutes:10080,reset,group:'Gemini Models'}]})
  const events = [
    {at:120,cwd,pool:'gemini'}, {at:130,cwd,pool:'claude-gpt'},
    {at:140,cwd:path.resolve('unmapped'),pool:'gemini'},
    {at:165,cwd,pool:'gemini'}, {at:175,cwd,pool:'gemini'},
  ]
  const baseline=assignAntigravityUsage({},reading(50,100),events,spaces)
  assert.deepEqual(baseline.gemini.projects,{})
  const stable=assignAntigravityUsage(baseline,reading(50,125),events,spaces)
  const split=assignAntigravityUsage(stable,reading(58,150),events,spaces)
  assert.deepEqual(split.gemini.projects,{p:4})
  const corrected=assignAntigravityUsage(split,reading(57,160),events,spaces)
  assert.deepEqual(corrected.gemini.projects,{p:4})
  assert.equal(corrected.gemini.percent,57)
  const rebound=assignAntigravityUsage(JSON.parse(JSON.stringify(corrected)),reading(58,170),events,spaces)
  assert.deepEqual(rebound.gemini.projects,{p:4})
  const higher=assignAntigravityUsage(rebound,reading(60,180),events,spaces)
  assert.deepEqual(higher.gemini.projects,{p:6})
  const fresh=assignAntigravityUsage(higher,reading(0,5100,10000),events,spaces)
  assert.equal(fresh.gemini.peakPercent,0)
  assert.deepEqual(fresh.gemini.projects,{})
})

test('Antigravity tracks 5-hour and weekly windows independently per model pool', () => {
  const cwd = path.resolve('fixture')
  const spaces = [{path:cwd,projectId:'p'}]
  const reading = (weeklyPercent, fiveHourPercent, observedAt) => ({
    state:'ok', observedAt,
    windows:[
      {percent:weeklyPercent, minutes:10080, reset:50000, group:'Gemini Models'},
      {percent:fiveHourPercent, minutes:300, reset:5000, group:'Gemini Models'},
    ],
  })
  const events = [{at:120,cwd:path.toNamespacedPath(cwd),pool:'gemini'}]
  const base = assignAntigravityUsage({}, reading(20, 10, 100), events, spaces)
  const next = assignAntigravityUsage(base, reading(24, 30, 150), events, spaces)
  assert.deepEqual(next.gemini.projects, {p:4})
  assert.deepEqual(next['gemini:5h'].projects, {p:20})
  assert.equal(next['gemini:5h'].minutes, 300)
})

test('Antigravity terminates at either invocation boundary and denies tools', () => {
  for(const event of ['PreInvocation','PostInvocation'])assert.deepEqual(denialOutput('antigravity',event,'budget reached'),{
    terminationBehavior:'terminate',injectSteps:[{errorMessage:{userMessage:'budget reached'}}],
  })
  assert.deepEqual(denialOutput('antigravity','PreToolUse','budget reached'),{decision:'deny',reason:'budget reached'})
})

test('Antigravity retains valid recent journal rows and defers trimming while a writer holds the lock', async()=>{
  const root=await realpath(os.tmpdir())
  const dir=await mkdtemp(path.join(root,'project-budget-journal-'))
  try {
    const file=path.join(dir,'antigravity-invocations.jsonl')
    const now=Date.now()
    const cutoff=now-8*24*60*60*1000
    const old={id:'old',cwd:dir,at:cutoff-1}
    const edge={id:'edge',cwd:dir,at:cutoff}
    const recent={id:'recent',cwd:dir,at:now-1000}
    const raw=[JSON.stringify(old),'null','bad',JSON.stringify(edge),JSON.stringify(recent),JSON.stringify(recent),''].join('\n')
    await writeFile(file,raw)
    await writeFile(file+'.lock','active writer')
    assert.deepEqual(await readInvocations({file,now}),[edge,recent])
    assert.equal(await readFile(file,'utf8'),raw)
    await rm(file+'.lock')
    assert.deepEqual(await readInvocations({file,now}),[edge,recent])
    assert.equal(await readFile(file,'utf8'),[JSON.stringify(edge),JSON.stringify(recent),''].join('\n'))
    if(process.platform!=='win32') assert.equal((await stat(file)).mode & 0o777,0o600)
  } finally {
    const target=await realpath(dir)
    if(path.dirname(target)===root && path.basename(target).startsWith('project-budget-journal-'))
      await rm(target,{recursive:true,force:true})
  }
})
