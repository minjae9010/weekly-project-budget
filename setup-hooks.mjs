import path from 'node:path'
import {stat} from 'node:fs/promises'
import {hookAgents,agentHookFiles,cleanupGuards,installAgentHooks,removeAgentHooks} from './src/setup.mjs'
import {codexHookApproval} from './src/codex-hooks.mjs'

function parse(args) {
  if(args.length===1 && args[0]==='--prune-unused') return {pruneUnused:true}
  const agents=new Set()
  const flags=new Set()
  let codexHome,codexBin
  for(let index=0;index<args.length;index++){
    const arg=args[index]
    if(hookAgents.includes(arg)){
      agents.add(arg)
      continue
    }
    if(flags.has(arg) || !['--all','--remove','--codex-home','--codex-bin'].includes(arg)) return null
    flags.add(arg)
    if(arg==='--all' || arg==='--remove') continue
    const value=args[++index]
    if(!value || !path.isAbsolute(value) || (process.platform==='win32' && path.parse(value).root.length<3)) return null
    if(arg==='--codex-home') codexHome=value
    else codexBin=value
  }
  const remove=flags.has('--remove')
  const all=flags.has('--all')
  if((!remove && (all || codexBin || !agents.size)) || (all && agents.size)) return null
  const selected=agents.size ? [...agents] : hookAgents
  if((codexHome || codexBin) && !selected.includes('codex')) return null
  return {remove,selected,codexHome,codexBin}
}

async function run({remove,selected,codexHome,codexBin,pruneUnused}) {
  if(pruneUnused) {
    const {deleted,kept}=await cleanupGuards({pruneUnused:true})
    console.log('사용하지 않는 가드 삭제: '+deleted.length+'개, 유지: '+kept.length+'개')
    return 0
  }
  const extraFiles=[]
  let exit=0
  if(codexHome) {
    // 다른 에이전트도 변경하기 전에 명시적으로 지정한 홈을 검증한다.
    await agentHookFiles('codex',{targetHome:codexHome})
    if(!remove && !(await stat(codexHome)).isDirectory()) throw Error('Codex 홈은 이미 존재하는 디렉터리여야 합니다.')
  }
  if(remove && selected.includes('codex')){
    try {
      const {revoked,failed,trustLeft}=await codexHookApproval({getCodexPath:()=>codexBin}).revoke({targetHome:codexHome})
      if(revoked) console.log('Codex 승인 제거: '+revoked)
      if(failed || trustLeft){
        console.error('남은 Codex 승인: '+trustLeft+'개. Codex 실행 경로를 확인한 뒤 --remove를 다시 실행하세요.')
        exit=1
      }
    } catch (error) {
      console.error('Codex 승인 제거: '+error.message)
      exit=1
    }
  }
  for(const agent of selected){
    try {
      const options={targetHome:agent==='codex' ? codexHome : undefined}
      const results=await (remove ? removeAgentHooks : installAgentHooks)(agent,options)
      for(const result of results){
        if(remove) extraFiles.push(result.file)
        if(result.error){
          console.error(agent+': '+result.file+' ('+result.error.message+')')
          exit=1
        } else {
          const status=remove ? (result.removed ? 'removed' : 'not installed') : (result.changed ? 'updated' : 'already configured')
          console.log(agent+': '+result.file+' ('+status+')')
        }
      }
    } catch (error) {
      console.error(agent+': '+error.message)
      exit=1
    }
  }
  if(remove){
    try {
      await cleanupGuards({extraFiles})
    } catch (error) {
      console.error('가드 정리: '+error.message)
      exit=1
    }
  }
  return exit
}

const options=parse(process.argv.slice(2))
if(!options){
  console.error('Usage: node setup-hooks.mjs codex|claude|antigravity [...] [--codex-home <absolute path>]')
  console.error('       node setup-hooks.mjs --remove [codex|claude|antigravity ... | --all] [--codex-home <absolute path>] [--codex-bin <absolute path>]')
  console.error('       node setup-hooks.mjs --prune-unused')
  process.exitCode=2
} else {
  try {
    process.exitCode=await run(options)
  } catch(error) {
    console.error(error.message)
    process.exitCode=1
  }
}
