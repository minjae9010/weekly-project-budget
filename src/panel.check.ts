import {defineCheck} from 'orca/testing'
import type {Agent, Budget, HookStatus} from './protocol'

const project = {id:'alpha',name:'Alpha',workspaceIds:['w-a'],limit:20}
function scenario(used:number, selectedAgent:Agent='codex', hooks:HookStatus['state']='ready') {
  const reset=1893456000000
  const usage={used:8.25,reset,limit:20,blocked:false,error:''}
  return {persisted:{plugin:{selectedAgent}},requests:{
    'budget.focus':()=>({id:'alpha'}),
    'budget.hookStatus':():HookStatus=>({state:hooks}),
    'budget.reviewCodexHooks':()=>({token:'t',target:'~/.orca-project-budget/guard.mjs',command:'node guard.mjs',failed:0,
      profiles:[{file:'~/.codex/hooks.json',hooks:[{event:'UserPromptSubmit',matcher:null},{event:'PreToolUse',matcher:null}]}]}),
    'budget.get':():Budget=>({enabledAgents:{codex:true,claude:true,antigravity:true},ready:true,error:'',reset,account:41,
      projects:[{...project,used,blocked:used>=20,agents:{claude:usage},
        antigravity:{used:24,limit:20,blocked:true,reset}}],
      accountUsage:{
        claude:{state:'pending', windows:[]},
        antigravity:{state:'ok',windows:[{percent:65,minutes:10080,reset,group:'Gemini Models'}]},
      }})
  }}
}

// 마켓플레이스 실제 패널 촬영용 영문 시나리오 헬퍼 (v0.9.0 최신 UI 기준)
const resetCodex5h = Date.UTC(2026, 11, 8, 14, 0)
const resetCodexW = Date.UTC(2026, 11, 14, 4, 59)
const resetClaude5h = Date.UTC(2026, 11, 8, 15, 0)
const resetClaudeW = Date.UTC(2026, 11, 15, 15, 0)
const resetAgy = Date.UTC(2026, 11, 15, 0, 0)
const settingsScenario = scenario(8.25)

function shotScenario(opts: {
  projectId?: string
  agent: Agent
  hooks: HookStatus
  codexUsed?: number
  codexAccount5h?: number
  codexAccountW?: number
  codexEnforce?: boolean
  claudeUsed?: number
  claudeLimit?: number
  agyUsed?: number
  agyLimit?: number
  settingsOpen?: boolean
  accountDisplayMode?: 'used' | 'remaining'
  theme?: 'light' | 'dark'
}) {
  const pid = opts.projectId ?? 'acme-web'
  const codexUsed = opts.codexUsed ?? 8.25
  const claudeUsed = opts.claudeUsed ?? 11.4
  const claudeLimit = opts.claudeLimit ?? 25
  const agyUsed = opts.agyUsed ?? 14.2
  const agyLimit = opts.agyLimit ?? 20
  return {
    theme: opts.theme ?? 'dark',
    persisted: {
      plugin: {
        selectedAgent: opts.agent,
        settingsOpen: opts.settingsOpen ?? false,
        accountDisplayMode: opts.accountDisplayMode ?? 'used',
      },
    },
    requests: {
      'budget.focus': () => ({ id: pid }),
      'budget.hookStatus': (): HookStatus => opts.hooks,
      'budget.reviewCodexHooks': () => ({
        token: 'preview-token',
        target: '~/.orca-project-budget/guard.mjs',
        command: 'node ~/.orca-project-budget/guard.mjs',
        failed: 0,
        profiles: [{
          file: '~/.codex/hooks.json',
          hooks: [
            { event: 'UserPromptSubmit', matcher: null },
            { event: 'PreToolUse', matcher: null },
          ],
        }],
      }),
      'budget.get': (): Budget => ({
        enabledAgents: { codex: opts.codexEnforce ?? true, claude: true, antigravity: true },
        connectedAgents: ['codex', 'claude', 'antigravity'],
        ready: true,
        error: '',
        reset: resetCodexW,
        account: opts.codexAccountW ?? 41,
        projects: [
          {
            id: 'acme-web',
            name: 'acme-web',
            limit: 20,
            used: codexUsed,
            blocked: codexUsed >= 20,
            agents: {
              claude: { used: claudeUsed, reset: resetClaudeW, limit: claudeLimit, blocked: claudeUsed >= claudeLimit, error: '' },
            },
            antigravity: { used: agyUsed, limit: agyLimit, blocked: agyUsed >= agyLimit, reset: resetAgy },
            customLimits: { claude: true },
            windows: {
              claude: [
                { key: '300', minutes: 300, group: null, used: 9.2, limit: 30, enabled: true, blocked: false, reset: resetClaude5h },
                { key: '10080', minutes: 10080, group: null, used: claudeUsed, limit: claudeLimit, enabled: true, blocked: false, reset: resetClaudeW },
              ],
            },
          },
          {
            id: 'analytics-api',
            name: 'analytics-api',
            limit: 20,
            used: 20,
            blocked: true,
            agents: {
              claude: { used: 17.2, reset: resetClaudeW, limit: 25, blocked: false, error: '' },
            },
            antigravity: { used: 6.1, limit: 20, blocked: false, reset: resetAgy },
          },
          {
            id: 'mobile-app',
            name: 'mobile-app',
            limit: 20,
            used: 5.4,
            blocked: false,
            agents: {
              claude: { used: 0, reset: resetClaudeW, limit: 20, blocked: false, error: '' },
            },
            antigravity: { used: 20.4, limit: 20, blocked: true, reset: resetAgy },
          },
        ],
        accountUsage: {
          codex: {
            state: 'ok',
            windows: [
              { percent: opts.codexAccount5h ?? 18, minutes: 300, reset: resetCodex5h, group: null },
              { percent: opts.codexAccountW ?? 41, minutes: 10080, reset: resetCodexW, group: null },
            ],
          },
          claude: {
            state: 'ok',
            windows: [
              { percent: 32, minutes: 300, reset: resetClaude5h, group: null },
              { percent: 54, minutes: 10080, reset: resetClaudeW, group: null },
            ],
          },
          antigravity: {
            state: 'ok',
            windows: [
              { percent: 65, minutes: 10080, reset: resetAgy, group: 'Gemini Models' },
              { percent: 24, minutes: 10080, reset: resetAgy, group: 'Claude Models' },
            ],
          },
        },
      }),
    },
  }
}

