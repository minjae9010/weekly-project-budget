import path from 'node:path'
import { open, readdir, stat } from 'node:fs/promises'
import { foldPath } from './guard.mjs'

const week = 7 * 86400000
const normalize = value => foldPath(path.resolve(value))

// Session snapshots may round the same reset timestamp to adjacent seconds.
const sameWindow = (a,b) => Math.abs(a-b)<=2000
const periodKey = minutes => minutes === 10080 ? 'weekly' : minutes === 300 ? '5h' : `${minutes}m`

// 이벤트에서 지정한 한도 창(5시간·주간 등)의 리셋 시각과 사용률을 꺼냅니다.
function windowReading(event, windowKey) {
  if (event.limits && Object.hasOwn(event.limits, windowKey)) return event.limits[windowKey]
  if (windowKey === 'weekly') return { reset: event.reset || 0, percent: event.percent ?? null }
  return { reset: 0, percent: null }
}

export function recordAccount(previous, reading, events, windowMs = week, windowKey = 'weekly') {
  // A delayed poll from another reset must not replace a newer window.
  if (previous && reading.at < previous.at) return previous
  let since=reading.reset-windowMs, baseline=null
  let checkpoints=[]
  if(previous && sameWindow(previous.reset,reading.reset)){
    since=previous.since ?? since; baseline=previous.baseline ?? null
    if(reading.percent<previous.percent){ since=reading.at; baseline=reading.percent }
    else checkpoints = previous.checkpoints ?? [{at:previous.at, percent:previous.percent}]
  } else if (!previous && events.some(e=>{
    const sample = windowReading(e, windowKey)
    return e.at>=since && e.at<=reading.at && sameWindow(sample.reset,reading.reset) && sample.percent!=null && sample.percent>reading.percent+1
  })){
    since=reading.at; baseline=reading.percent
  }
  if (checkpoints.at(-1)?.percent !== reading.percent) {
    checkpoints = [...checkpoints, {at:reading.at, percent:reading.percent}]
  }
  return {...reading,since,baseline,checkpoints}
}

export function estimate(events, workspaces, now = Date.now(), account = null, windowMs = week, windowKey = 'weekly') {
  const paths = workspaces.filter(w => w.projectId && w.path).map(w => ({ id: w.projectId, path: normalize(w.path) })).sort((a,b) => b.path.length - a.path.length)
  const ordered = events.filter(e => e.at <= now && e.at >= now - windowMs).sort((a,b) => a.at - b.at)
  const live = account?.reset>now ? account : null
  const lastEvent = live ? null : ordered.findLast(e => {
    const sample = windowReading(e, windowKey)
    return sample.reset > now && (!account || e.at>account.at)
  })
  const lastReset = live ? live.reset : lastEvent ? windowReading(lastEvent, windowKey).reset : 0
  if (!lastReset) return { reset: 0, account: null, used: {} }
  const used = {}, pending = new Map(), byFolder = new Map()
  let previous = live?.baseline ?? null
  // Merge account observations with session readings. Tokens at the same time as
  // a poll belong to that poll; replaying a saved window reproduces the same split.
  const checkpoints = live?.checkpoints ?? (live ? [live] : [])
  let cursor = 0
  function observe(percent) {
    if (previous === null || percent === 0 && previous === 0) {
      previous = percent
      pending.clear()
      return
    }
    if (percent <= previous) return
    const weight = [...pending.values()].reduce((sum,n) => sum+n, 0)
    for (const [project,n] of pending) if (project) used[project] = (used[project] || 0) + (percent-previous)*n/weight
    pending.clear()
    previous = percent
  }
  for (const e of ordered) {
    const sample = windowReading(e, windowKey)
    if (e.at < (live?.since ?? lastReset-windowMs) || (sample.reset && !sameWindow(sample.reset,lastReset))) continue
    if (live && e.at <= live.at && sample.percent != null && sample.percent > live.percent) continue
    while (cursor < checkpoints.length && checkpoints[cursor].at < e.at) observe(checkpoints[cursor++].percent)
    if (!byFolder.has(e.cwd)) {
      const dir = normalize(e.cwd)
      byFolder.set(e.cwd, paths.find(w => dir === w.path || dir.startsWith(w.path.endsWith(path.sep) ? w.path : w.path + path.sep))?.id || '')
    }
    const id = byFolder.get(e.cwd)
    if (e.weight > 0) pending.set(id, (pending.get(id) || 0) + e.weight)
    if (sample.percent != null && sample.reset) observe(sample.percent)
  }
  while (cursor < checkpoints.length) observe(checkpoints[cursor++].percent)
  return { reset: lastReset, account: previous ?? live?.percent ?? null, used }
}

