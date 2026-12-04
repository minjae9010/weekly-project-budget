import {
  atom, read, set, env, on, plugin, Stack, Row, Select, Card, Text, Badge,
  Heading, Progress, KeyValue, Collapsible, Input, Button, Switch, Callout,
  EmptyState, Spinner, Tabs, Tab, Separator, type PanelContext, type Tone,
} from 'orca'
import type { AccountUsage, Agent, Budget, CodexHookReview, HookStatus } from './protocol'
import { copyFor, errorText, languageOf } from './strings'

const data = atom<Budget | null>(null)
const focused = atom(''), override = atom('')
const provider = atom<Agent>('selectedAgent', 'codex', {persist: 'plugin'})
const shareDraft = atom<string | null>(null), totalDraft = atom<string | null>(null)
const expanded = atom(false), busy = atom(false)
type HookRegistration = {registered:number;failed:number}
const hookResult = atom<Partial<Record<Agent,HookRegistration>>>({})
const codexReview = atom<CodexHookReview | null>(null)
const codexApproval = atom<{approved:number;failed:number} | null>(null)
const codexReviewError = atom(false)
/** What the worker last said about this agent's hooks; `checking` keeps the previous state on screen. */
type HookView = {state: HookStatus['state'] | null; checking: boolean}
const hookStatus = atom<Partial<Record<Agent, HookView>>>({})
const hookStates: readonly HookStatus['state'][] = ['missing', 'approval', 'ready', 'unknown']
const hookRequests: Record<Agent, number> = {codex: 0, claude: 0, antigravity: 0}
let panelSignal: AbortSignal | undefined
type Notice = { success: 'saved' | 'totalSaved' | 'on' | 'off' } | { error: string }
const notice = atom<Notice | null>(null)
const providers = [
  {value: 'codex', label: 'Codex'}, {value: 'claude', label: 'Claude Code'},
  {value: 'antigravity', label: 'Antigravity'},
] as const
const selectedAgent = (): Agent => {
  const id = read(provider)
  return providers.some(option => option.value === id) ? id : 'codex'
}

function selectedProject() {
  const projects = read(data)?.projects
  return projects?.find(p => p.id === read(override)) || projects?.find(p => p.id === read(focused))
}
function clearEdits() {
  set(shareDraft, null)
  set(totalDraft, null)
  set(expanded, false)
  set(notice, null)
}
const errorMessage = (e: unknown) => e instanceof Error ? e.message : String(e)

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
      clearEdits()
    } catch (e) {
      if (current === revision && !ctx.signal.aborted) set(notice, {error: errorMessage(e)})
    }
  }
  ctx.subscriptions.push(on('workspace.changed', syncFocus))
  ctx.subscriptions.push(plugin.on('budget.changed', update => {
    receivedUpdate = true
    set(data, update)
  }))
  void syncFocus()
  void loadHookStatus(selectedAgent())
  void plugin.request('budget.get').then(update => {
    if (!receivedUpdate && !ctx.signal.aborted) set(data, update)
  }).catch(e => { if (!ctx.signal.aborted) set(notice, {error: errorMessage(e)}) })
}

