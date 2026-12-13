import assert from 'node:assert/strict'
import {test} from 'node:test'
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import os from 'node:os'
import path from 'node:path'
import {codexExecutable,readWeeklyLimit,resolveCodexSpawn} from './account.mjs'
import {readOrcaAccountUsage} from './orca-account-usage.mjs'

const windows=process.platform==='win32'
const name=windows?'codex.exe':'codex'
const pathVar=windows?'Path':'PATH'

async function withRoot(run) {
  const rootDir=await realpath(os.tmpdir())
  const root=await mkdtemp(path.join(rootDir,'project-budget-account-'))
  try { await run(root) }
  finally {
    const actual=await realpath(root)
    if(path.dirname(actual)===rootDir && path.basename(actual).startsWith('project-budget-account-'))
      await rm(actual,{recursive:true,force:true})
  }
}

test('Orca account snapshots make one fixed read-only request and never return the token',()=>withRoot(async root=>{
  const endpoint=windows ? '\\\\.\\pipe\\orca-budget-test-'+randomUUID() : path.join(root,'orca.sock')
  const metadata={runtimeId:randomUUID(),authToken:randomUUID(),transports:[{kind:windows?'named-pipe':'unix',endpoint}]}
  await writeFile(path.join(root,'orca-runtime.json'),JSON.stringify(metadata),{mode:0o600})
  const requests=[]
  let runtimeId=metadata.runtimeId
  const server=createServer(socket=>{
    let buffer=''
    socket.setEncoding('utf8')
    socket.on('data',chunk=>{
      buffer+=chunk
      if(!buffer.includes('\n'))return
      requests.push(...buffer.trim().split('\n').map(line=>JSON.parse(line)))
      const result={rateLimits:{codex:{status:'ok',weekly:{usedPercent:25,windowMinutes:10080}}}}
      socket.end(JSON.stringify({id:requests.at(-1).id,ok:true,result,_meta:{runtimeId}})+'\n')
    })
  })
  const previous=process.env.ORCA_USER_DATA_PATH
  try {
    server.listen(endpoint)
    await once(server,'listening')
    if(!windows)await chmod(endpoint,0o600)
    process.env.ORCA_USER_DATA_PATH=root
    const usage=await readOrcaAccountUsage()
    assert.equal(usage.codex.windows[0].percent,25)
    assert.ok(!JSON.stringify(usage).includes(metadata.authToken))
    assert.equal(requests.length,1)
    assert.deepEqual(requests[0],{id:requests[0].id,authToken:metadata.authToken,method:'accounts.list',params:{refreshUsage:false}})
    runtimeId=randomUUID()
    await assert.rejects(readOrcaAccountUsage(),/Orca request failed/)
    assert.equal(requests.length,2)
  } finally {
    if(previous===undefined)delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH=previous
    if(server.listening)await new Promise(resolve=>server.close(resolve))
  }
}))

async function fakeCodex(dir,file=name,mode=0o700) {
  await mkdir(dir,{recursive:true})
  const bin=path.join(dir,file)
  await writeFile(bin,'test fixture',{mode})
  return bin
}

test('Codex discovery ignores private runtime hints and skips all Orca profile entries on PATH',()=>withRoot(async root=>{
  const profile=path.join(root,'Orca data')
  const managed=await fakeCodex(path.join(profile,'bin'))
  const external=await fakeCodex(path.join(root,'users-bin'))
  const env={[pathVar]:[path.dirname(managed),path.dirname(external)].join(path.delimiter),CODEX_VERSION:'0.10.0'}
  const launch=await resolveCodexSpawn({env,profile})
  assert.equal(launch.resolved,external)
  assert.deepEqual(launch.args,[])
  const guard=await readFile(new URL('./guard.mjs',import.meta.url),'utf8')
  assert.doesNotMatch(guard,/agent-runtimes|CODEX_VERSION|install-complete/)
}))

test('Windows Codex discovery accepts an external global npm install without shell wrappers',{skip:!windows},()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const dir=path.join(root,'npm')
  const script=await fakeCodex(path.join(dir,'node_modules','@openai','codex','bin'),'codex.js')
  const env={Path:dir,LOCALAPPDATA:path.join(root,'local'),APPDATA:path.join(root,'roaming')}
  const options={env,profile,includeStandardDirs:false}
  assert.deepEqual(await resolveCodexSpawn(options),{command:process.execPath,args:[script],resolved:script})
}))

test('PATH resolution skips implicit cwd, managed paths, wrappers and directories',()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const managed=await fakeCodex(path.join(profile,'bin'))
  const wrappers=path.join(root,'shim')
  await fakeCodex(wrappers,windows?'codex.cmd':'codex.bat')
  await mkdir(path.join(wrappers,name))
  const valid=await fakeCodex(path.join(root,'orca-other','path with spaces'))
  const env={[pathVar]:['','.','bin',...(windows?['\\drive-relative']:[]),
    path.dirname(managed),wrappers,'"'+path.dirname(valid)+'"'].join(path.delimiter),PATHEXT:'.CMD;.BAT;.EXE'}
  assert.equal(await codexExecutable({env,profile}),await realpath(valid))
  await assert.rejects(codexExecutable({env:{[pathVar]:path.dirname(managed)},profile}),{message:'codexMissing'})
}))

