import {
  atom, read, set, env, on, plugin, Stack, Row, Select, Card, Text, Badge,
  Heading, Progress, KeyValue, Collapsible, Input, Button, Switch, Callout,
  EmptyState, Spinner, type PanelContext,
} from 'orca'
import type { AccountUsage, Agent, Budget } from './protocol'
import { copyFor, errorText, languageOf } from './strings'

const data = atom<Budget | null>(null)
const focused = atom(''), override = atom('')
const provider = atom<Agent>('selectedAgent', 'codex', {persist: 'plugin'})
const shareDraft = atom<string | null>(null), totalDraft = atom<string | null>(null)
const expanded = atom(false), busy = atom(false)
type Notice = { success: 'saved' | 'totalSaved' | 'on' | 'off' } | { error: string }
const notice = atom<Notice | null>(null)
const providers = [
  {value: 'codex', label: 'Codex'}, {value: 'claude', label: 'Claude Code'},
  {value: 'antigravity', label: 'Antigravity'},
]
const selectedAgent = () => {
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

function accountResetLabel(reset: number, locale: string) {
  return new Date(reset).toLocaleString(locale, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})
}

function AccountCard({usage, locale, percent}: {
  usage?: AccountUsage
  locale: string
  percent: (value: number) => string
}) {
  const t = copyFor(locale)
  return <Card title={t.account}><Stack gap="sm">
    {usage?.state === 'ok' ? usage.windows.map((window, index) => {
      const duration = window.minutes === 10080 ? t.weeklyQuota : window.minutes === 300 ? t.sessionQuota : t.otherQuota
      const label = window.group ? window.group + ' · ' + duration : duration
      return <Stack key={index} gap="xs">
        <Text weight="semibold">{label}</Text>
        <Progress label={label} labelHidden value={window.percent}/>
        <KeyValue items={[
          {label: t.usedQuota, value: percent(window.percent)},
          {label: t.remainingQuota, value: percent(100 - window.percent)},
          ...(window.reset ? [{label: t.reset, value: accountResetLabel(window.reset, locale)}] : []),
        ]}/>
      </Stack>
    }) : <Text muted>{usage?.state === 'unavailable' ? t.accountUnavailable : t.accountPending}</Text>}
  </Stack></Card>
}

