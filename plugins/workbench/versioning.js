import { createHash, randomUUID } from 'node:crypto'
import { CaseError, digest, identity } from './store.js'

const time = () => new Date().toISOString()
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const BASE = (process.env.SMART_ONTOLOGY_BASE_IRI ?? 'https://smart-ontology.invalid').replace(/\/+$/, '')

const stable = value => {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  }
  return value
}

const elementMap = elements => new Map((elements ?? []).map(item => [item.id, item]))
const structuralFields = ['kind', 'parent', 'parent_values', 'domain', 'domain_values', 'range', 'range_values',
  'complex_fields', 'field_states', 'required', 'allowed', 'details', 'facet']
const structural = item => stable(Object.fromEntries(structuralFields
  .filter(key => item?.[key] !== undefined).map(key => [key, item[key]])))

export function schemaBaseIri() {
  return BASE
}

export function seriesIri(caseId) {
  return `${BASE}/schema-series/${identity(caseId)}`
}

export function releaseIri(series, version) {
  return `${series}/${version}`
}

export function versionChange(previous, elements) {
  if (!previous) return { level: 'major', reason: 'first-release' }
  const before = elementMap(previous.elements), after = elementMap(elements)
  for (const [id, item] of before) {
    const next = after.get(id)
    if (!next) return { level: 'major', reason: `removed:${id}` }
    if (JSON.stringify(structural(item)) !== JSON.stringify(structural(next))) {
      return { level: 'major', reason: `structure:${id}` }
    }
  }
  for (const [id] of after) if (!before.has(id)) return { level: 'minor', reason: `added:${id}` }
  return { level: 'patch', reason: 'metadata' }
}

export function nextVersion(previous, elements, requested) {
  if (requested !== undefined && requested !== null && requested !== '') {
    if (typeof requested !== 'string' || !SEMVER.test(requested)) throw new CaseError('版本号须使用 X.Y.Z 格式')
    if (previous?.versionInfo && compareVersions(requested, previous.versionInfo) <= 0) {
      throw new CaseError('新版本号须大于上一发布版本')
    }
    return { version: requested, level: previous ? 'manual' : 'major', reason: 'manual' }
  }
  if (!previous) return { version: '1.0.0', level: 'major', reason: 'first-release' }
  const current = SEMVER.exec(previous.versionInfo)
  if (!current) throw new CaseError('上一发布版本号无效')
  const change = versionChange(previous, elements)
  const [major, minor, patch] = current.slice(1).map(Number)
  const version = change.level === 'major' ? `${major + 1}.0.0`
    : change.level === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
  return { ...change, version }
}

export function compareVersions(left, right) {
  const a = SEMVER.exec(left), b = SEMVER.exec(right)
  if (!a || !b) return 0
  for (let index = 1; index <= 3; index++) {
    const delta = Number(a[index]) - Number(b[index])
    if (delta) return delta
  }
  return 0
}

export function schemaHash(ttl) {
  return createHash('sha256').update(String(ttl)).digest('hex')
}

export class SchemaVersioning {
  constructor(store) {
    this.store = store
  }