test('resolves PATH entries and ignores legacy manual overrides',()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const pathBin=await fakeCodex(path.join(root,'path'))
  const envBin=await fakeCodex(path.join(root,'env'))
  const env={[pathVar]:path.dirname(pathBin),PROJECT_BUDGET_CODEX_PATH:envBin}
  assert.equal((await resolveCodexSpawn({env,profile,configured:'not-absolute'})).resolved,await realpath(pathBin))
  await assert.rejects(codexExecutable({env:{...env,[pathVar]:'.'},profile}),{message:'codexMissing'})
}))

test('native binary validation follows links but never follows one into the Orca profile',()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const managed=await fakeCodex(path.join(profile,'bin'))
  const external=await fakeCodex(path.join(root,'bin'))
  const alias=path.join(root,'managed alias')
  const safeAlias=path.join(root,'user alias')
  const outward=path.join(profile,'outward alias')
  const linkType=windows?'junction':'dir'
  await symlink(path.dirname(managed),alias,linkType)
  await symlink(path.dirname(external),safeAlias,linkType)
  await symlink(path.dirname(external),outward,linkType)
  await assert.rejects(codexExecutable({env:{[pathVar]:alias},profile}),{message:'codexMissing'})
  await assert.rejects(codexExecutable({env:{[pathVar]:outward},profile}),{message:'codexMissing'})
  const env={[pathVar]:[alias,outward,safeAlias].join(path.delimiter)}
  assert.equal(await codexExecutable({env,profile}),path.join(safeAlias,name))
}))

test('POSIX resolver rejects regular files without execute permission',{skip:windows},()=>withRoot(async root=>{
  const file=await fakeCodex(path.join(root,'bin'),name,0o600)
  const profile=path.join(root,'orca')
  await assert.rejects(codexExecutable({env:{PATH:path.dirname(file)},profile}),{message:'codexMissing'})
}))

test('versioned filenames are not PATH candidate names',()=>withRoot(async root=>{
  const filename=windows?'codex-x86_64-pc-windows-msvc.exe':'codex-aarch64-apple-darwin'
  const binary=await fakeCodex(path.join(root,'dist'),filename)
  const profile=path.join(root,'orca')
  await assert.rejects(codexExecutable({env:{[pathVar]:path.dirname(binary)},profile}),{message:'codexMissing'})
}))

test('POSIX package-manager links keep their stable entry path across target upgrades',{skip:windows},()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const pkg=await fakeCodex(path.join(root,'pkg'),'codex.js')
  const brew=await fakeCodex(path.join(root,'cask'),'codex-darwin')
  const link=path.join(root,'bin','codex')
  await mkdir(path.dirname(link))
  await symlink(pkg,link)
  const env={PATH:path.dirname(link)}
  assert.equal(await codexExecutable({env,profile}),link)
  await rm(link)
  await symlink(brew,link)
  assert.equal(await codexExecutable({env,profile}),link)
}))

test('Windows rejects a native executable link that resolves to a shell wrapper',{skip:!windows},t=>withRoot(async root=>{
  const file=await fakeCodex(path.join(root,'native'),name)
  const wrapper=await fakeCodex(path.join(root,'scripts'),'codex.cmd')
  const profile=path.join(root,'orca')
  const link=path.join(root,'scripts',name)
  try {
    await symlink(wrapper,link,'file')
  } catch(error) {
    if(!['EPERM','EACCES'].includes(error.code)) throw error
    return t.skip('Windows file symlink permission is unavailable')
  }
  await assert.rejects(codexExecutable({env:{Path:path.dirname(wrapper)},profile}),{message:'codexMissing'})
  const env={Path:[path.dirname(wrapper),path.dirname(file)].join(path.delimiter)}
  assert.equal(await codexExecutable({env,profile}),file)
}))

test('usage refuses an inherited or linked managed Codex home before trying to launch',()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const managed=path.join(profile,'codex-accounts','account','home')
  const desired=await fakeCodex(path.join(root,'external'))
  const alias=path.join(root,'home-alias')
  await mkdir(managed,{recursive:true})
  await symlink(managed,alias,windows?'junction':'dir')
  const homePaths=[managed,alias,path.join(alias,'not-yet-created')]
  for(const codexHome of homePaths) {
    await assert.rejects(readWeeklyLimit({env:{CODEX_HOME:codexHome,[pathVar]:path.dirname(desired)},profile}),{message:'orcaManagedHome'})
  }
  await assert.rejects(readWeeklyLimit({env:{CODEX_HOME:managed,[pathVar]:''},profile}),{message:'orcaManagedHome'})
}))
