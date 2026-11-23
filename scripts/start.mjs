import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const launcher = fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url))
const patch = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
const dshHome = process.env.DSH_HOME ?? fileURLToPath(new URL('../.dsh/', import.meta.url))
const enginePython = join(dshHome, 'smart-ontology/engine-venv/bin/python')
const env = { ...process.env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' }
if (existsSync(enginePython)) {
  env.SMART_ONTOLOGY_ONTOGPT_PYTHON ??= enginePython
  env.SMART_ONTOLOGY_SEMANTICA_PYTHON ??= enginePython
}
const args = process.argv.slice(2)
const overlays = ['--patch', patch]
if (env.SMART_ONTOLOGY_DEPLOYMENT_PATCH) overlays.push('--patch', env.SMART_ONTOLOGY_DEPLOYMENT_PATCH)
const appArgs = args.includes('--dump-config')
  ? args
  : ['--host', '127.0.0.1', '--port', '3081', '--no-open', ...args]

const child = spawn(process.execPath, [launcher, 'web', ...overlays, ...appArgs], {
  cwd: projectRoot,
  env,
  stdio: 'inherit',
})

child.on('error', error => {
  console.error(error.message)
  process.exitCode = 1
})
child.on('exit', (code, signal) => {
  if (signal === null) process.exitCode = code ?? 1
  else if (signal === 'SIGINT') process.exitCode = 130
  else process.exitCode = 1
})

process.on('SIGINT', () => child.kill('SIGINT'))
process.on('SIGTERM', () => child.kill('SIGTERM'))
