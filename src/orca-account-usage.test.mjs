import {assert, test} from 'orca/testing'
import {accountKeysFrom, accountUsageFrom, connectedAgentsFrom} from './orca-account-usage.mjs'

test('usage recovery identifies account changes without storing identifiers',()=>{
  const keys=accountKeysFrom({codex:{activeAccountId:'active'},claude:{activeAccountId:'claude-a'}})
  assert.match(keys.codex,/^[a-f0-9]{64}$/)
  assert.deepEqual(accountKeysFrom({}),{})
  const read=accountKeysFrom({rateLimits:{codex:{status:'ok',usageMetadata:{readingAccount:{accountId:'active'}}}}})
  assert.equal(keys.codex,read.codex)
  assert.notEqual(keys.claude,accountKeysFrom({claude:{activeAccountId:'claude-b'}}).claude)
  const system=id=>accountKeysFrom({codex:{activeAccountId:null,systemDefault:{providerAccountId:id}}}).codex
  assert.notEqual(system('first'),system('second'))
})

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

test('detects only connected agents from Orca accounts.list payload', () => {
  assert.deepEqual(connectedAgentsFrom({
    codex: {accounts: [], systemDefault: {hasAuth: false}},
    claude: {accounts: []},
    antigravity: {accounts: [], currentAccount: null},
    rateLimits: {
      codex: {status: 'unavailable'},
      claude: {status: 'unavailable', error: 'Not signed in'},
      antigravity: {status: 'unavailable'},
    },
  }), [])

  assert.deepEqual(connectedAgentsFrom({
    codex: {accounts: [], systemDefault: {hasAuth: true}},
    claude: {accounts: []},
    antigravity: {accounts: [], currentAccount: {email: 'user@example.com'}},
    rateLimits: {
      codex: {status: 'ok'},
      claude: {status: 'error', error: 'Claude usage updates the next time Claude runs.'},
      antigravity: {status: 'ok'},
    },
  }), ['codex', 'claude', 'antigravity'])

  assert.deepEqual(connectedAgentsFrom({
    codex: {accounts: []},
    claude: {accounts: []},
    antigravity: {accounts: []},
    rateLimits: {
      codex: {status: 'unavailable'},
      claude: {status: 'ok', usageMetadata: {credentialSource: 'credentials-file'}},
      antigravity: {status: 'unavailable'},
    },
  }), ['claude'])
})
