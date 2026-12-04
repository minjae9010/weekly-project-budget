import {assert,test} from 'orca/testing'
import path from 'node:path'
import {assignAntigravityUsage} from './antigravity.mjs'
import {denialOutput} from './guard.mjs'

test('Antigravity splits observed deltas by model pool and starts fresh after reset', () => {
  const cwd = path.resolve('fixture')
  const spaces = [{path:cwd,projectId:'p'}]
  const reading = (percent, observedAt, reset=5000) => ({state:'ok', observedAt,
    windows:[{percent,minutes:10080,reset,group:'Gemini Models'}]})
  const events = [
    {at:120,cwd,pool:'gemini'}, {at:130,cwd,pool:'claude-gpt'},
    {at:140,cwd:path.resolve('unmapped'),pool:'gemini'},
  ]
  const baseline=assignAntigravityUsage({},reading(50,100),events,spaces)
  assert.deepEqual(baseline.gemini.projects,{})
  const stable=assignAntigravityUsage(baseline,reading(50,125),events,spaces)
  const split=assignAntigravityUsage(stable,reading(58,150),events,spaces)
  assert.deepEqual(split.gemini.projects,{p:4})
  const corrected=assignAntigravityUsage(split,reading(57,160),events,spaces)
  assert.deepEqual(corrected.gemini.projects,{p:4})
  assert.equal(corrected.gemini.percent,57)
  assert.deepEqual(assignAntigravityUsage(corrected,reading(0,5100,10000),events,spaces).gemini.projects,{})
})

test('Antigravity denies before model invocation and before tools with its event-specific outputs', () => {
  assert.deepEqual(denialOutput('antigravity','PreInvocation','budget reached'),{
    terminationBehavior:'terminate',injectSteps:[{errorMessage:{userMessage:'budget reached'}}],
  })
  assert.deepEqual(denialOutput('antigravity','PreToolUse','budget reached'),{decision:'deny',reason:'budget reached'})
})
