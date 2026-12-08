import path from 'node:path'
import os from 'node:os'
import {appendFile, mkdir, open, readdir, writeFile, readFile, rename, stat, unlink} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'

const folder = path.join(os.homedir(), '.orca-project-budget')
const file = path.join(folder, 'policy.json')
export const antigravityJournal = path.join(folder, 'antigravity-invocations.jsonl')
export async function hasInstalledGuard(home=os.homedir()) {
  try {
    const entries=await readdir(path.join(home,'.orca-project-budget'),{withFileTypes:true})
    return entries.some(entry=>entry.isFile() &&
      /^(?:project-budget-[0-9a-f]{16}\.mjs|weekly-budget-[0-9a-f]{16}\.cmd)$/.test(entry.name))
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

export async function savePolicy(policy) {
  await mkdir(folder, {recursive:true,mode:0o700})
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
  const reset = match?.resets?.[agent] ??
    (agent === 'antigravity' ? match?.antigravityReset : agent === 'codex' ? policy.reset : policy.resets?.[agent])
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
  await mkdir(folder,{recursive:true,mode:0o700})
  await withJournalLock(antigravityJournal,()=>appendFile(antigravityJournal,JSON.stringify(row)+'\n',{mode:0o600}),{wait:true})
}

export async function withJournalLock(journal,run,{wait=false}={}) {
  const lock=journal+'.lock'
  const deadline=Date.now()+2000
  let handle
  while (!handle) {
    try {
      handle=await open(lock,'wx',0o600)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!wait) return
      if (Date.now() >= deadline) {
        // 오래된 잠금이 남아도 호출 기록은 계속 쓰되, 잠금 중에는 트리밍하지 않는다.
        const entry=await stat(lock).catch(err=>{if(err.code !== 'ENOENT') throw err})
        if (!entry) continue
        if (Date.now()-entry.mtimeMs > 60000) return run()
        throw error
      }
      await delay(20)
    }
  }
  try {
    return await run()
  } finally {
    await handle.close().finally(()=>unlink(lock).catch(()=>{}))
  }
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
