import {assert, test} from 'orca/testing'
import {accountUsageFrom} from './orca-account-usage.mjs'

test('uses valid Orca windows, skips placeholder errors and deduplicates bucket summaries', () => {
  const now = 1000
  const weekly = {usedPercent: 65, windowMinutes: 10080, resetsAt: 2000}
  const rateLimits = {
    claude: {
      status: 'error', error: 'Claude usage updates the next time Claude runs.',
      session: {usedPercent: 0, windowMinutes: 300, resetsAt: null},
    },
    antigravity: {
      status: 'ok', weekly,
      session: {usedPercent: 20, windowMinutes: 300, resetsAt: now},
      buckets: [{...weekly, group: 'Gemini Models'}],
    },
  }
  assert.deepEqual(accountUsageFrom(rateLimits, now), {
    claude: {state:'pending', windows:[]},
    antigravity: {state:'ok', windows:[{percent:65, minutes:10080, reset:2000, group:'Gemini Models'}]},
  })
  rateLimits.claude = {
    status: 'ok', weekly,
    session: {usedPercent: 12, windowMinutes: 300, resetsAt: null},
  }
  assert.deepEqual(accountUsageFrom(rateLimits, now).claude.windows, [
    {percent:12, minutes:300, reset:null, group:null},
    {percent:65, minutes:10080, reset:2000, group:null},
  ])
})
