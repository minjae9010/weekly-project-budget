import {execFile} from 'node:child_process'
import path from 'node:path'
import {promisify} from 'node:util'

const run = promisify(execFile)
const options = {windowsHide:true,timeout:4000,maxBuffer:1024*1024}

// An agent can cache its hook command for the lifetime of the process.
// Inspect process names and start times only. Unknown start times defer deletion.
export async function oldestAgentStart() {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    if (!root || !path.isAbsolute(root)) throw Error('Windows system path unavailable')
    const shell = path.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const script = `
      $ErrorActionPreference = 'Stop'
      $oldest = [long]::MaxValue
      foreach ($p in (Get-Process)) {
        # The Windows sandbox service has no user session or cached hook command.
        if ($p.ProcessName -eq 'codex-windows-sandbox-service') { continue }
        if ($p.ProcessName -notmatch '^(codex(-.+)?|claude|agy|antigravity)$') { continue }
        if (!$p.StartTime) { exit 1 }
        $oldest = [Math]::Min($oldest, ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds())
      }
      Write-Output $oldest`
    const {stdout} = await run(shell,['-NoProfile','-NonInteractive','-Command',script],options)
    if (!/^\d+$/.test(stdout.trim())) throw Error('Agent start times unavailable')
    return Number(stdout.trim())
  }
  const {stdout} = await run('/bin/ps',['-ax','-o','lstart=,comm='],{
    ...options,env:{LC_ALL:'C',TZ:'UTC'},
  })
  let oldest = Infinity
  for (const line of stdout.trim().split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 6) throw Error('Agent start times unavailable')
    if (!/^(codex(-.+)?|claude|agy|antigravity)$/i.test(path.basename(parts.slice(5).join(' ')))) continue
    const at = Date.parse(parts.slice(0,5).join(' ')+' UTC')
    if (!Number.isFinite(at)) throw Error('Agent start times unavailable')
    oldest = Math.min(oldest,at)
  }
  return oldest
}
