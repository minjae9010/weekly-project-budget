import {
  atom, read, set, env, on, plugin, Stack, Row, Select, Card, Text, Badge,
  Heading, Progress, KeyValue, Collapsible, Input, Button, Switch, Callout,
  EmptyState, Spinner, Tabs, Tab, Separator, RadioGroup, type PanelContext, type Tone,
} from 'orca'
import type {
  AccountUsage, Agent, Budget, CodexHookReview, HookReason, HookRemovalResult, HookStatus,
  WindowBudget, WindowLimitRule,
} from './protocol'
import { copyFor, errorText, languageOf } from './strings'

const data = atom<Budget | null>(null)
const focused = atom(''), override = atom('')
const provider = atom<Agent>('selectedAgent', 'codex', {persist: 'plugin'})
const settingsOpen = atom('settingsOpen', false, {persist: 'plugin'})
type AccountDisplayMode = 'used' | 'remaining'
const accountDisplay = atom<AccountDisplayMode>('accountDisplayMode', 'used', {persist: 'plugin'})
const shareDraft = atom<string | null>(null)
type WindowDraftEntry = {enabled:boolean; limit:string}
type WindowDraft = {custom:boolean; windows:Record<string,WindowDraftEntry>}
const windowDraft = atom<WindowDraft | null>(null)
const expanded = atom(false), busy = atom(false)
type HookRegistration = {registered:number;failed:number;reason?:HookReason}
const hookResult = atom<Partial<Record<Agent,HookRegistration>>>({})
const codexReview = atom<CodexHookReview | null>(null)
const codexApproval = atom<{approved:number;failed:number} | null>(null)
const codexReviewError = atom(false)
/** What the worker last said about this agent's hooks; `checking` keeps the previous state on screen. */
type HookView = {
  state: HookStatus['state'] | null; checking: boolean
  installed?: boolean; file?: string | null; files?: string[]; reason?: HookReason
}
const hookStatus = atom<Partial<Record<Agent, HookView>>>({})
const hookStates: readonly HookStatus['state'][] = ['missing', 'approval', 'ready', 'unknown']
const hookReasons: readonly HookReason[] = ['codexMissing', 'orcaManagedHome']
// 훅 제거는 두 번 눌러야 실행됩니다. 확인 중인 범위(에이전트 하나 또는 전체)를 기억합니다.
const removeConfirm = atom<Agent | 'all' | null>(null)
const removal = atom<{scope: Agent | 'all'; result: HookRemovalResult} | null>(null)
const hookRequests: Record<Agent, number> = {codex: 0, claude: 0, antigravity: 0}
let panelSignal: AbortSignal | undefined
type Notice = { success: 'saved' | 'on' | 'off' | 'windowLimitsSaved' | 'windowLimitsReset' } | { error: string }
const notice = atom<Notice | null>(null)
const providers = [
  {value: 'codex', label: 'Codex'}, {value: 'claude', label: 'Claude Code'},
  {value: 'antigravity', label: 'Antigravity'},
] as const
function visibleProvidersOf(d: Budget | null) {
  if (!d?.connectedAgents) return providers
  return providers.filter(option => d.connectedAgents!.includes(option.value))
}
const selectedAgent = (): Agent => {
  const id = read(provider)
  const visible = visibleProvidersOf(read(data))
  if (visible.some(option => option.value === id)) return id
  if (visible.length) return visible[0].value
  return providers.some(option => option.value === id) ? id : 'codex'
}

function selectedProject() {
  const projects = read(data)?.projects
  return projects?.find(p => p.id === read(override)) || projects?.find(p => p.id === read(focused))
}
function clearProjectEdits() {
  set(shareDraft, null)
  set(windowDraft, null)
  set(expanded, false)
  set(notice, null)
}
const errorMessage = (e: unknown) => e instanceof Error ? e.message : String(e)

function applyBudgetUpdate(update: Budget) {
  const previousAgent = selectedAgent()
  set(data, update)
  const visible = visibleProvidersOf(update)
  if (visible.length && !visible.some(option => option.value === read(provider))) {
    const next = visible[0].value
    set(provider, next)
    if (next !== previousAgent) {
      clearProjectEdits()
      if (!read(settingsOpen)) void loadHookStatus(next)
    }
  }
}

