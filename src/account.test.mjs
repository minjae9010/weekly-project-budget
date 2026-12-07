import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {codexExecutable,readWeeklyLimit,validateCodexPath} from './account.mjs'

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
  await assert.rejects(validateCodexPath(managed,{profile}),{message:'codexPathInvalid'})
  await assert.rejects(codexExecutable({env:{[pathVar]:path.dirname(managed)},profile}),{message:'codexMissing'})
}))

test('configured path overrides env, env overrides PATH, and a bad override never falls back',()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const pathBin=await fakeCodex(path.join(root,'path'))
  const envBin=await fakeCodex(path.join(root,'env'))
  const configured=await fakeCodex(path.join(root,'configured'))
  const env={[pathVar]:path.dirname(pathBin),PROJECT_BUDGET_CODEX_PATH:envBin}
  assert.equal(await codexExecutable({env,profile,configured:' '+configured+' '}),await realpath(configured))
  assert.equal(await codexExecutable({env,profile,configured:' '}),await realpath(envBin))
  assert.equal(await codexExecutable({env:{...env,PROJECT_BUDGET_CODEX_PATH:' '},profile}),await realpath(pathBin))
  await assert.rejects(codexExecutable({env,profile,configured:'relative'}),{message:'codexPathInvalid'})
  await assert.rejects(codexExecutable({env:{...env,PROJECT_BUDGET_CODEX_PATH:path.join(root,'gone',name)},profile}),{message:'codexPathInvalid'})
  await assert.rejects(readWeeklyLimit({configured:path.join(root,'gone',name),env:{CODEX_HOME:root},profile}),{message:'codexPathInvalid'})
  await assert.rejects(readWeeklyLimit({env:{[pathVar]:'.'},profile}),{message:'codexMissing'})
}))

test('native binary validation follows links but never follows one into the Orca profile',()=>withRoot(async root=>{
  const profile=path.join(root,'orca')
  const managed=await fakeCodex(path.join(profile,'bin'))
  const external=await fakeCodex(path.join(root,'bin'))
  const other=await fakeCodex(path.join(root,'other'),'other')
  await assert.rejects(validateCodexPath(other,{profile}),{message:'codexPathInvalid'})
  const alias=path.join(root,'managed alias')
  const safeAlias=path.join(root,'user alias')
  const outward=path.join(profile,'outward alias')
  const linkType=windows?'junction':'dir'
  await symlink(path.dirname(managed),alias,linkType)
  await symlink(path.dirname(external),safeAlias,linkType)
  await symlink(path.dirname(external),outward,linkType)
  await assert.rejects(validateCodexPath(path.join(alias,name),{profile}),{message:'codexPathInvalid'})
  await assert.rejects(validateCodexPath(path.join(outward,name),{profile}),{message:'codexPathInvalid'})
  assert.equal(await validateCodexPath(path.join(safeAlias,name),{profile}),path.join(safeAlias,name))
  const env={[pathVar]:[alias,outward,safeAlias].join(path.delimiter)}
  assert.equal(await codexExecutable({env,profile}),path.join(safeAlias,name))
}))

test('POSIX resolver rejects regular files without execute permission',{skip:windows},()=>withRoot(async root=>{
  const file=await fakeCodex(path.join(root,'bin'),name,0o600)
  const profile=path.join(root,'orca')
  await assert.rejects(validateCodexPath(file,{profile}),{message:'codexPathInvalid'})
  await assert.rejects(codexExecutable({env:{PATH:path.dirname(file)},profile}),{message:'codexMissing'})
}))

test('explicit versioned binary names validate without becoming PATH candidate names',()=>withRoot(async root=>{
  const filename=windows?'codex-x86_64-pc-windows-msvc.exe':'codex-aarch64-apple-darwin'
  const binary=await fakeCodex(path.join(root,'dist'),filename)
  const profile=path.join(root,'orca')
  assert.equal(await validateCodexPath(binary,{profile}),binary)
  await assert.rejects(validateCodexPath(binary,{profile,fromPath:true}),{message:'codexPathInvalid'})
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
  assert.equal(await validateCodexPath(link,{profile}),link)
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
  await assert.rejects(validateCodexPath(link,{profile}),{message:'codexPathInvalid'})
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
    await assert.rejects(readWeeklyLimit({configured:desired,env:{CODEX_HOME:codexHome},profile}),{message:'orcaManagedHome'})
  }
  await assert.rejects(readWeeklyLimit({env:{CODEX_HOME:managed,[pathVar]:''},profile}),{message:'orcaManagedHome'})
}))
