import {randomUUID} from 'node:crypto'
import {lstat, readFile} from 'node:fs/promises'
import {createConnection} from 'node:net'
import os from 'node:os'
import path from 'node:path'

const pendingMessage = 'Claude usage updates the next time Claude runs.'

export function accountUsageFrom(rateLimits, now = Date.now()) {
  return Object.fromEntries(['claude', 'antigravity'].map(provider => {
    const account = rateLimits?.[provider]
    if (account?.status !== 'ok') {
      return [provider, {state: account?.error === pendingMessage || !account || !account.error ? 'pending' : 'unavailable', windows: []}]
    }

    function parseWindow(value, group = null) {
      const percent = value?.usedPercent
      const minutes = value?.windowMinutes
      const reset = value?.resetsAt
      if (!Number.isFinite(percent) || percent < 0 || percent > 100 ||
          !Number.isFinite(minutes) || minutes < 0 ||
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
    return [provider, {state: windows.length ? 'ok' : 'pending', windows,
      ...(Number.isFinite(account.updatedAt) ? {observedAt:account.updatedAt} : {})}]
  }))
}

export function profilePath() {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca')
}

export async function readOrcaAccountUsage() {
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
      reject(Error('Orca account usage is unavailable'))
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
      reject(Error('Orca closed the account usage connection'))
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
          resolve(accountUsageFrom(response.result.rateLimits))
          socket.destroy()
          return
        } catch {
          return fail()
        }
      }
    })
  })
}
