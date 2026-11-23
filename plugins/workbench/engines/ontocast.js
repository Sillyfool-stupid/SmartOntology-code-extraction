import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CaseError } from '../store.js'

const bridge = fileURLToPath(new URL('./bridge.py', import.meta.url))
const bundledPython = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url))
const python = process.env.SMART_ONTOLOGY_PYTHON ?? (existsSync(bundledPython) ? bundledPython : 'python3')
const maxOutput = 30 * 1024 * 1024

export const ontocast = {
  id: 'ontocast',
  title: 'OntoCast',
  capabilities: ['ontology', 'facts'],
  requiresModel: true,
  ready: () => true,
  run: (request, signal, model) => pythonCommand(request, signal, python, model),
}

export function pythonCommand(request, signal, interpreter = python, model) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    delete env.SMART_ONTOLOGY_MODEL_URL
    delete env.SMART_ONTOLOGY_MODEL_NAME
    delete env.SMART_ONTOLOGY_MODEL_KEY
    if (model) Object.assign(env, { SMART_ONTOLOGY_MODEL_URL: model.url, SMART_ONTOLOGY_MODEL_NAME: model.model,
      SMART_ONTOLOGY_MODEL_KEY: model.key })
    const key = model?.key
    const child = spawn(interpreter, [bridge], { stdio: ['pipe', 'pipe', 'pipe'], env, signal, timeout: 16 * 60_000 })
    const chunks = []
    let size = 0
    let stderr = ''
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > maxOutput) {
        child.kill()
        reject(new CaseError('引擎返回数据超过上限', 502))
      } else chunks.push(chunk)
    })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.once('error', reject)
    child.once('close', () => {
      try {
        const output = Buffer.concat(chunks).toString().trim().split('\n').at(-1)
        const data = JSON.parse(output, (_name, value) => key && typeof value === 'string' ? value.replaceAll(key, '[credential]') : value)
        if (data.error) {
          const error = new CaseError(data.error, 422)
          if (data.diagnostics) error.diagnostics = data.diagnostics
          reject(error)
        }
        else if (!data.result) reject(new CaseError('引擎没有返回结果', 502))
        else resolve(data.result)
      } catch {
        const detail = key ? stderr.replaceAll(key, '[credential]') : stderr
        reject(new CaseError(`引擎进程未返回有效结果${detail ? `：${detail}` : ''}`, 502))
      }
    })
    child.stdin.end(JSON.stringify(request))
  })
}
