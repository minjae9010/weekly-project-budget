import path from 'node:path'
import os from 'node:os'
import { estimate, scanner, recordAccount } from './usage.mjs'
import { readAccountLimits } from './account.mjs'
import * as guard from './guard.mjs'
import { tokenAgents, tokenScanner } from './token-budgets.mjs'
import { readOrcaAccountUsage } from './orca-account-usage.mjs'
import { antigravityWindowKey, assignAntigravityUsage, projectPercent, readInvocations } from './antigravity.mjs'
import { cleanupGuards, installAgentHooks, isInsideProfile, pruneAfterUpgrade, registrationState, removeAgentHooks } from './setup.mjs'
import { codexHookApproval } from './codex-hooks.mjs'
import { randomUUID } from 'node:crypto'
import { openBudgetPanel } from './open-budget-panel.mjs'

let timer
const supportedAgents = ['codex', ...tokenAgents, 'antigravity']
// 패널에 그대로 전달할 수 있는 Codex 실행 파일 오류 코드입니다.
const codexErrors = ['codexMissing', 'orcaManagedHome']
const errorCode = error => error instanceof Error ? error.message : String(error)
const {denialMessage, antigravityPool} = guard
const periodKey = minutes => minutes === 10080 ? 'weekly' : minutes === 300 ? '5h' : `${minutes}m`
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'group'
const claudeWindowKey = window => window.group ? `${slug(window.group)}:${periodKey(window.minutes)}` : periodKey(window.minutes)
const sortWindows = (a, b) => a.minutes - b.minutes || (a.group || '').localeCompare(b.group || '')
// 연속 실패 횟수에 따라 10초에서 시작해 최대 5분까지 늘어나는 재시도 간격입니다.
export const accountRetryDelay = failures => Math.min(300000, 10000 * 2 ** Math.min(Math.max(failures, 1) - 1, 5))
export default function activate(orca) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(),'.codex')
  const scan = scanner(codexHome)
  // CODEX_HOME이 Orca 관리 폴더를 가리키면 그 안의 세션 기록은 읽지 않습니다.
  const safeScan = async () => await isInsideProfile(codexHome) ? [] : scan()
  let nextGuardCleanup = 0
  // 네이티브 훅 가드가 설치된 경우에만 정책 파일을 씁니다.
  const writePolicy = async policy => {
    if (typeof guard.hasInstalledGuard === 'function' && !await guard.hasInstalledGuard()) return
    await guard.savePolicy(policy)
    if (Date.now() >= nextGuardCleanup) {
      nextGuardCleanup = Date.now()+60000
      await pruneAfterUpgrade()
    }
  }
  return start(orca, safeScan, writePolicy, readAccountLimits, tokenScanner(), readOrcaAccountUsage)
}
export function start(orca, scan, writePolicy = async()=>{}, readAccount = null, scanTokens = null, readOrcaUsage = null,
  scanInvocations = readInvocations, installHooks = installAgentHooks, hookApproval = null,
  removeHooks = removeAgentHooks, cleanGuards = cleanupGuards, checkHooks = registrationState) {
  let codexError = ''
  hookApproval ??= codexHookApproval()
  let hookReview = null
  let language = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('ko') ? 'ko' : 'en'
  orca.commands.register('budget.open', async (_args, {signal}) => {
    const started = Date.now()
    try {
      await openBudgetPanel({signal})
      orca.log(`Opened Project Budget in ${Date.now() - started}ms`)
    } catch (error) {
      if (signal.aborted) {
        orca.log(`Opening Project Budget was cancelled after ${Date.now() - started}ms`)
        return
      }
      // 실패 원인을 진단할 수 있도록 하위 프로세스 오류 정보(코드·시그널·종료 코드·stderr 앞부분)를 함께 남깁니다.
      const cause = error?.cause
      const detail = cause ? [
        cause.code != null ? `code=${cause.code}` : '',
        cause.signal ? `signal=${cause.signal}` : '',
        cause.killed ? 'killed' : '',
        typeof cause.stderr === 'string' && cause.stderr.trim() ? `stderr=${cause.stderr.trim().slice(0, 300)}` : '',
        typeof cause.stdout === 'string' && cause.stdout.trim() ? `stdout=${cause.stdout.trim().slice(0, 300)}` : '',
        cause.path ? `path=${cause.path}` : '',
      ].filter(Boolean).join(' ') : ''
      orca.log(`Could not open Project Budget: ${errorCode(error)}${detail ? ` (${detail})` : ''}`)
      return language === 'ko'
        ? '예산 패널을 열 수 없습니다. 워크스페이스를 연 뒤 오른쪽 사이드바에서 Project Budget을 선택하세요.'
        : 'Could not open the budget panel. Open a workspace and select Project Budget in the right sidebar.'
    }
  })
  async function updateStatusLabel() {
    if (orca.host.has('statusBar.update')) {
      const korean = language === 'ko'
      await orca.host.call('statusBar.update', {id:'budget', text:korean ? '주간 예산' : 'Weekly budget',
        tooltip:korean ? '프로젝트 예산 열기' : 'Open Project Budget'}).catch(()=>{})
    }
  }
  let shares={}
  let windowLimits={}
  const tokens={}
  const tokensByWindow={}
  let account=null, accountWindows={}, nextRead=0, accountFailures=0
  let directCodexUntil = 0
  let accountUsage = {}, orcaConnected = null, nextOrcaRead = 0
  let confirmedClaude = null
  let savedUsage = ''
  const accountKeys = {}, switchedAt = {}
  let antigravityWindows = {}
  let enabledAgents = {codex: true, claude: true, antigravity: true}
  let limits = {}, spaces = [], sample = {reset:0, account:null, used:{}}, codexSamples = {}, error = '', ready = false
  let queue = Promise.resolve()
  const serial = job => { const running = queue.then(job); queue = running.catch(()=>{}); return running }
  const cap = (id,agent='codex') => (agent==='codex'?limits[id]:shares[agent]?.[id]) ?? 20
  // 기본 모드에서는 주간 한도만 적용하고, 세부 설정을 켠 경우 창별 켜기/끄기와 배분율을 따릅니다.
  function windowRule(id, agent, key, minutes) {
    const base = cap(id, agent)
    const custom = windowLimits[agent]?.[id]
    if (!custom?.custom) return { enabled: minutes === 10080, limit: base }
    const entry = custom.windows?.[key]
    if (entry && typeof entry.enabled === 'boolean' && Number.isInteger(entry.limit) && entry.limit >= 1 && entry.limit <= 100) {
      return entry
    }
    return { enabled: minutes === 10080, limit: base }
  }
  const hasCustomLimits = (id, agent) => windowLimits[agent]?.[id]?.custom === true
  const activeAntigravityEntries = (now = Date.now()) => Object.entries(antigravityWindows)
    .filter(([, window]) => window.reset > now)
    .map(([key, window]) => ({
      key,
      window,
      minutes: window.minutes ?? (key.endsWith(':5h') ? 300 : 10080),
      group: window.group ?? (key.startsWith('gemini') ? 'Gemini Models' : key.startsWith('claude-gpt') ? 'Claude and GPT models' : null),
    }))
  const claudeActiveWindows = (now = Date.now()) => (confirmedClaude?.windows ?? [])
    .filter(w => w.reset && w.reset > now)
    .map(w => ({...w, key: claudeWindowKey(w)}))
    .sort(sortWindows)
  const claudeWeek = (now = Date.now()) => claudeActiveWindows(now).find(w => w.minutes === 10080 && !w.group)
  function claudeWindowShare(id, window) {
    const data = window ? (tokensByWindow.claude?.[window.key] ?? (window.key === 'weekly' ? tokens.claude : null)) : null
    if (!window || !data || data.reset !== window.reset) return null
    // Keep the account percentage paired with the last successful token split.
    const percent = data.error ? data.accountPercent : window.percent
    if (!Number.isFinite(percent)) return null
    if (percent === 0) return 0
    return data.total > 0 ? percent * ((data.used[id] || 0) / data.total) : null
  }
  function claudeShare(id) {
    return claudeWindowShare(id, claudeWeek())
  }
  function codexWindowBudgets(id, now = Date.now()) {
    const keys = new Set([...Object.keys(accountWindows), ...Object.keys(codexSamples)])
    const list = []
    for (const key of keys) {
      const acc = accountWindows[key]
      const est = codexSamples[key]
      const reset = (est?.reset > now ? est.reset : 0) || (acc?.reset > now ? acc.reset : 0)
      if (!reset) continue
      const minutes = acc?.minutes ?? est?.minutes ?? (key === '5h' ? 300 : 10080)
      const hasAccount = acc?.reset > now || est?.account != null
      const used = hasAccount ? (est?.used?.[id] || 0) : null
      const rule = windowRule(id, 'codex', key, minutes)
      const isBlocked = enabledAgents.codex === true && rule.enabled && used !== null && used >= rule.limit && reset > now
      list.push({ key, minutes, group: null, used, limit: rule.limit, enabled: rule.enabled, blocked: isBlocked, reset })
    }
    return list.sort(sortWindows)
  }
  function claudeWindowBudgets(id, now = Date.now()) {
    return claudeActiveWindows(now).map(window => {
      const used = claudeWindowShare(id, window)
      const rule = windowRule(id, 'claude', window.key, window.minutes)
      const isBlocked = enabledAgents.claude === true && rule.enabled && used !== null && used >= rule.limit && window.reset > now
      return { key: window.key, minutes: window.minutes, group: window.group ?? null, used,
        limit: rule.limit, enabled: rule.enabled, blocked: isBlocked, reset: window.reset }
    })
  }
  function antigravityWindowBudgets(id, now = Date.now()) {
    const byKey = new Map()
    for (const entry of activeAntigravityEntries(now)) {
      const used = Object.hasOwn(entry.window.projects, id) ? projectPercent(entry.window, id) : null
      const rule = windowRule(id, 'antigravity', entry.key, entry.minutes)
      const isBlocked = enabledAgents.antigravity === true && rule.enabled && used !== null && used >= rule.limit && entry.window.reset > now
      byKey.set(entry.key, {
        key: entry.key, minutes: entry.minutes, group: entry.group, used,
        limit: rule.limit, enabled: rule.enabled, blocked: isBlocked, reset: entry.window.reset,
      })
    }
    // 아직 호출 기록이 없는 활성 Antigravity 한도 창도 세부 설정에 표시할 수 있도록 포함합니다.
    for (const window of accountUsage.antigravity?.windows ?? []) {
      if (!Number.isFinite(window.minutes) || window.minutes <= 0 || !window.reset || window.reset <= now) continue
      const pool = window.group ? antigravityPool(window.group) : 'all'
      if (!pool) continue
      const key = antigravityWindowKey(pool, window.minutes)
      if (byKey.has(key)) continue
      const rule = windowRule(id, 'antigravity', key, window.minutes)
      byKey.set(key, {
        key, minutes: window.minutes, group: window.group ?? null, used: null,
        limit: rule.limit, enabled: rule.enabled, blocked: false, reset: window.reset,
      })
    }
    return [...byKey.values()].sort(sortWindows)
  }
  function windowsFor(id, agent, now = Date.now()) {
    if (agent === 'codex') return codexWindowBudgets(id, now)
    if (agent === 'claude') return claudeWindowBudgets(id, now)
    if (agent === 'antigravity') return antigravityWindowBudgets(id, now)
    return []
  }
  function blockingWindow(id, agent, now = Date.now()) {
    if (enabledAgents[agent] !== true) return null
    return windowsFor(id, agent, now).reduce((latest, w) =>
      w.blocked && (!latest || w.reset > latest.reset) ? w : latest, null)
  }
  function codexAccountSummary(now = Date.now()) {
    const live = Object.values(codexSamples)
      .filter(w => w.reset > now && w.account != null)
      .map(w => ({ percent: w.account, minutes: w.minutes, reset: w.reset, group: null }))
      .sort(sortWindows)
    if (live.length) return { state: 'ok', windows: live }
    return null
  }
  function resolvedConnectedAgents() {
    if (!orcaConnected) return undefined
    const set = new Set(orcaConnected)
    if (directCodexUntil > Date.now()) set.add('codex')
    return supportedAgents.filter(agent => set.has(agent))
  }
  const snapshot = () => {
    const now = Date.now()
    const codexAccount = codexAccountSummary(now)
    const usageOut = {
      ...(accountUsage.claude ? { claude: accountUsage.claude } : {}),
      ...(accountUsage.antigravity ? { antigravity: accountUsage.antigravity } : {}),
      ...(codexAccount ? { codex: codexAccount } : {}),
    }
    const connectedAgents = resolvedConnectedAgents()
    return {
      enabledAgents,
      ...(connectedAgents ? { connectedAgents } : {}),
      ready, error, reset: sample.reset, account: sample.account,
      accountUsage: usageOut,
      projects: [...new Set(spaces.map(s=>s.projectId))].map(id=>{
        const group = spaces.filter(s=>s.projectId===id)
        const codexList = codexWindowBudgets(id, now)
        const claudeList = claudeWindowBudgets(id, now)
        const agList = antigravityWindowBudgets(id, now)
        const agMeasured = agList.filter(w => w.minutes === 10080 && w.used !== null)
        const busiest = agMeasured.sort((a,b)=>(b.used - a.used) || (b.reset - a.reset))[0]
        const agents = Object.fromEntries(tokenAgents.map(a=>[a,{
          used: claudeShare(id),
          reset: claudeWeek(now)?.reset || 0,
          limit: cap(id,a),
          blocked: claudeList.some(w => w.blocked),
          error: Object.values(tokensByWindow[a] ?? {}).find(w => w.error)?.error || tokens[a]?.error || '',
        }]))
        const antigravity = {
          used: busiest ? busiest.used : null,
          limit: cap(id,'antigravity'),
          blocked: agList.some(w => w.blocked),
          reset: busiest?.reset || 0,
        }
        return {
          id,
          name: group[0].project || group[0].name,
          limit: cap(id),
          used: sample.used[id] || 0,
          blocked: codexList.some(w => w.blocked),
          agents,
          antigravity,
          windows: { codex: codexList, claude: claudeList, antigravity: agList },
          customLimits: {
            codex: hasCustomLimits(id, 'codex'),
            claude: hasCustomLimits(id, 'claude'),
            antigravity: hasCustomLimits(id, 'antigravity'),
          },
        }
      }),
    }
  }
  const publish = () => orca.panels.post('budget.changed',snapshot())
  // Recover amounts, never a block decision. Limits, toggles and expiry are
  // evaluated again for every policy, including the first after an update.
  function restoreUsage(data) {
    if (data?.version!==1) return
    const now=Date.now()
    for (const agent of ['codex','claude']) {
      if (typeof data.keys?.[agent]==='string') accountKeys[agent]=data.keys[agent]
      if (Number.isFinite(data.since?.[agent])) switchedAt[agent]=data.since[agent]
    }
    for (const [key,win] of Object.entries(data.codex ?? {})) {
      if (win?.reset>now && Number.isFinite(win.account) && win.minutes>0 && win.used) codexSamples[key]=win
    }
    const windows=[]
    tokensByWindow.claude={}
    for (const item of Array.isArray(data.claude) ? data.claude : []) {
      const {window,split}=item ?? {}
      if (!(window?.reset>now) || split?.reset!==window.reset || !split.used || !Number.isFinite(split.accountPercent)) continue
      windows.push(window)
      tokensByWindow.claude[claudeWindowKey(window)]=split
    }
    if (windows.length) confirmedClaude={state:'ok',windows}
  }
  async function persistUsage(now) {
    const codex=Object.fromEntries(Object.entries(codexSamples).filter(([,win])=>win.reset>now && Number.isFinite(win.account)))
    const claude=[]
    for (const {key,minutes,group,reset} of claudeActiveWindows(now)) {
      const split=tokensByWindow.claude?.[key]
      if (split?.reset!==reset || !Number.isFinite(split.accountPercent)) continue
      const {used,total,accountPercent}=split
      claude.push({window:{minutes,group:group ?? null,reset,percent:accountPercent},split:{reset,accountPercent,total,used}})
    }
    const data={version:1,keys:{...accountKeys},since:{...switchedAt},codex,claude}
    const encoded=JSON.stringify(data)
    if (encoded===savedUsage) return
    await orca.storage.set('projectUsage',data)
    savedUsage=encoded
  }
  async function syncAccounts(keys) {
    for (const agent of ['codex','claude']) {
      const key=keys?.[agent]
      if (!key || key===accountKeys[agent]) continue
      if (accountKeys[agent]) {
        switchedAt[agent]=Date.now()
        if (agent==='codex') {
          account=null
          accountWindows={}
          codexSamples={}
          nextRead=directCodexUntil=0
          await orca.storage.set('accountWindow',null)
          await orca.storage.set('accountWindows',{})
        } else {
          confirmedClaude=null
          tokensByWindow.claude={}
          delete tokens.claude
        }
      }
      accountKeys[agent]=key
    }
  }
  async function updateOrcaUsage() {
    if (!readOrcaUsage || Date.now() < nextOrcaRead) return
    nextOrcaRead = Date.now() + 30000
    try {
      const result = await readOrcaUsage()
      await syncAccounts(result?.accountKeys)
      accountUsage = result || {}
      if (result?.codex?.state === 'ok' && !result.codex.observedAt) {
        accountUsage = {...accountUsage, codex:{...result.codex, observedAt:Date.now()}}
      }
      if (result?.claude?.state === 'ok') confirmedClaude = result.claude
      if (Array.isArray(result?.connected)) orcaConnected = result.connected
    } catch {
      const unavailable = {state:'unavailable', windows:[]}
      accountUsage = {claude:unavailable, antigravity:unavailable}
    }
    if (accountUsage.antigravity?.state === 'ok') {
      try {
        const windows=assignAntigravityUsage(antigravityWindows,accountUsage.antigravity,await scanInvocations(),spaces)
        if(windows !== antigravityWindows) {
          await orca.storage.set('antigravityWindows',windows)
          antigravityWindows=windows
        }
      } catch { /* Keep the last confirmed budget on transient failures. */ }
    }
  }
  async function enforce() {
    // Installed native hooks read this boolean first, then the selected agent's blocked flag.
    const enabled = Object.values(enabledAgents).some(Boolean)
    const now = Date.now()
    await writePolicy({enabled, language, reset:sample.reset, resets:Object.fromEntries(tokenAgents.map(a=>[a,tokens[a]?.reset||0])),spaces:spaces.map(s=>{
      const blockedWindows = supportedAgents.map(agent => [agent, blockingWindow(s.projectId,agent,now)])
      const resets = Object.fromEntries(blockedWindows.map(([agent,w]) => [agent,w?.reset || 0]))
      return {
        path:s.path,
        antigravityReset:resets.antigravity,
        resets,
        blockedMinutes:Object.fromEntries(blockedWindows.filter(([,w]) => w).map(([agent,w]) => [agent,w.minutes])),
        // Retire the top-level Codex flag. A cached pre-0.9.5 hook must not
        // interpret new policy snapshots as permission to interrupt sessions.
        agents:Object.fromEntries(blockedWindows.map(([agent,w])=>[agent,!!w])),
      }
    })})
  }
  function normalizeAccountReading(reading) {
    const at = reading?.at ?? Date.now()
    if (reading?.windows && typeof reading.windows === 'object') {
      return Object.fromEntries(Object.entries(reading.windows).map(([key, win]) => [
        key, { ...win, key, minutes: win.minutes ?? (key === '5h' ? 300 : 10080), at },
      ]))
    }
    if (Number.isFinite(reading?.reset) && Number.isFinite(reading?.percent)) {
      return { weekly: { key: 'weekly', minutes: 10080, reset: reading.reset, percent: reading.percent, at } }
    }
    return {}
  }
  async function refresh() {
    try {
      const {workspaces,truncated} = await orca.host.call('workspace.list',{})
      if(truncated) throw Error('partial')
      spaces = workspaces.filter(s=>s.projectId && (!s.hostId || s.hostId==='local'))
      await updateOrcaUsage()
      const now = Date.now()
      if(scanTokens) await Promise.all(tokenAgents.map(async a=>{
        // Keep the matching token split on a failed poll. Active windows still expire by reset time.
        if (a === 'claude' && confirmedClaude && accountUsage.claude !== confirmedClaude) return
        const windows = a === 'claude' ? claudeActiveWindows(now) : []
        const byKey = {}
        if (windows.length) {
          for (const win of windows) {
            try {
              const data = await scanTokens(a, spaces, win, accountUsage.claude?.observedAt,switchedAt[a])
              if (data.error || (!data.total && win.percent>0 && tokensByWindow[a]?.[win.key]?.total>0)) throw Error('logs')
              byKey[win.key] = { ...data, accountPercent:win.percent }
            } catch {
              const prior = tokensByWindow[a]?.[win.key]
              byKey[win.key] = win.percent===0 ? {used:{},reset:win.reset,total:0,accountPercent:0} : prior?.reset === win.reset
                ? { ...prior, error:'logs' }
                : { used:{}, reset:0, error:'logs' }
            }
          }
          tokensByWindow[a] = byKey
          const weekWin = claudeWeek(now)
          tokens[a] = (weekWin && byKey[weekWin.key]) || Object.values(byKey)[0] || { used:{}, reset:0 }
        } else {
          try {
            const single = await scanTokens(a, spaces, claudeWeek(now), accountUsage.claude?.observedAt)
            tokens[a] = single
            tokensByWindow[a] = { weekly: single }
          } catch {
            tokens[a] = { used:{}, reset:0, ...tokens[a], error:'logs' }
          }
        }
      }))
      error = ''
      let events
      try {
        events=await scan()
        if (switchedAt.codex) events=events.filter(e=>e.at>=switchedAt.codex)
      } catch {
        events=[]
        error='logs'
      }
      // Orca accounts.list가 이미 Codex 사용률을 보고하면 별도 codex.exe 실행 없이 바로 반영합니다.
      const orcaCodexWindows = accountUsage.codex?.state === 'ok'
        ? accountUsage.codex.windows.filter(w => w.reset && w.reset > Date.now() && !w.group)
        : []
      if (orcaCodexWindows.length) {
        directCodexUntil = 0
        const at = accountUsage.codex.observedAt || Date.now()
        const parsed = Object.fromEntries(orcaCodexWindows.map(win => {
          const key = periodKey(win.minutes)
          return [key, { key, minutes: win.minutes, reset: win.reset, percent: win.percent, at }]
        }))
        const nextWindows = { ...accountWindows }
        let changed = false
        for (const [key, win] of Object.entries(parsed)) {
          const prev = accountWindows[key]
          if (prev?.at === at && prev?.reset === win.reset && prev?.percent === win.percent) continue
          const next = recordAccount(prev, win, events, win.minutes * 60000, key)
          if (next === prev) continue
          nextWindows[key] = next
          changed = true
        }
        if (changed) {
          accountWindows = nextWindows
          if (nextWindows.weekly) account = nextWindows.weekly
          await orca.storage.set('accountWindows', accountWindows)
          if (account) await orca.storage.set('accountWindow', account)
        }
        codexError = ''
        accountFailures = 0
      } else if(readAccount && Date.now()>=nextRead){
        try {
          const reading=await readAccount()
          codexError=''
          accountFailures=0
          const parsed = normalizeAccountReading(reading)
          directCodexUntil = Math.min(Date.now()+90000, Math.max(0,...Object.values(parsed).map(w => w.reset)))
          const nextWindows = { ...accountWindows }
          for (const [key, win] of Object.entries(parsed)) {
            nextWindows[key] = recordAccount(accountWindows[key], win, events, win.minutes * 60000, key)
          }
          accountWindows = nextWindows
          if (nextWindows.weekly) account = nextWindows.weekly
          await orca.storage.set('accountWindows', accountWindows)
          if (account) await orca.storage.set('accountWindow', account)
          nextRead=Date.now()+60000
        } catch(e) {
          directCodexUntil = 0
          // 실행 파일을 찾지 못한 경우는 단순 지연과 구분해 패널에 경로 설정을 안내합니다.
          codexError=codexErrors.includes(errorCode(e)) ? errorCode(e) : ''
          accountFailures++
          nextRead=Date.now()+accountRetryDelay(accountFailures)
        }
      }
      const latestAt = Math.max(account?.at || 0, ...Object.values(accountWindows).map(w => w?.at || 0))
      if(readAccount && !orcaCodexWindows.length && (!latestAt || Date.now()-latestAt>90000)) error=codexError || 'delayed'
      const estimateNow = Date.now()
      const nextSamples = {}
      const discovered = new Map([['weekly', 10080]])
      for (const [key,win] of Object.entries(codexSamples)) if (win.reset>estimateNow) discovered.set(key,win.minutes)
      for (const [key, win] of Object.entries(accountWindows)) discovered.set(key, win.minutes ?? (key === '5h' ? 300 : 10080))
      for (const event of events) {
        if (event.limits) {
          for (const [key, info] of Object.entries(event.limits)) {
            if (info?.reset > estimateNow) discovered.set(key, info.minutes ?? (key === '5h' ? 300 : 10080))
          }
        }
      }
      for (const [key, minutes] of discovered) {
        const reading=accountWindows[key] ?? (key==='weekly' ? account : null)
        const est = estimate(events, spaces, estimateNow, reading, minutes * 60000, key)
        const prior=codexSamples[key]
        const samePeriod=prior?.reset>estimateNow && (!est.reset || Math.abs(est.reset-prior.reset)<=2000)
        const resetConfirmed=reading?.reset>estimateNow &&
          ((reading.percent===0 && reading.at!==prior?.zeroAt) || reading.since>prior?.since+2000)
        if (samePeriod && !resetConfirmed && !Object.keys(est.used).length && Object.keys(prior.used).length) {
          nextSamples[key]={...prior,account:Math.max(prior.account,est.account ?? 0)}
          error='logs'
        } else if (est.reset > estimateNow || key === 'weekly') {
          nextSamples[key] = { ...est, minutes, since:reading?.since ?? est.reset-minutes*60000,
            ...(reading?.percent===0 && {zeroAt:reading.at}) }
        }
      }
      codexSamples = nextSamples
      sample = nextSamples.weekly || { reset:0, account:null, used:{} }
      ready = true
      await enforce()
      await persistUsage(estimateNow)
    } catch(e) { error = String(e.message || e); ready = false }
    publish()
  }
  serial(async()=>{
    const saved = await orca.storage.get('language')
    if (saved === 'en' || saved === 'ko') language = saved
    const legacyEnabled = await orca.storage.get('enabled') !== false
    const storedAgents = await orca.storage.get('enabledAgents')
    enabledAgents = Object.fromEntries(supportedAgents.map(agent => [
      agent, typeof storedAgents?.[agent] === 'boolean' ? storedAgents[agent]
        : agent === 'antigravity' && storedAgents ? true : legacyEnabled,
    ]))
    limits = await orca.storage.get('limits') || {}
    account = await orca.storage.get('accountWindow')
    const savedAccountWindows = await orca.storage.get('accountWindows')
    accountWindows = savedAccountWindows && typeof savedAccountWindows === 'object' ? savedAccountWindows : {}
    if (account && !accountWindows.weekly) accountWindows = { ...accountWindows, weekly: { ...account, minutes: 10080 } }
    shares = await orca.storage.get('tokenShares') || {}
    windowLimits = await orca.storage.get('windowLimits') || {}
    antigravityWindows = await orca.storage.get('antigravityWindows') || {}
    restoreUsage(await orca.storage.get('projectUsage'))
    await refresh()
    await updateStatusLabel()
  })
  function projectForWorkspace(workspaceId) {
    const id=workspaceId || ''
    const listed=spaces.find(w=>w.id===id)?.projectId
    if(listed)return listed
    // Some worktree launchers pass Orca's repoId::path form instead of its listing identity.
    const separator=id.indexOf('::')
    if(separator>0){
      const repo=id.slice(0,separator), folder=id.slice(separator+2)
      return spaces.find(w=>(w.projectId===repo || w.projectId==='repo:'+repo) &&
        guard.foldPath(path.resolve(w.path))===guard.foldPath(path.resolve(folder)))?.projectId
    }
  }

  async function terminalBlockingWindow(terminalId, agent) {
    if (!terminalId || !supportedAgents.includes(agent) || !enabledAgents[agent]) return null
    const candidates=spaces.filter(w=>blockingWindow(w.projectId,agent))
    if (!candidates.length) return null
    // The prompt hook only supplies a terminal ID. Resolve it against over-budget
    // workspaces instead of assuming the focused workspace owns the terminal.
    const signal=AbortSignal.timeout(1000)
    try {
      const project=await Promise.any(candidates.map(async workspace=>{
        const {terminals}=await orca.host.call('terminal.list',{workspaceId:workspace.id},{signal})
        if (terminals.some(terminal=>terminal.id===terminalId)) return workspace.projectId
        throw Error('Terminal is outside this workspace')
      }))
      return blockingWindow(project,agent)
    } catch {
      return null
    }
  }

  orca.hooks.on('agent.launch.before',(event,next)=>{
    const project=projectForWorkspace(event.workspaceId)
    const window = project && blockingWindow(project,event.agent)
    if(window) return {deny:denialMessage(language,window.minutes)}
    return next(event)
  })
  orca.hooks.on('agent.prompt.before',async(event,next)=>{
    const window = await terminalBlockingWindow(event.terminalId,event.agent)
    if(window) return {deny:denialMessage(language,window.minutes)}
    return next(event)
  })
  orca.hooks.on('agent.tool.before',async(event,next)=>{
    // Orca runs this as a blocking hook only for Claude Code.
    if(event.agent!=='claude') return next(event)
    const project=projectForWorkspace(event.workspaceId)
    const window = project ? blockingWindow(project,'claude') : await terminalBlockingWindow(event.terminalId,'claude')
    if(window) return {deny:denialMessage(language,window.minutes)}
    return next(event)
  })
  let polling = false
  timer = setInterval(()=>{ if(!polling) { polling=true; serial(refresh).finally(()=>{polling=false}).catch(()=>{}) } },5000)
  timer.unref?.()
  orca.panels.handle('budget.get',()=>serial(snapshot))
  function checkAgent(agent) {
    if(!supportedAgents.includes(agent)) throw Error('unsupported')
  }
  orca.panels.handle('budget.hookStatus',async({agent})=>{
    checkAgent(agent)
    let status
    try {
      status=await checkHooks(agent)
    } catch(e) {
      return {state:'unknown',...(errorCode(e)==='orcaManagedHome' ? {reason:'orcaManagedHome'} : {})}
    }
    // 이전 형식(문자열 상태)도 받아들입니다.
    if(typeof status==='string') status={state:status}
    const base={
      installed:status.installed===true,
      file:status.file ?? null,
      ...(Array.isArray(status.files) ? {files:status.files} : {}),
      ...(status.reason ? {reason:status.reason} : {}),
    }
    if(status.state!=='ready' || agent!=='codex') return {...base,state:status.state}
    try {
      const review=await hookApproval.review()
      if(review.failed) return {...base,state:'unknown'}
      return {...base,state:review.profiles.length ? 'approval' : 'ready'}
    } catch(e) {
      return {...base,state:'unknown',...(codexErrors.includes(errorCode(e)) ? {reason:errorCode(e)} : {})}
    }
  })
  orca.panels.handle('budget.installHooks',({agent})=>serial(async()=>{
    checkAgent(agent)
    if(agent==='codex') hookReview=null
    let results
    try {
      results=await installHooks(agent)
    } catch(e) {
      if(errorCode(e)==='orcaManagedHome') return {registered:0,failed:1,reason:'orcaManagedHome'}
      throw e
    }
    const registered=results.filter(result=>!result.error).length
    return {registered, failed:results.length-registered}
  }))
  orca.panels.handle('budget.removeHooks',input=>serial(async()=>{
    const agents=input?.agents?.length ? input.agents : supportedAgents
    if(!Array.isArray(agents)) throw Error('unsupported')
    agents.forEach(checkAgent)
    let removed=0, failed=0, revoked=0, trustLeft=0
    if(agents.includes('codex')) {
      // 검토 토큰을 무효화하고, hooks.json에서 핸들러를 지우기 전에 승인 기록부터 되돌립니다.
      hookReview=null
      try {
        const trust=hookApproval.revoke ? await hookApproval.revoke() : {revoked:0,failed:0,trustLeft:0}
        revoked+=trust.revoked||0
        trustLeft+=trust.trustLeft||0
        // 남은 승인은 trustLeft로만 알리고, 그 수를 모를 때만 실패로 집계합니다.
        if(trust.failed && !trust.trustLeft) failed+=trust.failed
      } catch(e) {
        // 승인 기록을 되돌리지 못해도 훅 제거는 계속 진행하고 남은 승인으로 보고합니다.
        trustLeft+=1
      }
    }
    for(const agent of new Set(agents)) {
      try {
        for(const result of await removeHooks(agent)) {
          if(result.error) failed++
          else if(result.removed) removed++
        }
      } catch {
        failed++
      }
    }
    await cleanGuards().catch(()=>{})
    return {removed,failed,revoked,trustLeft}
  }))
  orca.panels.handle('budget.reviewCodexHooks',()=>serial(async()=>{
    hookReview=null
    const reviewed=await hookApproval.review()
    const token=reviewed.profiles.length ? randomUUID() : null
    if(token) hookReview={reviewed,token,expires:Date.now()+10*60*1000}
    return {token,command:reviewed.command,target:reviewed.target,failed:reviewed.failed,
      profiles:reviewed.profiles.map(({file,hooks})=>({file,hooks:hooks.map(({event,matcher})=>({event,matcher}))}))}
  }))
  orca.panels.handle('budget.approveCodexHooks',({token})=>serial(async()=>{
    if(!hookReview || hookReview.token!==token || hookReview.expires<Date.now()) throw Error('reviewAgain')
    const {reviewed}=hookReview
    hookReview=null
    return hookApproval.approve(reviewed)
  }))
  orca.panels.handle('budget.focus',(input)=>serial(async()=>{
    if ((input?.language === 'ko' || input?.language === 'en') && input.language !== language) {
      await orca.storage.set('language', input.language)
      language = input.language
      await updateStatusLabel()
    }
    const context=await orca.host.call('workspace.readContext',{})
    const id=context?.workspaceId
    if(!id) return {id:null}
    let active=spaces.find(w=>w.id===id)
    if(!active){
      const {workspaces}=await orca.host.call('workspace.list',{})
      active=workspaces.find(w=>w.id===id && (!w.hostId || w.hostId==='local'))
    }
    return {id:active?.projectId || null}
  }))
  orca.panels.handle('budget.toggle',({agent,value})=>serial(async()=>{
    if(!supportedAgents.includes(agent) || typeof value!=='boolean') throw Error('invalidToggle')
    const next = {...enabledAgents, [agent]:value}
    await orca.storage.set('enabledAgents',next)
    enabledAgents = next
    await enforce(); publish(); return snapshot()
  }))
  orca.panels.handle('budget.limit',({id,limit,agent='codex'})=>serial(async()=>{
    if(!spaces.some(s=>s.projectId===id) || !Number.isInteger(limit) || limit<1 || limit>100) throw Error('invalidLimit')
    if(agent==='codex'){
      const next = {...limits,[id]:limit}; await orca.storage.set('limits',next); limits=next
    } else {
      if(!supportedAgents.includes(agent))throw Error('unsupported')
      const next={...shares,[agent]:{...shares[agent],[id]:limit}}
      await orca.storage.set('tokenShares',next);shares=next
    }
    await enforce(); publish(); return snapshot()
  }))
  orca.panels.handle('budget.windowLimits',({id,agent,custom,windows})=>serial(async()=>{
    if(!spaces.some(s=>s.projectId===id) || typeof custom!=='boolean') throw Error('invalidLimit')
    checkAgent(agent)
    const sanitized=Object.create(null)
    if(custom) {
      if(!windows || typeof windows!=='object' || Array.isArray(windows)) throw Error('invalidLimit')
      const entries=Object.entries(windows)
      if(entries.length>24) throw Error('invalidLimit')
      for(const [key,rule] of entries) {
        if(!key || key.length>80 || /[\u0000-\u001f\u007f]/.test(key) || !rule || typeof rule!=='object' ||
          typeof rule.enabled!=='boolean' || !Number.isInteger(rule.limit) || rule.limit<1 || rule.limit>100) {
          throw Error('invalidLimit')
        }
        sanitized[key]={enabled:rule.enabled,limit:rule.limit}
      }
    }
    const agentRules={...(windowLimits[agent] || {})}
    if(custom) {
      const merged = {...agentRules[id]?.windows, ...sanitized}
      if(Object.keys(merged).length>24) throw Error('invalidLimit')
      agentRules[id]={custom:true,windows:merged}
    }
    else delete agentRules[id]
    const next={...windowLimits,[agent]:agentRules}
    await orca.storage.set('windowLimits',next)
    windowLimits=next
    await enforce(); publish(); return snapshot()
  }))

}
export function deactivate(){ clearInterval(timer) }