async function walk(dir, paths) {
  let entries
  try { entries = await readdir(dir, {withFileTypes:true}) } catch(e) { if(e.code === 'ENOENT') return; throw e }
  for (const entry of entries) {
    const file = path.join(dir,entry.name)
    if (entry.isDirectory()) await walk(file, paths)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) paths.push(file)
  }
}

// Only retain the small metadata and usage records. Prompt/output lines can span megabytes.
async function readAdded(file, record, end, cutoff) {
  const fd = await open(file,'r')
  let position = record.offset, fragments = [], length = 0
  try {
    const buf = Buffer.allocUnsafe(256*1024)
    while (position < end) {
      const {bytesRead:n} = await fd.read(buf,0,Math.min(buf.length,end-position),position)
      if (!n) break
      let start = 0
      while (start < n) {
        const newline = buf.subarray(start,n).indexOf(10)
        const finish = newline < 0 ? n : start + newline
        length += finish-start
        if (length <= 256*1024) fragments.push(Buffer.from(buf.subarray(start,finish)))
        if (newline < 0) break
        if (length <= 256*1024) {
          const line = Buffer.concat(fragments)
          const head = line.toString('utf8',0,230)
          if (head.includes('"type":"session_meta"') || head.includes('"type":"token_count"')) {
            let row
            try { row = JSON.parse(line.toString('utf8')) } catch {}
            if (row?.type === 'session_meta') record.cwd = row.payload.cwd
            if (row?.type === 'event_msg' && row.payload?.type === 'token_count' && record.cwd) {
              const at = Date.parse(row.timestamp), info = row.payload.info
              const total = info?.total_token_usage?.total_tokens
              const delta = Number.isFinite(total) ? Math.max(0,total-(record.total ?? (total-(info.last_token_usage?.total_tokens || 0)))) : 0
              if (Number.isFinite(total)) record.total = total
              const limits = row.payload.rate_limits
              const parsed = {}
              if (!limits?.limit_id || limits.limit_id === 'codex') {
                for (const item of [limits?.primary, limits?.secondary]) {
                  if (!item || !Number.isFinite(item.window_minutes) || item.window_minutes <= 0 || !Number.isFinite(item.used_percent)) continue
                  parsed[periodKey(item.window_minutes)] = { reset: (item.resets_at || 0) * 1000, percent: item.used_percent, minutes: item.window_minutes }
                }
              }
              const hasLimits = Object.keys(parsed).length > 0
              const weekWindow = parsed.weekly
              if (at >= cutoff && (delta || hasLimits)) {
                record.events.push({
                  at, cwd: record.cwd, weight: delta,
                  reset: weekWindow?.reset || 0, percent: weekWindow?.percent ?? null,
                  ...(hasLimits ? { limits: parsed } : {}),
                })
              }
            }
          }
        }
        fragments = []; length = 0; start = finish+1; record.offset = position+start
      }
      position += n
    }
  } finally { await fd.close() }
}

export function scanner(home) {
  const files = new Map()
  return async function scan(now = Date.now()) {
    const cutoff = now-week, paths = []
    await walk(path.join(home,'sessions'),paths)
    await walk(path.join(home,'archived_sessions'),paths)
    const seen = new Set()
    for (const file of paths) {
      let s
      try { s = await stat(file) } catch(e) { if(e.code === 'ENOENT') continue; throw e }
      if (s.mtimeMs < cutoff) continue
      // Archived rollouts retain their filename.
      const key = path.basename(file)
      seen.add(key)
      let rec = files.get(key)
      if (!rec || rec.offset > s.size) { rec = {offset:0, events:[]}; files.set(key,rec) }
      if (rec.offset < s.size) await readAdded(file,rec,s.size,cutoff)
    }
    for (const key of files.keys()) if (!seen.has(key)) files.delete(key)
    return [...files.values()].flatMap(r => r.events)
  }
}