export function setup(ctx: PanelContext) {
  panelSignal = ctx.signal
  let revision = 0, receivedUpdate = false
  async function syncFocus() {
    const current = ++revision
    try {
      const {id} = await plugin.request('budget.focus', {language: languageOf(env.locale)})
      if (current !== revision || ctx.signal.aborted || (id || '') === read(focused)) return
      set(focused, id || '')
      set(override, '')
      clearProjectEdits()
    } catch (e) {
      if (current === revision && !ctx.signal.aborted) set(notice, {error: errorMessage(e)})
    }
  }
  ctx.subscriptions.push(on('workspace.changed', syncFocus))
  ctx.subscriptions.push(plugin.on('budget.changed', update => {
    receivedUpdate = true
    applyBudgetUpdate(update)
  }))
  void syncFocus()
  if (!read(settingsOpen)) void loadHookStatus(selectedAgent())
  void plugin.request('budget.get').then(update => {
    if (!receivedUpdate && !ctx.signal.aborted) applyBudgetUpdate(update)
  }).catch(e => { if (!ctx.signal.aborted) set(notice, {error: errorMessage(e)}) })
}

async function act(run: () => Promise<Budget>, success: Extract<Notice, {success: string}>['success']) {
  if (read(busy)) return
  set(busy, true)
  set(notice, null)
  const project = selectedProject()?.id, agent = selectedAgent()
  const sameView = () => project === selectedProject()?.id && agent === selectedAgent()
  try {
    applyBudgetUpdate(await run())
    if (sameView()) {
      if (success === 'saved') set(shareDraft, null)
      if (success === 'windowLimitsSaved' || success === 'windowLimitsReset') set(windowDraft, null)
      set(notice, {success})
    }
  } catch (e) {
    if (sameView()) set(notice, {error: errorMessage(e)})
  } finally {
    set(busy, false)
  }
}

/**
 * Each agent keeps its own answer, and only the newest request per agent may write it, so a slow
 * answer for one tab never lands on another and an older answer never replaces a newer one.
 */
async function loadHookStatus(agent: Agent) {
  const request = ++hookRequests[agent]
  const previous = read(hookStatus)[agent]
  set(hookStatus, {...read(hookStatus), [agent]: {...previous, state: previous?.state ?? null, checking: true}})
  let state: HookStatus['state'] = 'unknown'
  let result: HookStatus | undefined
  try {
    result = await plugin.request('budget.hookStatus', {agent})
    if (hookStates.includes(result?.state)) state = result.state
  } catch { /* shown as unknown with a retry */ }
  if (request !== hookRequests[agent] || panelSignal?.aborted) return
  const reason = result?.reason && hookReasons.includes(result.reason) ? result.reason : undefined
  set(hookStatus, {...read(hookStatus), [agent]: {state, checking: false, installed: result?.installed === true,
    file: typeof result?.file === 'string' ? result.file : null,
    files: Array.isArray(result?.files) ? result.files.filter(file => typeof file === 'string') : [],
    ...(reason ? {reason} : {})}})
  if (agent === 'codex' && state !== 'approval') {
    set(codexReview, null)
    set(codexReviewError, false)
  }
  return state
}

async function registerChatHooks(agent:Agent) {
  if (read(busy)) return
  set(busy,true)
  set(notice,null)
  set(removal,null)
  set(removeConfirm,null)
  if(agent==='codex') clearCodexReview()
  try {
    const result = await plugin.request('budget.installHooks',{agent})
    set(hookResult,{...read(hookResult),[agent]:result})
  } catch {
    set(hookResult,{...read(hookResult),[agent]:{registered:0,failed:1}})
  }
  try {
    // Registration only writes files; the worker's check decides what is left to do.
    const state = await loadHookStatus(agent)
    if(agent==='codex' && state==='approval') await loadCodexReview()
  } finally {
    set(busy,false)
  }
}

function clearCodexReview() {
  set(codexReview,null)
  set(codexApproval,null)
  set(codexReviewError,false)
}

async function reviewCodexHooks() {
  if(read(busy)) return
  clearCodexReview()
  set(busy,true)
  try { await loadCodexReview() }
  finally { set(busy,false) }
}

