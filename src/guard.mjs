import path from 'node:path'
import os from 'node:os'
import {mkdir, writeFile, readFile, rename} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'

const folder = path.join(os.homedir(), '.orca-project-budget')
const file = path.join(folder, 'policy.json')
export async function savePolicy(policy) {
  await mkdir(folder, {recursive:true})
  const temp = file + '.' + process.pid + '.tmp'
  await writeFile(temp, JSON.stringify({...policy, updated:Date.now()}), {mode:0o600})
  await rename(temp, file)
}
export function denialMessage(language) {
  return language === 'ko'
    ? '프로젝트 주간 한도에 도달했습니다. Project Budget 패널에서 한도를 변경할 수 있습니다.'
    : 'This project has reached its weekly limit. You can change the limit in Project Budget.'
}
export function reasonFor(policy, cwd, env, now = Date.now(), agent='codex') {
  const reset=agent==='codex'?policy?.reset:policy?.resets?.[agent]
  if (!policy?.enabled || !cwd || !reset || now >= reset || now-policy.updated > 60000) return
  if (!(env.ORCA_AGENT_SESSION_ID || env.ORCA_TERMINAL_HANDLE || env.ORCA_STRUCTURED_SESSION || env.ORCA_CLI_COMMAND)) return
  const norm = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
  const here = norm(cwd)
  const match = policy.spaces.map(s=>({...s, path:norm(s.path)}))
    .sort((a,b)=>b.path.length-a.path.length)
    .find(s=>here===s.path || here.startsWith(s.path.endsWith(path.sep)?s.path:s.path+path.sep))
  if(agent==='codex'?match?.blocked:match?.agents?.[agent]) return denialMessage(policy.language)
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const policy = JSON.parse(await readFile(file,'utf8'))
    const agent=process.argv[2] || 'codex'
    if (policy.enabled && policy.spaces.some(s=>agent==='codex'?s.blocked:s.agents?.[agent])) {
      let input = ''
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) input += chunk
      const event = JSON.parse(input)
      const reason = reasonFor(policy,event.cwd,process.env,Date.now(),agent)
      if(reason) process.stdout.write(JSON.stringify({continue:false,stopReason:reason,...(agent==='gemini'?{decision:'deny',reason}:event.hook_event_name==='UserPromptSubmit'?{decision:'block',reason}:{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}})}))
    }
  } catch { /* Orca closed, stale or unavailable: let the session proceed. */ }
}