export default function Panel() {
  const locale = env.locale || 'en', t = copyFor(locale)
  const percent = (n: number) => (n / 100).toLocaleString(locale, {style: 'percent', maximumFractionDigits: 2})
  const d = read(data), p = selectedProject(), agent = selectedAgent()
  const agentSelect = <Select label={t.agent} options={providers} value={agent}
    onChange={value => { set(provider, value as Agent); clearEdits() }}/>
  const antigravity = agent === 'antigravity'
  const projectQuota = antigravity ? p?.antigravity : undefined

  const codex = agent === 'codex', usage = agent === 'claude' ? p?.agents?.claude : undefined
  const total = agent === 'claude' ? d?.budgets?.claude ?? 0 : 0
  const cap = codex ? p?.limit ?? 20 : projectQuota?.limit ?? usage?.limit ?? 20
  const used = codex ? p?.used ?? 0 : antigravity ? projectQuota?.used ?? 0 : usage?.tokens ?? 0
  const reset = codex ? d?.reset : usage?.reset
  const measured = !!d?.ready && (codex ? d.account != null : antigravity ? projectQuota?.used != null : !!usage?.reset)
  const hasLimit = codex || antigravity || total > 0
  const blocked = codex ? p?.blocked : antigravity ? projectQuota?.blocked : usage?.blocked
  const enabled = d?.enabledAgents[agent] ?? false
  const agentName = providers.find(item => item.value === agent)!.label
  const weeklyShare = measured && hasLimit ? (agent === 'claude' ? used / total * 100 : used) : null
  const allProjectsShare = agent === 'claude' && weeklyShare !== null && d
    ? d.projects.reduce((sum, project) => sum + (project.agents?.claude?.tokens ?? 0), 0) / total * 100
    : null
  const status = !enabled ? t.paused : !hasLimit ? t.noTotal : !measured ? t.pending : blocked ? t.reached : t.within
  const share = read(shareDraft), budget = read(totalDraft)
  const validShare = share !== null && /^\d+$/.test(share) && +share >= 1 && +share <= 100
  const validBudget = budget !== null && /^\d+$/.test(budget) && Number.isSafeInteger(+budget)
  const working = read(busy), feedback = read(notice)
  const errors = [!d?.ready || codex ? d?.error : '', usage?.error].filter((e): e is string => !!e)
  return <Stack gap="md">
    {d?.projects.length ? <Select label={t.project} value={p?.id || ''} placeholder={t.choose}
      options={d.projects.map(item => ({value: item.id, label: item.name}))}
      onChange={id => { set(override, id); clearEdits() }}/> : null}
    {agentSelect}
    <Switch label={t.enforce.replace('{agent}', agentName)} checked={enabled} disabled={!d || working}
      onChange={value => act(() => plugin.request('budget.toggle', {agent, value}), value ? 'on' : 'off')}/>
    {agent !== 'codex' ? <AccountCard usage={d?.accountUsage?.[agent]} locale={locale} percent={percent}/> : null}
    {errors.map(error => <Callout key={error} icon="warning" tone="warning">{errorText(error, t)}</Callout>)}
    {!d?.ready && !d?.error && !(feedback && 'error' in feedback) ? <Spinner label={t.loading}/> : null}
    {d?.ready && !p ? <EmptyState icon="folder" title={d.projects.length ? t.pick : t.empty}/> : null}
    {p && d ? <Card><Stack gap="sm">
      <Row justify="between" wrap><Text weight="semibold">{t.weekly}</Text>
        <Badge tone={blocked && enabled ? 'danger' : status === t.within ? 'success' : 'neutral'}>{status}</Badge></Row>
      <Stack gap="xs"><Heading>{weeklyShare === null ? '—' : percent(weeklyShare)}</Heading>
        <Text size="xs" muted>{codex ? t.estimated : antigravity ? t.antigravityEstimate : t.configuredShare}</Text></Stack>
      {weeklyShare !== null ? <Progress label={t.progress} labelHidden value={Math.min(100, 100 * weeklyShare / cap)}/> : null}
      <KeyValue items={[
        {label: t.allocated, value: percent(cap)},
        {label: t.remaining, value: weeklyShare === null ? '—' : percent(Math.max(0, cap - weeklyShare))},
        ...(codex && d.account != null ? [{label: t.account, value: percent(d.account)}] : []),
        ...(agent === 'claude' ? [{label: t.allProjects, value: allProjectsShare === null ? '—' : percent(allProjectsShare)}] : []),
        ...(reset ? [{label: t.reset, value: accountResetLabel(reset, locale)}] : []),
      ]}/>
      {codex && !measured ? <Text size="sm" muted>{t.noQuota}</Text> : null}
    </Stack></Card> : null}
    {d && (p || agent === 'claude') ? <Collapsible title={t.settings} description={!hasLimit ? t.setupTotal : undefined} open={read(expanded)}
      onChange={value => set(expanded, value)}>
      <Stack gap="md">
        {p ? <Stack gap="xs"><Input label={t.limit} value={share ?? String(cap)} disabled={working}
          invalid={share !== null && !validShare} onChange={v => { set(shareDraft, v); set(notice, null) }}/>
          {share !== null && !validShare ? <Text size="xs" tone="danger">{t.invalidLimit}</Text> : null}
          <Button size="sm" variant="outline" disabled={working || !validShare || Number(share) === cap}
            onPress={() => act(() => plugin.request('budget.limit', {id: p.id, agent, limit: Number(share)}), 'saved')}>{t.save}</Button>
          {!enabled ? <Text size="xs" tone="warning">{t.savePaused}</Text> : null}
        </Stack> : null}
        {agent === 'claude' ? <Stack gap="xs"><Input label={t.total} value={budget ?? String(total)} disabled={working}
          invalid={budget !== null && !validBudget} onChange={v => { set(totalDraft, v); set(notice, null) }}/>
          <Text size="xs" muted>{budget !== null && !validBudget ? t.invalidTotal : t.tokenHint}</Text>
          <Button size="sm" variant="outline" disabled={working || !validBudget || Number(budget) === total}
            onPress={() => act(() => plugin.request('budget.total', {agent, total: Number(budget)}), 'totalSaved')}>{t.saveTotal}</Button>
        </Stack> : null}
        <Text size="xs" muted>{t.hook}</Text>
      </Stack>
    </Collapsible> : null}
    {feedback ? ('success' in feedback ? <Text size="sm" tone="success">{t[feedback.success]}</Text> :
      <Callout icon="error" tone="danger">{errorText(feedback.error, t)}</Callout>) : null}
  </Stack>
}
