import {createHash,randomUUID} from 'node:crypto'
import {createConnection} from 'node:net'
import {lstat,readFile} from 'node:fs/promises'
import path from 'node:path'
import {profilePath} from './guard.mjs'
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

// This credential is restricted to one read-only account snapshot. Keep the
// operation and parameters fixed, with no general RPC client or hook access.
async function listAccounts() {
  const file = path.join(profilePath(), 'orca-runtime.json')
  if (process.platform !== 'win32') {
    const entry = await lstat(file)
    if (!entry.isFile() || entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0) throw Error('Untrusted Orca metadata')
  }
  const metadata = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  const kind = process.platform === 'win32' ? 'named-pipe' : 'unix'
  const endpoint = metadata.transports?.find(transport => transport.kind === kind)?.endpoint
  if (typeof endpoint !== 'string' || typeof metadata.authToken !== 'string' || !metadata.authToken) {
    throw Error('Local Orca connection is unavailable')
  }
  if (kind === 'named-pipe') {
    if (!/^\\\\\.\\pipe\\orca[-_.]/i.test(endpoint)) throw Error('Orca endpoint is not a local pipe')
  } else {
    if (!path.isAbsolute(endpoint)) throw Error('Orca socket path is not absolute')
    const [socket, folder] = await Promise.all([lstat(endpoint), lstat(path.dirname(endpoint))])
    if (!socket.isSocket() || !folder.isDirectory() || socket.uid !== process.getuid() ||
        folder.uid !== process.getuid() || (folder.mode & 0o077) !== 0) throw Error('Untrusted Orca socket')
  }

  return new Promise((resolve, reject) => {
    const id = randomUUID()
    const socket = createConnection(endpoint)
    let pending = ''
    function fail() {
      reject(Error('Orca request failed'))
      socket.destroy()
    }
    const timeout = setTimeout(fail, 4000)
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(JSON.stringify({
      id, authToken: metadata.authToken, method: 'accounts.list', params: {refreshUsage: false},
    }) + '\n'))
    socket.once('error', fail)
    socket.once('close', () => {
      clearTimeout(timeout)
      reject(Error('Orca closed the connection'))
    })
    socket.on('data', chunk => {
      pending += chunk
      if (pending.length > 4 * 1024 * 1024) return fail()
      for (let newline; (newline = pending.indexOf('\n')) !== -1;) {
        const line = pending.slice(0, newline).trim()
        pending = pending.slice(newline + 1)
        if (!line) continue
        try {
          const response = JSON.parse(line)
          if (response.id !== id) continue
          if (!response.ok || !response.result?.rateLimits ||
              (response._meta?.runtimeId && response._meta.runtimeId !== metadata.runtimeId)) return fail()
          resolve(response.result)
          socket.destroy()
          return
        } catch {
          return fail()
        }
      }
    })
  })
}

export async function readOrcaAccountUsage() {
  const result=await listAccounts()
  return {
    ...accountUsageFrom(result.rateLimits),
    codex: parseProviderUsage(result.rateLimits.codex, 'codex', Date.now()),
    connected: connectedAgentsFrom(result),
    accountKeys: accountKeysFrom(result),
  }
}
