// Optional setup for direct prompts in agent sessions inside Orca.
import path from 'node:path'
import {stat} from 'node:fs/promises'
import {hookAgents,installAgentHooks} from './src/setup.mjs'

const args = process.argv.slice(2)
const homeFlag = args.indexOf('--codex-home')
const codexHome = homeFlag < 0 ? undefined : args.splice(homeFlag,2)[1]
if (!args.length || args.some(agent => !hookAgents.includes(agent)) ||
    (homeFlag >= 0 && (!codexHome || !path.isAbsolute(codexHome) || !args.includes('codex')))) {
  console.error('Usage: node setup-hooks.mjs codex|claude|antigravity [...] [--codex-home <absolute path>]')
  process.exitCode = 2
} else {
  if (codexHome && !(await stat(codexHome)).isDirectory()) throw Error('Codex home must be an existing directory.')
  for (const agent of new Set(args)) {
    const results = await installAgentHooks(agent,{targetHome:agent === 'codex' ? codexHome : undefined})
    for (const result of results) {
      if (result.error) {
        console.error(agent+': '+result.file+' ('+result.error.message+')')
        process.exitCode = 1
      } else console.log(agent+': '+result.file+' ('+(result.changed ? 'updated' : 'already configured')+')')
    }
  }
}
