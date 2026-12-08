import {test, assert} from 'orca/testing'
import {openBudgetPanel} from './open-budget-panel.mjs'

const cli = '/mock/orca'
function cliError(code) {
  return Object.assign(Error(code), {stdout:JSON.stringify({ok:false, error:{code}})})
}

test('opening the budget uses the bundled command against the local Orca desktop', async () => {
  const calls = []
  await openBudgetPanel({cli, run:async (file, args, options) => { calls.push({file,args,options}) }})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, cli)
  assert.deepEqual(calls[0].args, ['plugin','open','local.weekly-project-budget','--panel',
    'weekly-project-budget','--environment','local','--json'])
  assert.equal(calls[0].options.windowsHide, true)
})

test('a missing folder install falls back to the published plugin', async () => {
  const keys = []
  await openBudgetPanel({cli, run:async (_file, args) => {
    keys.push(args[2])
    if (keys.length === 1) throw cliError('plugin_not_found')
  }})
  assert.deepEqual(keys, ['local.weekly-project-budget', 'minjae9010.weekly-project-budget'])
})

test('a desktop error does not try a second plugin', async () => {
  let calls = 0
  await assert.rejects(() => openBudgetPanel({cli, run:async () => {
    calls++
    throw cliError('no_workspace')
  }}), /no_workspace/)
  assert.equal(calls, 1)
})
