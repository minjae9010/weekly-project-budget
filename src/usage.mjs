import path from 'node:path'
import { open, readdir, stat } from 'node:fs/promises'

const week = 7 * 86400000
const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)

// Session snapshots may round the same reset timestamp to adjacent seconds.
const sameWindow = (a,b) => Math.abs(a-b)<=2000

export function recordAccount(previous, reading, events) {
  let since=reading.reset-week, baseline=null
  if(previous && sameWindow(previous.reset,reading.reset)){
    since=previous.since; baseline=previous.baseline
    if(reading.percent<previous.percent){ since=reading.at; baseline=reading.percent }
  } else if (!previous && events.some(e=>e.at>=since && e.at<=reading.at && sameWindow(e.reset,reading.reset) && e.percent>reading.percent+1)){
    since=reading.at; baseline=reading.percent
  }
  return {...reading,since,baseline}
}

export function estimate(events, workspaces, now = Date.now(), account = null) {
  const paths = workspaces.filter(w => w.projectId && w.path).map(w => ({ id: w.projectId, path: normalize(w.path) })).sort((a,b) => b.path.length - a.path.length)
  const ordered = events.filter(e => e.at <= now && e.at >= now - week).sort((a,b) => a.at - b.at)
  const live = account?.reset>now ? account : null
  const last = live ?? ordered.findLast(e => e.reset > now && (!account || e.at>account.at))
  if (!last) return { reset: 0, account: null, used: {} }
  const used = {}, pending = new Map(), byFolder = new Map()
  let previous = live?.baseline ?? null
  for (const e of ordered) {
    if (e.at < (live?.since ?? last.reset-week) || (e.reset && !sameWindow(e.reset,last.reset))) continue
    if (live && (e.at>live.at || (e.percent!=null && e.percent>live.percent))) continue
    if (!byFolder.has(e.cwd)) {
      const dir = normalize(e.cwd)
      byFolder.set(e.cwd, paths.find(w => dir === w.path || dir.startsWith(w.path.endsWith(path.sep) ? w.path : w.path + path.sep))?.id || '')
    }
    const id = byFolder.get(e.cwd)
    if (e.weight > 0) pending.set(id, (pending.get(id) || 0) + e.weight)
    if (e.percent == null || !e.reset) continue
    if (previous === null) { previous = e.percent; pending.clear(); continue }
    if (e.percent <= previous) continue
    const weight = [...pending.values()].reduce((sum,n) => sum+n, 0)
    for (const [project,n] of pending) if (project) used[project] = (used[project] || 0) + (e.percent-previous)*n/weight
    pending.clear()
    previous = e.percent
  }
  return { reset: last.reset, account: live?.percent ?? previous, used }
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
              const window = (!limits?.limit_id || limits.limit_id === 'codex') && [limits?.primary,limits?.secondary].find(w => w?.window_minutes === 10080 && Number.isFinite(w.used_percent))
              if (at >= cutoff && (delta || window)) record.events.push({ at, cwd:record.cwd, weight:delta, reset:(window?.resets_at || 0)*1000, percent:window?.used_percent ?? null })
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