async function act(run: () => Promise<Budget>, success: Extract<Notice, {success: string}>['success']) {
  if (read(busy)) return
  set(busy, true)
  set(notice, null)
  const project = selectedProject()?.id, agent = selectedAgent()
  const sameView = () => project === selectedProject()?.id && agent === selectedAgent()
  try {
    set(data, await run())
    if (sameView()) {
      if (success === 'saved') set(shareDraft, null)
      if (success === 'totalSaved') set(totalDraft, null)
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
  set(hookStatus, {...read(hookStatus), [agent]: {state: previous?.state ?? null, checking: true}})
  let state: HookStatus['state'] = 'unknown'
  try {
    const result = await plugin.request('budget.hookStatus', {agent})
    if (hookStates.includes(result?.state)) state = result.state
  } catch { /* shown as unknown with a retry */ }
  if (request !== hookRequests[agent] || panelSignal?.aborted) return
  set(hookStatus, {...read(hookStatus), [agent]: {state, checking: false}})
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

function resetLabel(reset: number, locale: string) {
  return new Date(reset).toLocaleString(locale, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})
}

/** Codex reports one weekly figure; Claude and Antigravity come from Orca. One shape for all three. */
function accountUsageFor(agent: Agent, d: Budget | null): AccountUsage | undefined {
  if (agent !== 'codex') return d?.accountUsage?.[agent]
  if (!d?.ready) return {state: 'pending', windows: []}
  return d.account == null ? {state: 'pending', windows: []}
    : {state: 'ok', windows: [{percent: d.account, minutes: 10080, reset: d.reset || null, group: null}]}
}

function AccountCard({usage, locale, percent}: {
  usage?: AccountUsage
  locale: string
  percent: (value: number) => string
}) {
  const t = copyFor(locale)
  return <Card title={t.account}><Stack gap="md">
    {usage?.state === 'ok' && usage.windows.length ? usage.windows.map((window, index) => {
      const duration = window.minutes === 10080 ? t.weeklyQuota : window.minutes === 300 ? t.sessionQuota : t.otherQuota
      const label = window.group ? window.group + ' · ' + duration : duration
      return <Stack key={index} gap="xs">
        <Row justify="between" gap="sm">
          <Text size="sm" weight="medium" truncate>{label}</Text>
          <Text size="sm" weight="semibold">{percent(window.percent)}</Text>
        </Row>
        <Progress label={label} labelHidden value={window.percent}/>
        <Text size="xs" muted>
          {t.remainingQuota} {percent(Math.max(0, 100 - window.percent))}
          {window.reset ? ' · ' + t.reset + ' ' + resetLabel(window.reset, locale) : ''}
        </Text>
      </Stack>
    }) : <Text size="sm" muted>{usage?.state === 'unavailable' ? t.accountUnavailable : t.accountPending}</Text>}
  </Stack></Card>
}

export default function Panel() {
  const locale = env.locale || 'en', t = copyFor(locale)
  const percent = (n: number) => (n / 100).toLocaleString(locale, {style: 'percent', maximumFractionDigits: 2})
  const d = read(data), p = selectedProject(), agent = selectedAgent()
  const codex = agent === 'codex', claude = agent === 'claude', antigravity = agent === 'antigravity'
  const accountUsage = accountUsageFor(agent, d)
  const projectQuota = antigravity ? p?.antigravity : undefined
  const usage = claude ? p?.agents?.claude : undefined
  const total = claude ? d?.budgets?.claude ?? 0 : 0
  const cap = codex ? p?.limit ?? 20 : projectQuota?.limit ?? usage?.limit ?? 20
  const used = codex ? p?.used ?? 0 : antigravity ? projectQuota?.used ?? 0 : usage?.tokens ?? 0
  const reset = codex ? d?.reset : claude ? usage?.reset : projectQuota?.reset
  const measured = !!d?.ready && (codex ? d.account != null : antigravity ? projectQuota?.used != null : !!usage?.reset)
  const hasLimit = !claude || total > 0
  const enabled = d?.enabledAgents[agent] ?? false
  const agentName = providers.find(item => item.value === agent)!.label
  const weeklyShare = measured && hasLimit ? (claude ? used / total * 100 : used) : null
  const over = weeklyShare !== null && weeklyShare >= cap
  const allProjectsShare = claude && weeklyShare !== null && d
    ? d.projects.reduce((sum, project) => sum + (project.agents?.claude?.tokens ?? 0), 0) / total * 100
    : null
  const [status, tone]: [string, Tone] = !hasLimit ? [t.noTotal, 'neutral']
    : !measured ? [t.pending, 'neutral']
    : over ? (enabled ? [t.reached, 'danger'] : [t.overTracking, 'warning'])
    : !enabled ? [t.paused, 'neutral'] : [t.within, 'success']
  const basis = codex ? t.estimated : antigravity ? t.antigravityEstimate : t.configuredShare
  const share = read(shareDraft), budget = read(totalDraft)
  const validShare = share !== null && /^\d+$/.test(share) && +share >= 1 && +share <= 100
  const validBudget = budget !== null && /^\d+$/.test(budget) && Number.isSafeInteger(+budget)
  const working = read(busy), feedback = read(notice)
  const registration = read(hookResult)[agent]
  const review = read(codexReview), approval = read(codexApproval)
  const hooks = read(hookStatus)[agent]
  const errors = [!d?.ready || codex ? d?.error : '', usage?.error].filter((e): e is string => !!e)

  const projectCard = p && d ? <Card><Stack gap="sm">
    <Row justify="between" align="center" gap="sm">
      <Text weight="semibold">{t.weekly}</Text>
      <Badge tone={tone}>{status}</Badge>
    </Row>
    <Row gap="xs" align="end">
      <Heading level={1}>{weeklyShare === null ? '—' : percent(weeklyShare)}</Heading>
      <Text size="sm" muted>/ {percent(cap)}</Text>
    </Row>
    {weeklyShare !== null
      ? <Progress label={t.progress} labelHidden value={Math.min(100, 100 * weeklyShare / cap)}/>
      : null}
    <Text size="xs" muted>{!hasLimit ? t.setupTotal : !measured ? t.noQuota : basis}</Text>
    {!hasLimit ? <Button size="sm" variant="outline" icon="settings" onPress={() => set(expanded, true)}>
      {t.openSettings}</Button> : null}
    <KeyValue items={[
      {label: t.allocated, value: percent(cap)},
      {label: t.remaining, value: weeklyShare === null ? '—' : percent(Math.max(0, cap - weeklyShare)),
        ...(over ? {tone: 'danger' as const} : {})},
      ...(claude ? [{label: t.allProjects, value: allProjectsShare === null ? '—' : percent(allProjectsShare)}] : []),
      ...(reset ? [{label: t.reset, value: resetLabel(reset, locale)}] : []),
    ]}/>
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

  // Once the worker reports `ready`, nothing about registering or approving is shown.
  const hookBanner = !hooks || (hooks.state === null && hooks.checking)
    ? <Row gap="xs" align="center"><Spinner label={t.checkingHooks} labelHidden/>
        <Text size="xs" muted>{t.checkingHooks}</Text></Row>
    : hooks.state === 'missing' ? <Callout tone="warning" icon="plug" title={t.hookMissingTitle}><Stack gap="sm">
        <Text size="sm">{t.hookMissing}</Text>
        <Text size="xs" muted>{t.hookReopen}</Text>
        {registration ? <Text size="xs" tone="warning">{t.hookSetupFailed}</Text> : null}
        <Button variant="solid" size="sm" icon="plug" disabled={working || hooks.checking}
          onPress={() => registerChatHooks(agent)}>{t.registerChatHooks}</Button>
      </Stack></Callout>
    : hooks.state === 'approval' ? <Callout tone="warning" icon="warning" title={t.hookApprovalTitle}><Stack gap="sm">
        <Text size="sm">{t.hookApproval}</Text>
        <Text size="xs" muted>{t.hookReopen}</Text>
        {registration?.registered ? <Text size="xs" tone="success">
          {t.hooksRegistered.replace('{count}', registration.registered.toLocaleString(locale))}</Text> : null}
        {codex ? codexReviewUi : <Button variant="outline" size="sm" icon="refresh" disabled={working || hooks.checking}
          onPress={() => loadHookStatus(agent)}>{t.retryHookStatus}</Button>}
      </Stack></Callout>
    : hooks.state === 'ready' ? <Row gap="xs" align="center">
        <Badge tone="success">{t.hooksReadyBadge}</Badge>
        <Text size="xs" muted>{enabled ? t.hooksReadyDetail : t.hooksReadyPaused}</Text>
      </Row>
    : hooks.state === 'unknown' ? <Callout tone="neutral" icon="info" title={t.hookUnknownTitle}><Stack gap="sm">
        <Text size="sm">{t.hookUnknown}</Text>
        <Button variant="outline" size="sm" icon="refresh" disabled={working || hooks.checking}
          onPress={() => loadHookStatus(agent)}>{hooks.checking ? t.checkingHooks : t.retryHookStatus}</Button>
      </Stack></Callout>
    : null

  const body = <Stack gap="md">
    {hookBanner}
    {errors.map(error => <Callout key={error} icon="warning" tone="warning">{errorText(error, t)}</Callout>)}
    {!d?.ready && !d?.error && !(feedback && 'error' in feedback) ? <Spinner label={t.loading}/> : null}
    {d?.ready && !p ? <EmptyState icon="folder" title={d.projects.length ? t.pick : t.empty}/> : null}
    {projectCard}
    {!p && d ? <Switch label={t.enforce.replace('{agent}', agentName)} checked={enabled} disabled={working}
      onChange={value => act(() => plugin.request('budget.toggle', {agent, value}), value ? 'on' : 'off')}/> : null}
    <AccountCard usage={accountUsage} locale={locale} percent={percent}/>
    {d && (p || claude) ? <Collapsible title={t.settings} open={read(expanded)}
      onChange={value => set(expanded, value)}>
      <Stack gap="md">
        {p ? <Stack gap="xs"><Input label={t.limit} value={share ?? String(cap)} disabled={working}
          invalid={share !== null && !validShare} onChange={v => { set(shareDraft, v); set(notice, null) }}/>
          {share !== null && !validShare ? <Text size="xs" tone="danger">{t.invalidLimit}</Text> : null}
          <Button size="sm" variant="outline" disabled={working || !validShare || Number(share) === cap}
            onPress={() => act(() => plugin.request('budget.limit', {id: p.id, agent, limit: Number(share)}), 'saved')}>{t.save}</Button>
          {!enabled ? <Text size="xs" tone="warning">{t.savePaused}</Text> : null}
        </Stack> : null}
        {claude ? <Stack gap="xs"><Input label={t.total} value={budget ?? String(total)} disabled={working}
          invalid={budget !== null && !validBudget} onChange={v => { set(totalDraft, v); set(notice, null) }}/>
          <Text size="xs" muted>{budget !== null && !validBudget ? t.invalidTotal : t.tokenHint}</Text>
          <Button size="sm" variant="outline" disabled={working || !validBudget || Number(budget) === total}
            onPress={() => act(() => plugin.request('budget.total', {agent, total: Number(budget)}), 'totalSaved')}>{t.saveTotal}</Button>
        </Stack> : null}
      </Stack>
    </Collapsible> : null}
    {feedback ? ('success' in feedback ? <Text size="sm" tone="success">{t[feedback.success]}</Text> :
      <Callout icon="error" tone="danger">{errorText(feedback.error, t)}</Callout>) : null}
  </Stack>

  return <Stack gap="md">
    {d?.projects.length ? <Select label={t.project} value={p?.id || ''} placeholder={t.choose}
      options={d.projects.map(item => ({value: item.id, label: item.name}))}
      onChange={id => { set(override, id); clearEdits() }}/> : null}
    <Tabs label={t.agent} value={agent} onChange={value => {
      set(provider, value as Agent)
      clearEdits()
      void loadHookStatus(value as Agent)
    }}>
      {providers.map(option => <Tab key={option.value} value={option.value} label={option.label}>
        {option.value === agent ? body : null}
      </Tab>)}
    </Tabs>
  </Stack>
}