  latest(caseId) {
    const row = this.store.db.prepare(`
      SELECT * FROM schema_releases WHERE case_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(identity(caseId))
    return row ? this.decode(row) : null
  }

  history(caseId) {
    return this.store.db.prepare(`SELECT * FROM schema_releases WHERE case_id = ? ORDER BY created_at, rowid`)
      .all(identity(caseId)).map(row => this.decode(row))
  }

  has(caseId, schemaId) {
    return Boolean(this.store.db.prepare('SELECT 1 FROM schema_releases WHERE case_id = ? AND schema_id = ?')
      .get(identity(caseId), identity(schemaId)))
  }

  decode(row) {
    const metadata = row.metadata ? JSON.parse(row.metadata) : {}
    return {
      id: row.id, caseId: row.case_id, schemaId: row.schema_id, seriesIri: row.series_iri,
      versionIri: row.version_iri, versionInfo: row.version_info, parentId: row.parent_id,
      compatibility: row.compatibility, status: row.status, schemaHash: row.schema_hash,
      createdAt: row.created_at, publishedAt: row.published_at, ...metadata,
    }
  }

  prepare(caseId, value, requested) {
    const previous = this.latest(caseId)
    const series = previous?.seriesIri ?? seriesIri(caseId)
    const previousSchema = previous && value.schemas.find(item => item.id === previous.schemaId)
    const plan = nextVersion(previous ? { ...previous, elements: previousSchema?.elements ?? [] } : null,
      value.schemaDraft.elements, requested)
    const versionIri = releaseIri(series, plan.version)
    const origin = value.runs.find(run => run.id === value.schemaDraft.runId && run.mode === 'ontology')
    return {
      id: randomUUID(),
      caseId,
      schemaId: randomUUID(),
      seriesIri: series,
      versionIri,
      versionInfo: plan.version,
      parentId: previous?.id ?? null,
      parentVersionIri: previous?.versionIri ?? null,
      compatibility: !previous ? 'initial' : plan.level === 'major' ? 'incompatible' : 'backwardCompatible',
      change: { level: plan.level, reason: plan.reason },
      schemaHash: schemaHash(value.schemaDraft.ttl),
      createdAt: time(),
      sourceSnapshot: {
        inputId: value.input?.id ?? null,
        questionId: value.input?.question ?? null,
        materials: value.input?.materials ?? [],
        runId: value.schemaDraft.runId ?? null,
        snapshot: origin?.snapshot ?? value.input ?? null,
        ...(value.codeSnapshot && { code: value.codeSnapshot }),
      },
      revision: value.schemaDraft.revision,
      runId: value.schemaDraft.runId,
      derivedFrom: value.schemaDraft.derivedFrom,
      fusionSources: value.schemaDraft.fusionSources ?? [],
    }
  }

  plan(caseId, value, requested) {
    return this.prepare(caseId, value, requested)
  }

  record(release) {
    const { id, caseId, schemaId, seriesIri: series, versionIri: iri, versionInfo, parentId, compatibility,
      status = 'approved', schemaHash: hash, createdAt, publishedAt = null, ...metadata } = release
    this.store.db.prepare(`
      INSERT INTO schema_releases
        (id, case_id, schema_id, series_iri, version_iri, version_info, parent_id, compatibility,
         status, schema_hash, created_at, published_at, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, caseId, schemaId, series, iri, versionInfo, parentId, compatibility, status, hash,
      createdAt, publishedAt, JSON.stringify(metadata))
    if (parentId) {
      this.store.db.prepare(`
        INSERT OR IGNORE INTO schema_release_edges (case_id, from_id, to_id, kind)
        VALUES (?, ?, ?, 'priorVersion')
      `).run(caseId, parentId, id)
    }
    return this.byId(caseId, id)
  }

  byId(caseId, id) {
    const row = this.store.db.prepare('SELECT * FROM schema_releases WHERE case_id = ? AND id = ?')
      .get(identity(caseId), identity(id))
    return row ? this.decode(row) : null
  }

  publish(caseId, schemaId) {
    const row = this.store.db.prepare('SELECT * FROM schema_releases WHERE case_id = ? AND schema_id = ?')
      .get(identity(caseId), identity(schemaId))
    if (!row) return null
    const stamp = time()
    this.store.db.prepare(`UPDATE schema_releases SET status = 'published', published_at = COALESCE(published_at, ?)
      WHERE case_id = ? AND id = ?`).run(stamp, caseId, row.id)
    this.store.db.prepare(`
      INSERT INTO schema_channels (case_id, name, release_id, updated_at) VALUES (?, 'main', ?, ?)
      ON CONFLICT(case_id, name) DO UPDATE SET release_id = excluded.release_id, updated_at = excluded.updated_at
    `).run(caseId, row.id, stamp)
    return this.byId(caseId, row.id)
  }

  channel(caseId, name = 'main') {
    const row = this.store.db.prepare(`
      SELECT r.* FROM schema_channels c JOIN schema_releases r ON r.id = c.release_id
      WHERE c.case_id = ? AND c.name = ?
    `).get(identity(caseId), identity(name))
    return row ? this.decode(row) : null
  }

  artifact(caseId, schemaId, format, bytes, mediaType) {
    const release = this.store.db.prepare('SELECT id FROM schema_releases WHERE case_id = ? AND schema_id = ?')
      .get(identity(caseId), identity(schemaId))
    if (!release) throw new CaseError('找不到该 Schema 的版本记录', 404)
    const content = Buffer.from(bytes)
    const sha256 = digest(content)
    this.store.writeArtifact(sha256, content)
    this.store.db.prepare(`
      INSERT INTO schema_artifacts (id, release_id, format, media_type, sha256, size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(release_id, format) DO UPDATE SET media_type = excluded.media_type,
        sha256 = excluded.sha256, size = excluded.size, created_at = excluded.created_at
    `).run(randomUUID(), release.id, format, mediaType, sha256, content.length, time())
    return { format, mediaType, sha256, size: content.length }
  }

  artifacts(caseId, schemaId) {
    const release = this.store.db.prepare('SELECT id FROM schema_releases WHERE case_id = ? AND schema_id = ?')
      .get(identity(caseId), identity(schemaId))
    if (!release) return []
    return this.store.db.prepare(`SELECT format, media_type, sha256, size FROM schema_artifacts
      WHERE release_id = ? ORDER BY format`).all(release.id).map(row => ({
      format: row.format, mediaType: row.media_type, sha256: row.sha256, size: row.size,
    }))
  }

  manifest(caseId, schemaId, publication = null) {
    const release = this.store.db.prepare('SELECT * FROM schema_releases WHERE case_id = ? AND schema_id = ?')
      .get(identity(caseId), identity(schemaId))
    if (!release) throw new CaseError('找不到该 Schema 的版本记录', 404)
    const value = this.decode(release)
    const artifacts = this.artifacts(caseId, schemaId)
    return {
      '@context': {
        dcat: 'http://www.w3.org/ns/dcat#',
        dct: 'http://purl.org/dc/terms/',
        owl: 'http://www.w3.org/2002/07/owl#',
        prov: 'http://www.w3.org/ns/prov#',
        spdx: 'http://spdx.org/rdf/terms#',
        so: 'https://smart-ontology.invalid/vocab/',
        xsd: 'http://www.w3.org/2001/XMLSchema#',
      },
      '@id': `${value.versionIri}/manifest`,
      '@type': ['dcat:Dataset', 'prov:Entity'],
      'dct:identifier': value.id,
      'dct:isVersionOf': { '@id': value.seriesIri },
      'dct:created': { '@value': value.createdAt, '@type': 'xsd:dateTime' },
      ...(value.publishedAt && { 'dct:modified': { '@value': value.publishedAt, '@type': 'xsd:dateTime' } }),
      'owl:versionInfo': value.versionInfo,
      'owl:versionIRI': { '@id': value.versionIri },
      'so:schemaHash': value.schemaHash,
      ...(value.parentVersionIri && { 'owl:priorVersion': { '@id': value.parentVersionIri } }),
      'prov:wasDerivedFrom': [{ '@id': `urn:smart-ontology:source:${value.sourceSnapshot?.snapshot?.id ?? value.sourceSnapshot?.inputId ?? value.id}` }],
      'dcat:distribution': artifacts.map(item => ({
        '@type': 'dcat:Distribution',
        'dct:format': item.mediaType,
        'dcat:downloadURL': { '@id': `${value.versionIri}/artifact/${item.format}` },
        'spdx:checksum': {
          '@type': 'spdx:Checksum',
          'spdx:algorithm': { '@id': 'spdx:SHA256' },
          'spdx:checksumValue': item.sha256,
        },
      })),
      ...(publication && { 'so:publication': { '@id': publication } }),
    }
  }
}