export default defineCheck({
  active: scenario(8.25),
  blocked: scenario(20),
  claude: scenario(0, 'claude', 'missing'),
  antigravity: scenario(0, 'antigravity', 'unknown'),
  codexApproval: scenario(8.25, 'codex', 'approval'),
  settings: {
    ...settingsScenario,
    persisted: {plugin:{settingsOpen:true}},
  },
  shotCodexActive: shotScenario({
    agent: 'codex',
    hooks: { state: 'ready', installed: true, file: '~/.codex/hooks.json' },
  }),
  shotCodexBlocked: shotScenario({
    projectId: 'analytics-api',
    agent: 'codex',
    codexAccount5h: 46,
    codexAccountW: 68,
    hooks: { state: 'ready', installed: true, file: '~/.codex/hooks.json' },
  }),
  shotClaudeActive: shotScenario({
    agent: 'claude',
    hooks: { state: 'ready', installed: true, file: '~/.claude/settings.json' },
  }),
  shotClaudeLight: shotScenario({
    agent: 'claude',
    theme: 'light',
    accountDisplayMode: 'remaining',
    hooks: { state: 'ready', installed: true, file: '~/.claude/settings.json' },
  }),
  shotAntigravityActive: shotScenario({
    agent: 'antigravity',
    hooks: { state: 'ready', installed: true, file: '~/.gemini/config/hooks.json' },
  }),
  shotAntigravityBlocked: shotScenario({
    projectId: 'mobile-app',
    agent: 'antigravity',
    hooks: { state: 'ready', installed: true, file: '~/.gemini/config/hooks.json' },
  }),
  shotHooksMissing: shotScenario({
    agent: 'codex',
    codexUsed: 4.7,
    codexAccount5h: 12,
    codexAccountW: 38,
    hooks: { state: 'missing', installed: false, file: '~/.codex/hooks.json' },
  }),
  shotHooksApproval: shotScenario({
    agent: 'codex',
    codexUsed: 4.7,
    codexAccount5h: 12,
    codexAccountW: 38,
    hooks: { state: 'approval', installed: true, file: '~/.codex/hooks.json' },
  }),
  shotSettingsDark: shotScenario({
    agent: 'codex',
    settingsOpen: true,
    accountDisplayMode: 'used',
    hooks: { state: 'ready', installed: true, file: '~/.codex/hooks.json' },
  }),
})
