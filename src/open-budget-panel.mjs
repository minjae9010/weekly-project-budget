import {execFile} from 'node:child_process'
import path from 'node:path'
import {promisify} from 'node:util'

const panelId = 'weekly-project-budget'
const exec = promisify(execFile)

// Orca's worker API can't open a sidebar panel. Use the CLI bundled with the same
// app instead of searching PATH, which can resolve to an unrelated executable.
function bundledCli() {
  const exeDir = path.dirname(process.execPath)
  const resources = process.resourcesPath || (process.platform === 'darwin'
    ? path.resolve(exeDir, '..', 'Resources')
    : path.join(exeDir, 'resources'))
  return path.join(resources, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca')
}

export async function openBudgetPanel({signal, cli = bundledCli(), run = exec} = {}) {
  // Folder installs use the local publisher. Git and catalog installs use the repository owner.
  const keys = [`local.${panelId}`, `minjae9010.${panelId}`]
  for (const key of keys) {
    signal?.throwIfAborted()
    const args = ['plugin', 'open', key, '--panel', panelId, '--environment', 'local', '--json']
    try {
      await run(cli, args, {signal, timeout:4000, windowsHide:true, maxBuffer:65536})
      return
    } catch (error) {
      signal?.throwIfAborted()
      let code
      try { code = JSON.parse(error.stdout).error?.code } catch {}
      if (code !== 'plugin_not_found') throw Error(code || 'orca_cli_failed', {cause:error})
    }
  }
  throw Error('plugin_not_found')
}
