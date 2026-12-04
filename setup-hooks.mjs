// Optional setup for sessions already running inside Orca. Run once per agent.
import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,rename,mkdir,stat} from 'node:fs/promises'

const args=process.argv.slice(2)
const homeFlag=args.indexOf('--codex-home')
const codexHome=homeFlag<0?undefined:args.splice(homeFlag,2)[1]
const events={codex:['UserPromptSubmit','PreToolUse'],claude:['UserPromptSubmit','PreToolUse'],
  antigravity:['PreInvocation','PostInvocation','PreToolUse']}
if(!args.length || args.some(a=>!Object.hasOwn(events,a)) ||
  (homeFlag>=0 && (!codexHome || !path.isAbsolute(codexHome) || !args.includes('codex')))){
  console.error('Usage: node setup-hooks.mjs codex|claude|antigravity [...] [--codex-home <absolute path>]')
  process.exitCode=2
} else {
  if(codexHome && !(await stat(codexHome)).isDirectory()) throw Error('Codex home must be an existing directory.')
  const home=os.homedir(),dir=path.join(home,'.orca-project-budget')
  const bytes=await readFile(new URL('./src/guard.mjs',import.meta.url))
  const hash=createHash('sha256').update(bytes).digest('hex').slice(0,16)
  const target=path.join(dir,'project-budget-'+hash+'.mjs')
  await mkdir(dir,{recursive:true})
  await writeFile(target,bytes,{mode:0o600})
  const settings={
    codex:path.join(codexHome||process.env.CODEX_HOME||path.join(home,'.codex'),'hooks.json'),
    claude:path.join(process.env.CLAUDE_CONFIG_DIR||path.join(home,'.claude'),'settings.json'),
    antigravity:path.join(process.env.GEMINI_HOME || path.join(home,'.gemini'),'config','hooks.json')
  }
  // A fixed command avoids interpolating user-controlled filesystem paths into a shell.
  for(const agent of new Set(args)){
    const file=settings[agent]
    const relative='project-budget-'+hash+'.mjs'
    const command='node -e "const p=require(\'node:path\').join(require(\'node:os\').homedir(),\'.orca-project-budget\',\''+relative+'\');process.argv=[process.execPath,p,\''+agent+'\'];import(require(\'node:url\').pathToFileURL(p).href)"'
    const [prefix,suffix]=command.split(relative)
    function ownsHook(hook){
      if(typeof hook.command!=='string')return false
      if(hook.command.startsWith(prefix) && hook.command.endsWith(suffix))return true
      // Early Windows versions installed a versioned .cmd instead of the Node launcher.
      const legacy=hook.command.replace(/^"(.*)"$/,'$1')
      return agent==='codex' && process.platform==='win32' &&
        path.dirname(legacy).replaceAll('/','\\').toLowerCase()===dir.toLowerCase() &&
        /^weekly-budget-[0-9a-f]{16}\.cmd$/i.test(path.basename(legacy))
    }
    async function current(){try{return await readFile(file,'utf8')}catch(e){if(e.code==='ENOENT')return null;throw e}}
    const original=await current()
    const config=JSON.parse((original??'{}').replace(/^\uFEFF/,''))
    const antigravity=agent==='antigravity'
    const eventConfig=antigravity ? (config['orca-project-budget']??={}) : (config.hooks??={})
    let changed=false
    for(const event of events[agent]){
      const direct=antigravity && event!=='PreToolUse'
      const groups=eventConfig[event]??=[]
      const owned=(direct ? groups : groups.flatMap(g=>g.hooks||[])).filter(ownsHook)
      const keeper=owned.find(h=>h.command===command) ?? owned[0]
      if(keeper?.command===command && owned.length===1)continue
      if(keeper){
        keeper.command=command
        eventConfig[event]=direct ? groups.filter(h=>h===keeper || !ownsHook(h)) : groups.filter(group=>{
          if(!group.hooks?.some(h=>h!==keeper && ownsHook(h)))return true
          group.hooks=group.hooks.filter(h=>h===keeper || !ownsHook(h))
          return group.hooks.length>0
        })
      } else {
        const handler={type:'command',command}
        groups.push(direct ? handler : {...(antigravity ? {matcher:'*'} : {}),hooks:[handler]})
      }
      changed=true
    }
    if(changed){
      await mkdir(path.dirname(file),{recursive:true})
      const temp=file+'.'+randomUUID()+'.tmp'
      if(original!==await current())throw Error('Settings changed during setup. Retry.')
      await writeFile(temp,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600})
      await rename(temp,file)
    }
    console.log(agent+': '+file+' ('+(changed?'updated':'already configured')+')')
  }
}
