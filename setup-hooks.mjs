// Optional setup for sessions already running inside Orca. Run once per agent.
import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises'

const args=process.argv.slice(2)
const events={codex:['UserPromptSubmit','PreToolUse'],claude:['UserPromptSubmit','PreToolUse'],gemini:['BeforeAgent','BeforeTool']}
if(!args.length || args.some(a=>!Object.hasOwn(events,a))){
  console.error('Usage: node setup-hooks.mjs codex|claude|gemini [...]')
  process.exitCode=2
} else {
  const home=os.homedir(),dir=path.join(home,'.orca-project-budget')
  const bytes=await readFile(new URL('./src/guard.mjs',import.meta.url))
  const hash=createHash('sha256').update(bytes).digest('hex').slice(0,16)
  const target=path.join(dir,'project-budget-'+hash+'.mjs')
  await mkdir(dir,{recursive:true})
  await writeFile(target,bytes,{mode:0o600})
  const settings={
    codex:path.join(process.env.CODEX_HOME||path.join(home,'.codex'),'hooks.json'),
    claude:path.join(process.env.CLAUDE_CONFIG_DIR||path.join(home,'.claude'),'settings.json'),
    gemini:path.join(home,'.gemini','settings.json')
  }
  // A fixed command avoids interpolating user-controlled filesystem paths into a shell.
  for(const agent of new Set(args)){
    const file=settings[agent]
    const relative='project-budget-'+hash+'.mjs'
    const command='node -e "const p=require(\'node:path\').join(require(\'node:os\').homedir(),\'.orca-project-budget\',\''+relative+'\');process.argv=[process.execPath,p,\''+agent+'\'];import(require(\'node:url\').pathToFileURL(p).href)"'
    async function current(){try{return await readFile(file,'utf8')}catch(e){if(e.code==='ENOENT')return null;throw e}}
    const original=await current()
    const config=JSON.parse((original??'{}').replace(/^\uFEFF/,''))
    config.hooks??={}
    let changed=false
    for(const event of events[agent]){
      const groups=config.hooks[event]??=[]
      const old=groups.flatMap(g=>g.hooks||[]).find(h=>h.command?.startsWith(command.split(relative)[0]) && h.command.endsWith(command.split(relative)[1]))
      if(old?.command===command)continue
      if(old)old.command=command
      else groups.push({hooks:[{type:'command',command,...(agent==='gemini'?{name:'orca-project-budget'}:{})}]})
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
