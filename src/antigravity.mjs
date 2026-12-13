import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {lstat,readFile,rename,unlink,writeFile} from 'node:fs/promises'
import {antigravityJournal, antigravityPool, foldPath, withJournalLock} from './guard.mjs'

const normalize = value => foldPath(path.resolve(value))
const journalRetention = 8 * 24 * 60 * 60 * 1000

export async function readInvocations({file=antigravityJournal,now=Date.now()}={}) {
  const raw = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  const unique = new Map()
  let expired = false
  for (const line of raw.split('\n')) {
    if (!line) continue
    try {
      const event = JSON.parse(line)
      if (typeof event?.id !== 'string' || typeof event.cwd !== 'string' || !Number.isFinite(event.at)) continue
      if (event.at < now-journalRetention) expired = true
      else if (!unique.has(event.id)) unique.set(event.id, event)
    } catch { /* 이전 버전 훅이 마지막 줄을 쓰는 중일 수 있다. */ }
  }
  const recent = [...unique.values()]
  if (expired) await trimJournal(file,raw,recent).catch(()=>{})
  return recent
}

async function trimJournal(file,raw,recent) {
  return withJournalLock(file,async()=>{
    if (!(await lstat(file)).isFile() || raw !== await readFile(file,'utf8')) return
    const data=recent.map(event=>JSON.stringify(event)+'\n').join('')
    const temp=file+'.'+randomUUID()+'.tmp'
    try {
      await writeFile(temp,data,{flag:'wx',mode:0o600})
      // 잠금을 사용하지 않는 구버전 훅이 추가한 내용도 덮어쓰지 않는다.
      if (!(await lstat(file)).isFile() || raw !== await readFile(file,'utf8')) return
      await rename(temp,file)
    } finally {
      await unlink(temp).catch(()=>{})
    }
  })
}

// Apply the same precision to displayed usage and enforcement, including previously saved fractions.
export function projectPercent(window, id) {
  const used = window.projects[id]
  return used == null ? null : Number(used.toFixed(10))
}

// 주간 한도는 기존 저장 키(gemini, claude-gpt, all)를 유지하고, 그 외 기간은 기간 접미사를 붙입니다.
export function antigravityWindowKey(pool, minutes) {
  if (minutes === 10080) return pool
  return `${pool}:${minutes === 300 ? '5h' : `${minutes}m`}`
}

export function assignAntigravityUsage(previous, usage, invocations, spaces) {
  if (usage?.state !== 'ok' || !Number.isFinite(usage.observedAt)) return previous
  const at = usage.observedAt
  const roots = spaces.map(w => ({id:w.projectId, dir:normalize(w.path)})).sort((a,b) => b.dir.length - a.dir.length)
  let next = previous
  for (const window of usage.windows) {
    if (!Number.isFinite(window.minutes) || window.minutes <= 0 || !window.reset) continue
    const pool = window.group ? antigravityPool(window.group) : 'all'
    if (!pool) continue
    const key = antigravityWindowKey(pool, window.minutes)
    const prior = previous[key]
    if (prior?.at >= at) continue
    const sameWindow = prior && Math.abs(prior.reset - window.reset) <= 2000
    // Orca가 같은 창에서 사용률을 낮춰 보고할 수 있으므로, 프로젝트 누적치는 창이 바뀔 때만 초기화합니다.
    const projects = sameWindow ? {...prior.projects} : {}
    const peak = sameWindow ? prior.peakPercent ?? prior.percent : window.percent
    const delta = window.percent - peak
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
    next[key] = {at, since:sameWindow && window.percent === peak && prior.percent === peak ? prior.since ?? prior.at : at,
      peakPercent:Math.max(peak, window.percent),
      reset:window.reset, percent:window.percent, minutes:window.minutes, group:window.group ?? null, projects}
  }
  return next
}
