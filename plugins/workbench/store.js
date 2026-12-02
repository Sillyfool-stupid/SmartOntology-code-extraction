import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class CaseError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const parse = row => row && JSON.parse(row.data)
const now = () => new Date().toISOString()
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const archivedMaterial = material => material.fixture === 'wafer-probing-2024'
export function usesArchivedMaterials(value, ids) {
  return value.materials.some(material => archivedMaterial(material) && ids?.includes(material.id))
}

export function text(value, name, limit, required = true) {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > limit) {
    throw new CaseError(`${name}须${required ? '填写，且' : ''}不超过 ${limit} 字`)
  }
  return value.trim()
}

export function identity(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(value)) {
    throw new CaseError('无效的标识')
  }
  return value
}

export class CaseStore {
  constructor(directory) {
    this.blobs = join(directory, 'materials')
    this.artifacts = join(directory, 'artifacts')
    mkdirSync(this.blobs, { recursive: true, mode: 0o700 })
    mkdirSync(this.artifacts, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(directory, 'cases.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS cases (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS links (
        session TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES cases(id)
      );
      CREATE TABLE IF NOT EXISTS drafts (session TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schema_releases (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        schema_id TEXT NOT NULL UNIQUE,
        series_iri TEXT NOT NULL,
        version_iri TEXT NOT NULL UNIQUE,
        version_info TEXT NOT NULL,
        parent_id TEXT,
        compatibility TEXT NOT NULL,
        status TEXT NOT NULL,
        schema_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        published_at TEXT,
        metadata TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS schema_releases_case ON schema_releases(case_id, created_at);
      CREATE TABLE IF NOT EXISTS schema_release_edges (
        case_id TEXT NOT NULL,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY (case_id, from_id, to_id, kind)
      );
      CREATE TABLE IF NOT EXISTS schema_artifacts (
        id TEXT PRIMARY KEY,
        release_id TEXT NOT NULL,
        format TEXT NOT NULL,
        media_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (release_id, format)
      );
      CREATE TABLE IF NOT EXISTS schema_channels (
        case_id TEXT NOT NULL,
        name TEXT NOT NULL,
        release_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (case_id, name)
      );
    `)
  }

  close() { this.db.close() }

  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  find(id) {
    return parse(this.db.prepare('SELECT data FROM cases WHERE id = ?').get(identity(id)))
  }

  require(id) {
    const value = this.find(id)
    if (!value) throw new CaseError('找不到案例', 404)
    return value
  }

  fromSession(session) {
    const link = this.db.prepare('SELECT case_id FROM links WHERE session = ?').get(identity(session))
    return link ? this.require(link.case_id) : null
  }

  list() {
    return this.db.prepare('SELECT data FROM cases').all().map(parse)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(({ id, title, sessions, lastSession, updatedAt }) => ({ id, title, sessions, lastSession, updatedAt }))
  }

  draft(session) {
    return parse(this.db.prepare('SELECT data FROM drafts WHERE session = ?').get(identity(session))) ?? null
  }

  propose(session, input) {
    identity(session)
    const title = text(input.title, '案例名称', 140)
    const questions = text(input.questions, '业务问题', 40000, false)
    return this.transaction(() => {
      const current = this.fromSession(session)
      const proposal = { title, questions, updatedAt: now() }
      if (current) {
        current.questionProposal = { text: questions, updatedAt: now(), author: 'AI' }
        this.save(current)
      } else {
        this.db.prepare(`INSERT INTO drafts VALUES (?, ?) ON CONFLICT(session) DO UPDATE SET data = excluded.data`)
          .run(session, JSON.stringify(proposal))
      }
      return proposal
    })
  }

  save(value) {
    value.updatedAt = now()
    this.db.prepare('UPDATE cases SET data = ? WHERE id = ?').run(JSON.stringify(value), value.id)
    return value
  }

  create(session, input) {
    identity(session)
    const title = text(input.title, '案例名称', 140)
    const questions = text(input.questions, '业务问题', 40000, false)
    return this.transaction(() => {
      const current = this.fromSession(session)
      if (current) return current
      const stamp = now()
      const value = {
        id: randomUUID(), title, createdAt: stamp, updatedAt: stamp,
        sessions: [session], lastSession: session, materials: [],
        questionDraft: { text: questions, updatedAt: stamp, author: '用户' },
        questionVersions: [], input: null, runs: [], schemas: [],
      }
      this.db.prepare('INSERT INTO cases VALUES (?, ?)').run(value.id, JSON.stringify(value))
      this.db.prepare('INSERT INTO links VALUES (?, ?)').run(session, value.id)
      this.db.prepare('DELETE FROM drafts WHERE session = ?').run(session)
      return value
    })
  }

  link(id, session) {
    identity(session)
    return this.transaction(() => {
      const current = this.fromSession(session)
      const value = current ?? this.require(id)
      if (value.id !== id) throw new CaseError('这条对话已关联其他案例', 409)
      if (!current) {
        this.db.prepare('INSERT INTO links VALUES (?, ?)').run(session, id)
        value.sessions.push(session)
      }
      if (!current || value.lastSession !== session) {
        value.lastSession = session
        this.save(value)
      }
      return value
    })
  }

  update(id, operation) {
    return this.transaction(() => {
      const value = this.require(id)
      operation(value)
      return this.save(value)
    })
  }

  questions(id, input, confirm) {
    const proposed = text(input.questions, '业务问题', 40000, confirm)
    return this.update(id, value => {
      const stamp = now()
      value.questionDraft = { text: proposed, author: '用户', updatedAt: stamp }
      if (confirm && value.questionVersions.at(-1)?.text !== proposed) {
        value.questionVersions.push({ id: randomUUID(), text: proposed, confirmedAt: stamp, author: '本机所有者' })
        value.input = null
      }
    })
  }

  include(id, bytes, name, options = {}) {
    return this.includeBatch(id, [{ ...options, bytes, name }]).case
  }

  includeBatch(id, files) {
    this.require(id)
    const prepared = files.map(file => ({ ...file, name: text(file.name, '材料名称', 240), sha256: digest(file.bytes) }))
    for (const { bytes, sha256 } of new Map(prepared.map(file => [file.sha256, file])).values()) {
      const path = join(this.blobs, sha256)
      const staging = join(this.blobs, `.${randomUUID()}`)
      writeFileSync(staging, bytes, { flag: 'wx', mode: 0o600 })
      try { linkSync(staging, path) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
      finally { unlinkSync(staging) }
    }
    const receipts = []
    const current = this.update(id, value => {
      for (const file of prepared) {
        let material = value.materials.find(item => !archivedMaterial(item) && item.sha256 === file.sha256)
        const added = !material
        if (added) {
          const prior = value.materials.findLast(item => item.name === file.name)
          material = {
            id: randomUUID(), sha256: file.sha256, name: file.name, size: file.bytes.length, type: file.type ?? 'application/octet-stream',
            session: file.session ?? null,
            ...(file.attachmentId && { attachmentId: file.attachmentId }),
            revision: (prior?.revision ?? 0) + 1, replaces: prior?.id ?? null,
            includedAt: now(), includedBy: '本机所有者',
          }
          value.materials.push(material)
        }
        receipts.push({ name: file.name, materialId: material.id, status: added ? 'added' : 'already_included' })
      }
    })
    return { case: current, files: receipts }
  }

  writeArtifact(sha256, bytes) {
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new CaseError('无效的产物哈希')
    if (digest(bytes) !== sha256) throw new CaseError('产物哈希不匹配')
    const path = join(this.artifacts, sha256)
    const staging = join(this.artifacts, `.${randomUUID()}`)
    writeFileSync(staging, bytes, { flag: 'wx', mode: 0o600 })
    try { linkSync(staging, path) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    finally { unlinkSync(staging) }
    return path
  }

  artifact(sha256) {
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new CaseError('无效的产物哈希')
    const bytes = readFileSync(join(this.artifacts, sha256))
    if (digest(bytes) !== sha256) throw new Error('Artifact integrity check failed')
    return bytes
  }

  material(id, materialId) {
    const record = this.require(id).materials.find(item => item.id === materialId)
    if (!record) throw new CaseError('找不到已纳入的材料', 404)
    const bytes = readFileSync(join(this.blobs, record.sha256))
    if (digest(bytes) !== record.sha256) throw new Error('Material integrity check failed')
    return { ...record, bytes }
  }

  confirmInput(id, materials) {
    if (!Array.isArray(materials) || materials.length === 0) throw new CaseError('至少选择一份材料')
    return this.update(id, value => {
      const question = value.questionVersions.at(-1)
      if (!question) throw new CaseError('先确认业务问题', 409)
      const selected = [...new Set(materials.map(identity))].sort()
      if (selected.some(item => !value.materials.some(material => material.id === item))) {
        throw new CaseError('材料不属于当前案例')
      }
      if (usesArchivedMaterials(value, selected)) throw new CaseError('旧样例已归档，请选择本轮上传的材料', 409)
      if (value.input?.question === question.id && JSON.stringify(value.input.materials) === JSON.stringify(selected)) return
      value.input = { id: randomUUID(), question: question.id, materials: selected, confirmedAt: now() }
    })
  }
}