async function loadCodexReview() {
  let review: CodexHookReview
  try {
    review = await plugin.request('budget.reviewCodexHooks')
  } catch {
    set(codexReviewError,true)
    return
  }
  set(codexReview,review)
  // Nothing left to approve, e.g. after /hooks in a Codex terminal: let the status decide.
  if(!review.profiles.length && !review.failed) await loadHookStatus('codex')
}

async function approveCodexHooks(token:string) {
  if(read(busy) || read(codexReview)?.token!==token) return
  clearCodexReview()
  set(busy,true)
  try {
    set(codexApproval,await plugin.request('budget.approveCodexHooks',{token}))
  } catch { set(codexReviewError,true) }
  try { await loadHookStatus('codex') }
  finally { set(busy,false) }
}

/** 선택한 범위의 훅을 제거한 뒤, 영향을 받은 에이전트의 상태를 다시 확인합니다. */
async function removeNativeHooks(scope: Agent | 'all') {
  if (read(busy)) return
  set(busy, true)
  set(removeConfirm, null)
  set(removal, null)
  set(notice, null)
  const agents: Agent[] = scope === 'all' ? providers.map(option => option.value) : [scope]
  let result: HookRemovalResult
  try {
    result = await plugin.request('budget.removeHooks', scope === 'all' ? {} : {agents})
  } catch {
    result = {removed: 0, failed: 1, revoked: 0, trustLeft: 0}
  }
  const registrations = {...read(hookResult)}
  for (const agent of agents) delete registrations[agent]
  set(hookResult, registrations)
  if (agents.includes('codex')) clearCodexReview()
  set(removal, {scope, result})
  try { await Promise.all(agents.map(loadHookStatus)) }
  finally { set(busy, false) }
}

function resetLabel(reset: number, locale: string) {
  return new Date(reset).toLocaleString(locale, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})
}

function windowLabel(window: {minutes: number; group: string | null}, t: ReturnType<typeof copyFor>) {
  const duration = window.minutes === 10080 ? t.weeklyQuota : window.minutes === 300 ? t.sessionQuota : t.otherQuota
  return window.group ? window.group + ' · ' + duration : duration
}

function parsePercentInput(raw: string | null | undefined) {
  const match = raw?.trim().match(/^(\d{1,3})\s*[%％]?$/)
  const value = match ? Number(match[1]) : NaN
  return value >= 1 && value <= 100 ? value : NaN
}

/** Codex는 5시간·주간 등 다중 창이 있으면 이를 표시하고, 없으면 단일 주간 수치로 폴백합니다. */
function accountUsageFor(agent: Agent, d: Budget | null): AccountUsage | undefined {
  if (agent !== 'codex') return d?.accountUsage?.[agent]
  if (d?.accountUsage?.codex?.state === 'ok' && d.accountUsage.codex.windows.length) return d.accountUsage.codex
  if (!d?.ready) return {state: 'pending', windows: []}
  return d.account == null ? {state: 'pending', windows: []}
    : {state: 'ok', windows: [{percent: d.account, minutes: 10080, reset: d.reset || null, group: null}]}
}

function AccountCard({usage, locale, percent, mode}: {
  usage?: AccountUsage
  locale: string
  percent: (value: number) => string
  mode: AccountDisplayMode
}) {
  const t = copyFor(locale)
  const showRemaining = mode === 'remaining'
  return <Card title={showRemaining ? t.accountRemaining : t.account}><Stack gap="md">
    {usage?.state === 'ok' && usage.windows.length ? usage.windows.map((window, index) => {
      const label = windowLabel(window, t)
      const remaining = Math.max(0, 100 - window.percent)
      const primaryValue = showRemaining ? remaining : window.percent
      const secondaryLabel = showRemaining ? t.usedQuota : t.remainingQuota
      const secondaryValue = showRemaining ? window.percent : remaining
      return <Stack key={index} gap="xs">
        <Row justify="between" gap="sm">
          <Text size="sm" weight="medium" truncate>{label}</Text>
          <Text size="sm" weight="semibold">{percent(primaryValue)} {showRemaining ? t.remainingTag : t.usedTag}</Text>
        </Row>
        <Progress label={label} labelHidden value={primaryValue}/>
        <Text size="xs" muted>
          {secondaryLabel} {percent(secondaryValue)}
          {window.reset ? ' · ' + t.reset + ' ' + resetLabel(window.reset, locale) : ''}
        </Text>
      </Stack>
    }) : <Text size="sm" muted>{usage?.state === 'unavailable' ? t.accountUnavailable : t.accountPending}</Text>}
  </Stack></Card>
}

