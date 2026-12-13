import {createHash} from 'node:crypto'
import {localOrca,profilePath} from './guard.mjs'
export {profilePath}

const pendingMessage = 'Claude usage updates the next time Claude runs.'

function parseProviderUsage(account, provider, now) {
  if (account?.status !== 'ok') {
    return {state: account?.error === pendingMessage || !account || !account.error ? 'pending' : 'unavailable', windows: []}
  }

  function parseWindow(value, group = null) {
    const percent = value?.usedPercent
    const minutes = value?.windowMinutes
    const reset = value?.resetsAt
    if (!Number.isFinite(percent) || percent < 0 || percent > 100 ||
        !Number.isFinite(minutes) || minutes <= 0 ||
        (Number.isFinite(reset) && reset > 0 && reset <= now)) return null
    return {percent, minutes, reset: Number.isSafeInteger(reset) && reset > now ? reset : null, group}
  }

  const windows = []
  const buckets = Array.isArray(account.buckets) ? account.buckets : []
  for (const bucket of buckets) {
    const group = typeof bucket?.group === 'string' ? bucket.group.trim().slice(0, 80) || null : null
    const window = parseWindow(bucket, group)
    if (window) windows.push(window)
  }
  for (const period of [account.session, account.weekly]) {
    const window = parseWindow(period)
    if (window && !windows.some(w => w.minutes === window.minutes && (provider!=='claude' || !w.group))) windows.push(window)
  }
  return {state: windows.length ? 'ok' : 'pending', windows,
    ...(Number.isFinite(account.updatedAt) ? {observedAt:account.updatedAt} : {})}
}

export function accountUsageFrom(rateLimits, now = Date.now()) {
  return Object.fromEntries(['claude', 'antigravity'].map(provider => [
    provider, parseProviderUsage(rateLimits?.[provider], provider, now),
  ]))
}

// Orca accounts.list 결과에서 현재 연동된 에이전트 목록을 판별합니다.
export function connectedAgentsFrom(result) {
  const rateLimits = result?.rateLimits
  const connected = []
  const codexConnected = result?.codex?.systemDefault?.hasAuth === true ||
    (Array.isArray(result?.codex?.accounts) && result.codex.accounts.length > 0) ||
    rateLimits?.codex?.status === 'ok'
  if (codexConnected) connected.push('codex')

  const claudeRate = rateLimits?.claude
  const claudeConnected = (Array.isArray(result?.claude?.accounts) && result.claude.accounts.length > 0) ||
    claudeRate?.status === 'ok' ||
    Boolean(claudeRate?.usageMetadata?.credentialSource) ||
    claudeRate?.error === pendingMessage
  if (claudeConnected) connected.push('claude')

  const antigravityConnected = (Array.isArray(result?.antigravity?.accounts) && result.antigravity.accounts.length > 0) ||
    Boolean(result?.antigravity?.currentAccount) ||
    (Array.isArray(rateLimits?.antigravityAccounts) && rateLimits.antigravityAccounts.length > 0) ||
    rateLimits?.antigravity?.status === 'ok'
  if (antigravityConnected) connected.push('antigravity')

  return connected
}

// Use only an opaque local key for comparing snapshots. Leave the last known
// identity alone if an outage supplies no information about the current account.
export function accountKeysFrom(result) {
  const keys={}
  for (const agent of ['codex','claude']) {
    const provider=result?.[agent]
    const usage=result?.rateLimits?.[agent]
    const metadata=usage?.usageMetadata
    const source=usage?.status==='ok' ? metadata?.readingAccount : metadata?.attemptedAccount
    if (!source && !Object.hasOwn(provider ?? {},'activeAccountId')) continue
    if (usage && usage.status!=='ok' && !source?.accountId && !provider?.activeAccountId) continue
    const account=source?.accountId ?? provider?.activeAccountId ?? 'system'
    const system=account==='system' ? provider?.systemDefault?.providerAccountId : null
    keys[agent]=createHash('sha256').update(JSON.stringify([agent,account,system])).digest('hex')
  }
  return keys
}

export async function readOrcaAccountUsage() {
  const call=await localOrca()
  const result=await call('accounts.list',{refreshUsage:false})
  if (!result.rateLimits) throw Error('Orca account usage is unavailable')
  return {
    ...accountUsageFrom(result.rateLimits),
    codex: parseProviderUsage(result.rateLimits.codex, 'codex', Date.now()),
    connected: connectedAgentsFrom(result),
    accountKeys: accountKeysFrom(result),
  }
}
