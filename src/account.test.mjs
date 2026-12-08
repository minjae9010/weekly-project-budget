import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {codexExecutable,readWeeklyLimit,resolveCodexSpawn} from './account.mjs'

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

async function fakeCodex(dir,file=name,mode=0o700) {
  await mkdir(dir,{recursive:true})
  const bin=path.join(dir,file)
  await writeFile(bin,'test fixture',{mode})
  return bin
}

async function fakeOrcaCodex(profile,version,{complete=true}={}) {
  const install=path.join(profile,'agent-runtimes','codex',version)
  const bin=await fakeCodex(path.join(install,'bin'))
  if(complete) await writeFile(path.join(install,'.install-complete.json'),'{}')
  return bin
}

test('automatically prefers the active Orca Codex over newer cached versions and external installs',()=>withRoot(async root=>{
  const profile=path.join(root,'Orca data')
  const active=await fakeOrcaCodex(profile,'0.9.0')
  const latest=await fakeOrcaCodex(profile,'0.10.0')
  await fakeOrcaCodex(profile,'0.11.0',{complete:false})
  const newer=path.join(profile,'agent-runtimes','codex','0.12.0')
  await mkdir(newer)
  await writeFile(path.join(newer,'.install-complete.json'),'{}')
  const helpers=path.join(path.dirname(path.dirname(active)),'codex-path')
  await fakeCodex(helpers,windows?'rg.exe':'rg')
  const external=await fakeCodex(path.join(root,'users-bin'))
  const externalDir=path.dirname(external)
  const env={[pathVar]:[externalDir,helpers].join(path.delimiter),LOCALAPPDATA:path.join(root,'local'),APPDATA:path.join(root,'roaming')}
  assert.equal((await resolveCodexSpawn({env:{...env,CODEX_VERSION:'0.10.0'},profile})).resolved,active)
  assert.equal((await resolveCodexSpawn({env:{...env,[pathVar]:externalDir,CODEX_VERSION:'0.9.0'},profile})).resolved,active)
  assert.equal((await resolveCodexSpawn({env:{...env,[pathVar]:externalDir,CODEX_VERSION:'0.11.0'},profile})).resolved,latest)
  assert.equal((await resolveCodexSpawn({env:{...env,[pathVar]:''},profile})).resolved,latest)
}))

test('Windows auto-detection skips redirected Orca runtimes and account binaries',{skip:!windows},()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const managed=await fakeCodex(path.join(profile,'codex-accounts','account','home','bin'))
  const install=path.join(profile,'agent-runtimes','codex','0.10.0')
  await mkdir(install,{recursive:true})
  await writeFile(path.join(install,'.install-complete.json'),'{}')
  await symlink(path.dirname(managed),path.join(install,'bin'),'junction')
  const env={Path:path.dirname(managed),LOCALAPPDATA:path.join(root,'local'),APPDATA:path.join(root,'roaming')}
  await assert.rejects(resolveCodexSpawn({env,profile}),{message:'codexMissing'})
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

test('falls back to PATH when Orca has no runtime and ignores legacy manual overrides',()=>withRoot(async root=>{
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

test('versioned filenames outside Orca runtime layout are not PATH candidate names',()=>withRoot(async root=>{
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