export default function Panel() {
  const locale = env.locale || 'en', t = copyFor(locale)
  const percent = (n: number) => (n / 100).toLocaleString(locale, {style: 'percent', maximumFractionDigits: 2})
  const d = read(data), p = selectedProject(), visibleProviders = visibleProvidersOf(d), agent = selectedAgent()
  const tab = read(settingsOpen) ? 'settings' : visibleProviders.length ? agent : 'overview'
  const codex = agent === 'codex', claude = agent === 'claude', antigravity = agent === 'antigravity'
  const accountUsage = accountUsageFor(agent, d)
  const projectQuota = antigravity ? p?.antigravity : undefined
  const usage = claude ? p?.agents?.claude : undefined
  const projectWindows: WindowBudget[] = p?.windows?.[agent] ?? []
  const savedCustom = p?.customLimits?.[agent] === true
  // 세부 한도 설정이 켜져 있거나 비주간 한도가 차단 중이면 가장 긴급한 활성 제한 창을 대표 지표로 표시합니다.
  const activeEnforcedWindows = projectWindows.filter(w => w.enabled)
  const featuredWindow = (savedCustom || projectWindows.some(w => w.blocked))
    ? [...activeEnforcedWindows].sort((a, b) =>
        Number(b.blocked) - Number(a.blocked) ||
        ((b.used ?? -1) / b.limit) - ((a.used ?? -1) / a.limit) ||
        a.minutes - b.minutes)[0]
    : undefined
  const baseCap = codex ? p?.limit ?? 20 : projectQuota?.limit ?? usage?.limit ?? 20
  const cap = featuredWindow ? featuredWindow.limit : baseCap
  const used = featuredWindow ? featuredWindow.used : (codex ? p?.used : antigravity ? projectQuota?.used : usage?.used)
  const reset = featuredWindow ? featuredWindow.reset : (codex ? d?.reset : claude ? usage?.reset : projectQuota?.reset)
  const measured = !!d?.ready && used != null && (featuredWindow != null || !codex || d.account != null)
  const enabled = d?.enabledAgents[agent] ?? false
  const agentName = providers.find(item => item.value === agent)!.label
  const weeklyShare = measured ? used : null
  const anyWindowOver = projectWindows.some(w => w.enabled && w.used !== null && w.used >= w.limit)
  const noActiveRule = savedCustom && activeEnforcedWindows.length === 0
  const trackingOnly = !enabled || noActiveRule
  const over = (projectWindows.length > 0 || savedCustom) ? anyWindowOver : weeklyShare !== null && weeklyShare >= cap
  const awaitingAllocation = antigravity && !!d?.ready && !measured &&
    accountUsage?.state === 'ok' && accountUsage.windows.some(w => (w.reset ?? 0) > Date.now())
  const allProjectsShare = claude && weeklyShare !== null && d
    ? d.projects.reduce((sum, project) => sum + (project.agents?.claude?.used ?? 0), 0)
    : null
  const [status, tone]: [string, Tone] = !measured ? [awaitingAllocation ? t.noAllocation : t.pending, 'neutral']
    : over ? (enabled ? [t.reached, 'danger'] : [t.overTracking, 'warning'])
    : trackingOnly ? [t.paused, 'neutral'] : [t.within, 'success']
  const basis = codex ? t.estimated : antigravity ? t.antigravityEstimate : t.claudeEstimate
  const share = read(shareDraft)
  const sharePercent = parsePercentInput(share)
  const validShare = !Number.isNaN(sharePercent)
  const draft = read(windowDraft)
  const customEnabled = draft ? draft.custom : savedCustom
  const currentWindowDraft = (win: WindowBudget): WindowDraftEntry =>
    draft?.windows[win.key] ?? {enabled: win.enabled, limit: String(win.limit)}
  const parsedWindowRules: Record<string, WindowLimitRule> = {}
  let windowRulesValid = true
  for (const win of projectWindows) {
    const entry = currentWindowDraft(win)
    const parsed = parsePercentInput(entry.limit)
    if (entry.enabled && Number.isNaN(parsed)) windowRulesValid = false
    parsedWindowRules[win.key] = {enabled: entry.enabled, limit: Number.isNaN(parsed) ? win.limit : parsed}
  }
  const windowRulesChanged = draft !== null && (
    draft.custom !== savedCustom ||
    projectWindows.some(win => {
      const next = parsedWindowRules[win.key]
      return next.enabled !== win.enabled || next.limit !== win.limit
    })
  )
  const working = read(busy), feedback = read(notice)
  const displayMode: AccountDisplayMode = read(accountDisplay) === 'remaining' ? 'remaining' : 'used'
  const showRemaining = displayMode === 'remaining'
  const projectRemaining = weeklyShare === null ? null : Math.max(0, cap - weeklyShare)
  const headline = showRemaining ? projectRemaining : weeklyShare
  const featuredWindowLabel = featuredWindow ? windowLabel(featuredWindow, t) : null
  const projectTitle = featuredWindowLabel
    ? (showRemaining ? t.projectWindowRemaining.replace('{window}', featuredWindowLabel) : featuredWindowLabel)
    : (showRemaining ? t.weeklyRemaining : t.weekly)
  const registration = read(hookResult)[agent]
  const review = read(codexReview), approval = read(codexApproval)
  const hooks = read(hookStatus)[agent]
  const confirming = read(removeConfirm), removed = read(removal)
  const errors = [!d?.ready || codex ? d?.error : '', usage?.error].filter((e): e is string => !!e)

  const projectCard = p && d ? <Card><Stack gap="sm">
    <Row justify="between" align="center" gap="sm">
      <Text weight="semibold">{projectTitle}</Text>
      <Badge tone={tone}>{status}</Badge>
    </Row>
    <Row gap="xs" align="end">
      <Heading level={1}>{headline === null ? '—' : percent(headline)}</Heading>
      <Text size="sm" muted>/ {percent(cap)}</Text>
    </Row>
    {headline !== null
      ? <Progress label={showRemaining ? t.progressRemaining : t.progress} labelHidden
          value={Math.min(100, 100 * headline / cap)}/>
      : null}
    <Text size="xs" muted>{measured ? (showRemaining ? t.estimatedRemaining : basis)
      : antigravity ? (awaitingAllocation ? t.antigravityPending : t.noQuota) : codex ? t.noQuota : t.claudePending}</Text>
    <KeyValue items={[
      {label: t.allocated, value: percent(cap)},
      showRemaining
        ? {label: t.usedQuota, value: weeklyShare === null ? '—' : percent(weeklyShare),
            ...(over ? {tone: 'danger' as const} : {})}
        : {label: t.remaining, value: projectRemaining === null ? '—' : percent(projectRemaining),
            ...(over ? {tone: 'danger' as const} : {})},
      ...(claude ? [{label: t.allProjects, value: allProjectsShare === null ? '—' : percent(allProjectsShare)}] : []),
      ...(reset ? [{label: t.reset, value: resetLabel(reset, locale)}] : []),
    ]}/>
    {projectWindows.length > 1 || savedCustom ? <Stack gap="xs">
      <Separator/>
      <Text size="xs" weight="semibold" muted>{t.projectWindowsTitle}</Text>
      {projectWindows.map(win => {
        const winOver = win.enabled && win.used !== null && win.used >= win.limit
        const remaining = showRemaining && win.enabled
        const value = win.used === null ? null : remaining ? Math.max(0, win.limit - win.used) : win.used
        return <Row key={win.key} justify="between" align="center" gap="sm">
          <Text size="xs" truncate>{windowLabel(win, t)}</Text>
          <Text size="xs" tone={winOver ? (enabled ? 'danger' : 'warning') : undefined} muted={!win.enabled}>
            {value === null ? '—' : percent(value) + ' ' + (remaining ? t.remainingTag : t.usedTag)}
            {win.enabled ? ' / ' + percent(win.limit) : ' · ' + t.windowLimitOff}
          </Text>
        </Row>
      })}
    </Stack> : null}
    <Separator/>
    <Switch label={t.enforce.replace('{agent}', agentName)} checked={enabled} disabled={!d || working}
      onChange={value => act(() => plugin.request('budget.toggle', {agent, value}), value ? 'on' : 'off')}/>
  </Stack></Card> : null

  const codexReviewUi = <Stack gap="sm">
    {review?.profiles.length ? <Stack gap="xs">
      <Text size="xs" weight="semibold">{t.reviewScope}</Text>
      {review.profiles.map(profile => <Stack key={profile.file} gap="xs">
        <Text size="xs">{profile.file}</Text>
        <Text size="xs" muted>{profile.hooks.map(hook => hook.event + (hook.matcher ? ' ('+hook.matcher+')' : '')).join(', ')}</Text>
      </Stack>)}
      <Text size="xs" muted>{review.target}</Text>
      <Text size="xs" muted>{review.command}</Text>
      {review.token ? <Button variant="solid" size="sm" icon="check" disabled={working}
        onPress={() => approveCodexHooks(review.token!)}>{t.approveCodexHooks}</Button> : null}
    </Stack> : <Button variant="outline" size="sm" disabled={working}
      onPress={reviewCodexHooks}>{t.inspectCodexHooks}</Button>}
    {review && !review.profiles.length && !review.failed ? <Text size="xs" muted>{t.noPendingCodexHooks}</Text> : null}
    {read(codexReviewError) || review?.failed || approval?.failed
      ? <Text size="xs" tone="warning">{t.codexApprovalFailed}</Text> : null}
  </Stack>

  const removalFeedback = (result: HookRemovalResult) => {
    const clean = !result.failed && !result.trustLeft
    return <Stack gap="xs">
      {result.removed ? <Text size="xs" tone={clean ? 'success' : undefined}>
        {t.hooksRemoved.replace('{count}', result.removed.toLocaleString(locale))}</Text>
        : clean ? <Text size="xs" muted>{t.hooksAlreadyRemoved}</Text> : null}
      {result.failed ? <Text size="xs" tone="warning">{t.hookRemoveFailed}</Text> : null}
      {result.trustLeft ? <Text size="xs" tone="warning">
        {t.trustLeft.replace('{count}', result.trustLeft.toLocaleString(locale))}</Text> : null}
    </Stack>
  }
  const confirmRow = (scope: Agent | 'all') => <Row gap="sm">
    <Button variant="solid" tone="danger" size="sm" icon="delete" disabled={working}
      onPress={() => removeNativeHooks(scope)}>{t.confirmRemove}</Button>
    <Button variant="ghost" size="sm" disabled={working} onPress={() => set(removeConfirm, null)}>{t.cancel}</Button>
  </Row>
  // 실제로 설치된 핸들러가 있을 때만 제거 동작을 보여줍니다.
  const removeAgentUi = hooks?.installed === true ? (confirming === agent
    ? <Stack gap="xs">
        <Text size="xs" tone="warning">{t.removeHooksConfirm.replace('{file}',
          hooks.files?.length ? hooks.files.join(', ') : hooks.file || agentName)}</Text>
        {confirmRow(agent)}
      </Stack>
    : <Row><Button variant="ghost" size="sm" icon="delete" disabled={working || hooks.checking}
        onPress={() => set(removeConfirm, agent)}>{t.removeHooks}</Button></Row>) : null
  const reasonText = hooks?.reason ? t[hooks.reason] : null
  const fileText = hooks?.file ? <Text size="xs" muted>{t.hookFile.replace('{file}', hooks.file)}</Text> : null

  // Once the worker reports `ready`, nothing about registering or approving is shown.
  const hookBanner = !hooks || (hooks.state === null && hooks.checking)
    ? <Row gap="xs" align="center"><Spinner label={t.checkingHooks} labelHidden/>
        <Text size="xs" muted>{t.checkingHooks}</Text></Row>
    : hooks.state === 'missing' ? <Callout tone="warning" icon="plug" title={t.hookMissingTitle}><Stack gap="sm">
        <Text size="sm">{t.hookMissing}</Text>
        {fileText}
        <Text size="xs" muted>{t.hookReopen}</Text>
        {reasonText ? <Text size="xs" tone="warning">{reasonText}</Text>
          : registration ? <Text size="xs" tone="warning">
            {registration.reason ? t[registration.reason] : t.hookSetupFailed}</Text> : null}
        {hooks.reason === 'orcaManagedHome' ? null : <Button variant="solid" size="sm" icon="plug"
          disabled={working || hooks.checking} onPress={() => registerChatHooks(agent)}>{t.registerChatHooks}</Button>}
        {removeAgentUi}
      </Stack></Callout>
    : hooks.state === 'approval' ? <Callout tone="warning" icon="warning" title={t.hookApprovalTitle}><Stack gap="sm">
        <Text size="sm">{t.hookApproval}</Text>
        <Text size="xs" muted>{t.hookReopen}</Text>
        {registration?.registered ? <Text size="xs" tone="success">
          {t.hooksRegistered.replace('{count}', registration.registered.toLocaleString(locale))}</Text> : null}
        {codex ? codexReviewUi : <Button variant="outline" size="sm" icon="refresh" disabled={working || hooks.checking}
          onPress={() => loadHookStatus(agent)}>{t.retryHookStatus}</Button>}
        {removeAgentUi}
      </Stack></Callout>
    : hooks.state === 'ready' ? <Stack gap="xs">
        <Row gap="xs" align="center">
          <Badge tone="success">{t.hooksReadyBadge}</Badge>
          <Text size="xs" muted>{!enabled ? t.hooksReadyPaused : noActiveRule ? t.hooksNoActiveRule : t.hooksReadyDetail}</Text>
        </Row>
        {removeAgentUi}
      </Stack>
    : hooks.state === 'unknown' ? <Callout tone="neutral" icon="info" title={t.hookUnknownTitle}><Stack gap="sm">
        <Text size="sm">{reasonText ?? t.hookUnknown}</Text>
        {fileText}
        <Button variant="outline" size="sm" icon="refresh" disabled={working || hooks.checking}
          onPress={() => loadHookStatus(agent)}>{hooks.checking ? t.checkingHooks : t.retryHookStatus}</Button>
        {removeAgentUi}
      </Stack></Callout>
    : null

  // 플러그인을 지우기 전에 모든 에이전트의 훅을 한 번에 정리할 수 있게 합니다.
  const removeAllUi = <Stack gap="xs">
    <Text size="sm" weight="semibold">{t.nativeHooks}</Text>
    <Text size="xs" muted>{t.removeAllHooksDetail}</Text>
    {confirming === 'all' ? <Stack gap="xs">
      <Text size="xs" tone="warning">{t.removeAllHooksConfirm}</Text>
      {confirmRow('all')}
    </Stack> : <Row><Button size="sm" variant="outline" icon="delete" disabled={working}
      onPress={() => set(removeConfirm, 'all')}>{t.removeAllHooks}</Button></Row>}
    {removed?.scope === 'all' ? removalFeedback(removed.result) : null}
  </Stack>

  function ensureWindowDraft(custom: boolean): WindowDraft {
    if (draft) return {...draft, custom, windows: {...draft.windows}}
    return {
      custom,
      windows: Object.fromEntries(projectWindows.map(win => [win.key, {enabled: win.enabled, limit: String(win.limit)}])),
    }
  }

  const windowLimitsUi = p && (projectWindows.length > 0 || savedCustom) ? <Stack gap="sm">
    <Separator/>
    <Switch label={t.customWindowLimits} checked={customEnabled} disabled={working} onChange={value => {
      set(notice, null)
      if (!value) {
        if (savedCustom) {
          void act(() => plugin.request('budget.windowLimits', {id: p.id, agent, custom: false}), 'windowLimitsReset')
        } else {
          set(windowDraft, null)
        }
      } else {
        set(windowDraft, ensureWindowDraft(true))
      }
    }}/>
    <Text size="xs" muted>{t.customWindowLimitsHelp}</Text>
    {customEnabled ? <Stack gap="sm">
      {projectWindows.map(win => {
        const entry = currentWindowDraft(win)
        const label = windowLabel(win, t)
        const invalidEntry = entry.enabled && Number.isNaN(parsePercentInput(entry.limit))
        return <Stack key={win.key} gap="xs">
          <Switch label={label} checked={entry.enabled} disabled={working} onChange={value => {
            const next = ensureWindowDraft(true)
            next.windows[win.key] = {...entry, enabled: value}
            set(windowDraft, next)
            set(notice, null)
          }}/>
          {entry.enabled ? <Input label={label + ' (%)'} value={entry.limit} disabled={working}
            invalid={invalidEntry} onChange={value => {
              const next = ensureWindowDraft(true)
              next.windows[win.key] = {...entry, limit: value}
              set(windowDraft, next)
              set(notice, null)
            }}/> : null}
          {invalidEntry ? <Text size="xs" tone="danger">{t.invalidLimit}</Text> : null}
        </Stack>
      })}
      <Button size="sm" variant="outline" disabled={working || !windowRulesValid || !windowRulesChanged}
        onPress={() => act(() => plugin.request('budget.windowLimits', {
          id: p.id, agent, custom: true, windows: parsedWindowRules,
        }), 'windowLimitsSaved')}>{t.saveWindowLimits}</Button>
    </Stack> : null}
  </Stack> : null

  const accountDisplayUi = <Stack gap="xs">
    <RadioGroup label={t.accountDisplayMode} value={displayMode} orientation="horizontal"
      options={[
        {value: 'used', label: t.accountDisplayUsed},
        {value: 'remaining', label: t.accountDisplayRemaining},
      ]}
      onChange={value => set(accountDisplay, value === 'remaining' ? 'remaining' : 'used')}/>
    <Text size="xs" muted>{t.accountDisplayHelp}</Text>
  </Stack>

  const body = <Stack gap="md">
    {d?.projects.length ? <Select label={t.project} value={p?.id || ''} placeholder={t.choose}
      options={d.projects.map(item => ({value: item.id, label: item.name}))}
      onChange={id => { set(override, id); clearProjectEdits() }}/> : null}
    {hookBanner}
    {removed && removed.scope === agent ? removalFeedback(removed.result) : null}
    {errors.map(error => <Callout key={error} icon="warning" tone="warning">{errorText(error, t)}</Callout>)}
    {!d?.ready && !d?.error && !(feedback && 'error' in feedback) ? <Spinner label={t.loading}/> : null}
    {d?.ready && !p ? <EmptyState icon="folder" title={d.projects.length ? t.pick : t.empty}/> : null}
    {projectCard}
    {!p && d ? <Switch label={t.enforce.replace('{agent}', agentName)} checked={enabled} disabled={working}
      onChange={value => act(() => plugin.request('budget.toggle', {agent, value}), value ? 'on' : 'off')}/> : null}
    <AccountCard usage={accountUsage} locale={locale} percent={percent} mode={displayMode}/>
    {p ? <Collapsible title={t.budgetSettings} open={read(expanded)} onChange={value => set(expanded, value)}>
      <Stack gap="md">
        <Stack gap="xs"><Input label={t.limit} value={share ?? String(baseCap)} disabled={working}
          invalid={share !== null && !validShare} onChange={v => { set(shareDraft, v); set(notice, null) }}/>
          <Text size="xs" muted>{t.defaultLimitHelp}</Text>
          {share !== null && !validShare ? <Text size="xs" tone="danger">{t.invalidLimit}</Text> : null}
          <Button size="sm" variant="outline" disabled={working || !validShare || sharePercent === baseCap}
            onPress={() => act(() => plugin.request('budget.limit', {id: p.id, agent, limit: sharePercent}), 'saved')}>{t.save}</Button>
          {!enabled ? <Text size="xs" tone="warning">{t.savePaused}</Text> : null}
        </Stack>
        {windowLimitsUi}
      </Stack>
    </Collapsible> : null}
    {feedback ? ('success' in feedback ? <Text size="sm" tone="success">{t[feedback.success]}</Text> :
      <Callout icon="error" tone="danger">{errorText(feedback.error, t)}</Callout>) : null}
  </Stack>

  return <Tabs label={t.navigation} value={tab} onChange={value => {
    set(removeConfirm, null)
    if (value === 'settings') {
      set(settingsOpen, true)
      return
    }
    set(settingsOpen, false)
    const option = visibleProviders.find(option => option.value === value)
    if (option) {
      if (option.value !== agent) clearProjectEdits()
      set(provider, option.value)
      void loadHookStatus(option.value)
    }
  }}>
    {visibleProviders.map(option => <Tab key={option.value} value={option.value} label={option.label}>
      {option.value === tab ? body : null}
    </Tab>)}
    {!visibleProviders.length ? <Tab value="overview" label={t.overview}>
      {tab === 'overview' ? <EmptyState icon="plug" title={t.noConnectedAgents} description={t.noConnectedAgentsDetail}/> : null}
    </Tab> : null}
    <Tab value="settings" label={t.settings}>
      {tab === 'settings' ? <Stack gap="md">
        {accountDisplayUi}
        <Separator/>
        {removeAllUi}
      </Stack> : null}
    </Tab>
  </Tabs>
}
