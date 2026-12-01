import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CaseError } from '../workbench/store.js'

const roles = ['document', 'ontology']
const empty = () => ({ version: 1, document: null, ontology: null })

function selection(value, label) {
  if (value == null) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw new CaseError(`${label}模型配置格式错误`)
  if (value.source === 'environment') {
    if (typeof value.model !== 'string' || !value.model.trim()) throw new CaseError(`${label}环境变量模型 ID 无效`)
    return { source: 'environment', model: value.model.trim() }
  }
  if (value.source != null && value.source !== 'dsh') throw new CaseError(`${label}模型来源无效`)
  if (typeof value.provider !== 'string' || !value.provider.trim()) throw new CaseError(`${label}模型供应商无效`)
  if (typeof value.model !== 'string' || !value.model.trim()) throw new CaseError(`${label}模型 ID 无效`)
  return { source: 'dsh', provider: value.provider.trim(), model: value.model.trim() }
}

function normalize(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return empty()
  return {
    version: 1,
    document: selection(value.document, '文档事实'),
    ontology: selection(value.ontology, '本体抽取'),
  }
}

export class ModelRoutingStore {
  constructor(directory) {
    this.directory = directory
    this.path = join(directory, 'model-routing.json')
  }

  read() {
    if (!existsSync(this.path)) return empty()
    try { return normalize(JSON.parse(readFileSync(this.path, 'utf8'))) }
    catch { return empty() }
  }

  save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CaseError('模型配置格式错误')
    const current = this.read()
    const next = { version: 1, document: current.document, ontology: current.ontology }
    for (const role of roles) {
      if (Object.hasOwn(input, role)) next[role] = selection(input[role], role === 'document' ? '文档事实' : '本体抽取')
    }
    mkdirSync(this.directory, { recursive: true })
    const pending = `${this.path}.pending`
    writeFileSync(pending, JSON.stringify(next, null, 2))
    renameSync(pending, this.path)
    return next
  }
}
