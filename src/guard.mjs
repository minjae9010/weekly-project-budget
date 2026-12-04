import path from 'node:path'
import os from 'node:os'
import {appendFile, mkdir, writeFile, readFile, rename} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'

const folder = path.join(os.homedir(), '.orca-project-budget')
const file = path.join(folder, 'policy.json')
export const antigravityJournal = path.join(folder, 'antigravity-invocations.jsonl')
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
  if (!policy?.enabled || !cwd || now-policy.updated > 60000 || !isOrca(env)) return
  const norm = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
  const here = norm(cwd)
  const match = policy.spaces.map(s=>({...s, path:norm(s.path)}))
    .sort((a,b)=>b.path.length-a.path.length)
    .find(s=>here===s.path || here.startsWith(s.path.endsWith(path.sep)?s.path:s.path+path.sep))
  const reset = agent === 'antigravity' ? match?.antigravityReset : agent === 'codex' ? policy.reset : policy.resets?.[agent]
  if (reset > now && (agent === 'codex' ? match?.blocked : match?.agents?.[agent])) return denialMessage(policy.language)
}
function isOrca(env) {
  return env.ORCA_AGENT_SESSION_ID || env.ORCA_TERMINAL_HANDLE || env.ORCA_STRUCTURED_SESSION ||
    env.ORCA_CLI_COMMAND || env.ORCA_PANE_KEY || env.ORCA_WORKTREE_ID
}
export function antigravityPool(model) {
  const name = typeof model === 'string' ? model.toLowerCase() : ''
  if (/\bgemini\b/.test(name)) return 'gemini'
  if (/\b(?:claude|gpt)\b/.test(name)) return 'claude-gpt'
  return null
}
async function recordAntigravityInvocation(event, cwd) {
  if (typeof event.conversationId !== 'string' || !Number.isInteger(event.invocationNum) || !cwd) return
  const id = createHash('sha256').update(JSON.stringify([event.conversationId,event.invocationNum,event.initialNumSteps])).digest('hex')
  const row = {id, cwd, at:Date.now(), pool:antigravityPool(event.modelName)}
  await mkdir(folder,{recursive:true})
  await appendFile(antigravityJournal,JSON.stringify(row)+'\n',{mode:0o600})
}
export function denialOutput(agent, event, reason) {
  if (agent === 'antigravity' && event === 'PreInvocation') return {
    terminationBehavior:'terminate', injectSteps:[{errorMessage:{userMessage:reason}}],
  }
  if (agent === 'antigravity' && event === 'PreToolUse') return {decision:'deny',reason}
  if (event === 'UserPromptSubmit') return {decision:'block',reason}
  if (event === 'PreToolUse') return {
    hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason},
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const agent=process.argv[2] || 'codex'
    if (isOrca(process.env)) {
      let input = ''
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) input += chunk
      const event = JSON.parse(input)
      const cwd = event.cwd || (event.workspacePaths?.length === 1 ? event.workspacePaths[0] : null)
      if (agent === 'antigravity' && event.hookEventName === 'PostInvocation') {
        await recordAntigravityInvocation(event,cwd)
      } else {
        const policy = JSON.parse(await readFile(file,'utf8'))
        const reason = reasonFor(policy,cwd,process.env,Date.now(),agent)
        const output = reason && denialOutput(agent,event.hookEventName ?? event.hook_event_name,reason)
        if(output) process.stdout.write(JSON.stringify(output))
      }
    }
  } catch { /* Orca closed, stale or unavailable: let the session proceed. */ }
}
