import path from 'node:path'
import {readFile} from 'node:fs/promises'
import {antigravityJournal, antigravityPool} from './guard.mjs'

const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)

export async function readInvocations() {
  const raw = await readFile(antigravityJournal, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  const unique = new Map()
  for (const line of raw.split('\n')) {
    if (!line) continue
    try {
      const event = JSON.parse(line)
      if (typeof event.id === 'string' && typeof event.cwd === 'string' &&
          Number.isFinite(event.at) && !unique.has(event.id)) unique.set(event.id, event)
    } catch { /* A concurrent hook may still be finishing the final line. */ }
  }
  return [...unique.values()]
}

// Apply the same precision to displayed usage and enforcement, including previously saved fractions.
export function projectPercent(window, id) {
  const used = window.projects[id]
  return used == null ? null : Number(used.toFixed(10))
}

export function assignAntigravityUsage(previous, usage, invocations, spaces) {
  if (usage?.state !== 'ok' || !Number.isFinite(usage.observedAt)) return previous
  const at = usage.observedAt
  const roots = spaces.map(w => ({id:w.projectId, dir:normalize(w.path)})).sort((a,b) => b.dir.length - a.dir.length)
  let next = previous
  for (const window of usage.windows) {
    if (window.minutes !== 10080 || !window.reset) continue
    const pool = window.group ? antigravityPool(window.group) : 'all'
    if (!pool) continue
    const prior = previous[pool]
    if (prior?.at >= at) continue
    const sameWindow = prior && Math.abs(prior.reset - window.reset) <= 2000
    // Orca can adjust a reported percentage down while the same window is active.
    // The project's accumulated usage expires when the provider window changes.
    const projects = sameWindow ? {...prior.projects} : {}
    const delta = sameWindow ? window.percent - prior.percent : 0
    if (delta > 0) {
      const eligible = invocations.filter(event => event.at > (prior.since ?? prior.at) && event.at <= at &&
        (pool === 'all' || event.pool === pool))
      const counts = new Map()
      for (const event of eligible) {
        const cwd = normalize(event.cwd)
        const project = roots.find(w => cwd === w.dir || cwd.startsWith(w.dir.endsWith(path.sep) ? w.dir : w.dir + path.sep))
        if (project) counts.set(project.id, (counts.get(project.id) || 0) + 1)
      }
      for (const [id, count] of counts) {
        projects[id] = (projects[id] || 0) + delta * count / eligible.length
      }
    }
    if (next === previous) next = {...previous}
    next[pool] = {at, since:sameWindow && delta === 0 ? prior.since ?? prior.at : at,
      reset:window.reset, percent:window.percent, projects}
  }
  return next
}
