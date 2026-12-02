import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { archivedMaterial, CaseError, digest, identity, text, usesArchivedMaterials } from './store.js'
import { elementSignature, elementsById, qualityChanges, reviewable, suggestQualityRevision } from './quality_revisions.js'
import { ontocast, pythonCommand } from './engines/ontocast.js'
import { ontogpt } from './engines/ontogpt.js'
import { semantica } from './engines/semantica.js'
import { createModelService, modelIdentity } from './models.js'
import { flowMaterials } from './diagnosis.js'
import { SchemaVersioning, schemaHash } from './versioning.js'
import { inspectSchemaReview } from './schema_review.js'

const time = () => new Date().toISOString()

function liveWorker(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === 'EPERM' }
}

export function summarize(value) {
  if (!value) return value
  const { runs, schemas, schemaDraft, schemaQuality: _quality, qualityNotes: _notes, qualityProposals: _proposals,
    semanticAssets: _assets, flowDrafts: _flows, ...summary } = value
  return {
    ...summary,
    input: usesArchivedMaterials(value, value.input?.materials) ? null : value.input,
    materials: value.materials.map(material => archivedMaterial(material) ? { ...material, archived: true } : material),
    runs: runs.map(({ snapshot, factReviews, result: _result, diagnostics, intermediates, ...run }) => ({ ...run, snapshot,
      intermediateCount: intermediates?.length ?? 0,
      hasDiagnostics: Boolean(diagnostics),
      factsReviewed: factReviews ? Object.keys(factReviews).length : 0,
      factsAccepted: factReviews ? Object.values(factReviews).filter(review => review.kind !== 'rejected').length : 0 })),
    schemas: schemas.map(({ ttl, elements, ...schema }) => schema),
    schemaDraft: schemaDraft && { revision: schemaDraft.revision, runId: schemaDraft.runId },
    qualitySummary: schemaDraft && _quality?.revision === schemaDraft.revision ? _quality.summary : null,
  }
}

function qualityInput(value) {
  const draft = value.schemaDraft
  if (!draft) return null
  const origin = value.runs.find(run => run.id === draft.runId && run.mode === 'ontology')
  const snapshot = origin?.snapshot ?? value.input
  const scope = digest(JSON.stringify([draft.qualityScope ?? draft.runId ?? draft.revision, snapshot?.id]))
  const supplements = Object.fromEntries((value.qualityNotes ?? []).filter(note => note.scope === scope).map(note => [note.item, note]))
  const elements = elementsById(draft.elements)
  const refinements = Object.fromEntries((draft.qualityEdits ?? []).filter(edit => supplements[edit.item]?.id === edit.noteId)
    .map(edit => [edit.item, { remaining: edit.remaining, witnesses: edit.witnesses.every(({ id, signature }) =>
      elementSignature(elements.get(id)) === signature) ? edit.witnesses.map(witness => witness.id) : [] }]))
  const questions = value.questionVersions.find(item => item.id === snapshot?.question)?.text ?? ''
  const schema = value.schemas.find(item => item.revision === draft.revision)
  const matching = run => schema && run.schemaId === schema.id && run.snapshot?.id === snapshot?.id
  const facts = value.runs.findLast(run => run.mode === 'facts' && run.status === 'succeeded' && matching(run))
  const flow = value.flows?.findLast(item => snapshot && flowMaterials(item).every(id => snapshot.materials.includes(id)))
  const card = value.cards?.at(-1)
  const replays = (value.diagnoses ?? []).filter(item => matching(item) && item.flowId === flow?.id && item.cardId === card?.id)
    .map(item => ({ id: item.id, verdict: item.decision?.verdict ?? null }))
  const factRows = Object.entries(facts?.factReviews ?? {}).filter(([, item]) => item.kind !== 'rejected')
    .map(([index, item]) => item.row ?? facts.result.facts[index]?.row).filter(Boolean)
  const edited = Boolean(origin && draft.ttl !== origin.result?.ttl)
  const retained = edited ? (origin.result?.elements ?? []).filter(item =>
    elementSignature(elements.get(item.id)) === elementSignature(item)).map(item => item.id) : []
  const context = { questions, card: card && { id: card.id, question: card.question, criteria: card.criteria },
    flow: flow && { id: flow.id, page: flow.page }, factRows, replays, edited, retained, supplements, refinements }
  return { draft, origin, snapshot, scope, elements, supplements, context,
    basis: digest(JSON.stringify({ revision: draft.revision, snapshot, context })) }
}

function reportItem(report, item) {
  if (item === 'GOAL') return { id: item, label: '目标与评估', ...report.goal }
  const template = report.templates.find(template => template.id === item)
  if (!template) throw new CaseError('找不到该质量评估条目', 404)
  return template
}

function compareQuality(previous, current) {
  return current.templates.flatMap((item, index) => {
    const before = previous.templates[index]
    return before.status !== item.status || before.refined !== item.refined || before.gap !== item.gap
      ? [{ id: item.id, label: item.label, before: before.status, after: item.status }] : []
  })
}

export class Runs {
  constructor(store, models = createModelService()) {
    this.store = store
    this.models = models
    this.versions = new SchemaVersioning(store)
    const enabled = [ontocast, ...(process.env.SMART_ONTOLOGY_ONTOGPT_PYTHON ? [ontogpt] : []),
      ...(process.env.SMART_ONTOLOGY_SEMANTICA_PYTHON ? [semantica] : [])]
    this.engines = new Map(enabled.map(adapter => [adapter.id, adapter]))
    this.lifetime = new AbortController()
    this.queue = new Set()
    this.active = null
    for (const { id } of store.list()) {
      const recover = run => run.status === 'queued' || run.status === 'running' && !liveWorker(run.workerPid)
      const waiting = store.require(id).runs.some(recover)
      if (!waiting) continue
      store.update(id, value => {
        for (const run of value.runs) {
          if (recover(run)) run.status = 'queued'
        }
      })
      this.queue.add(id)
    }
    this.drain()
  }

  register(adapter) {
    const id = identity(adapter?.id)
    if (this.engines.has(id) || typeof adapter.title !== 'string' || typeof adapter.run !== 'function' ||
        typeof adapter.ready !== 'function' || !Array.isArray(adapter.capabilities) || !adapter.capabilities.length ||
        !adapter.capabilities.every(mode => ['ontology', 'facts'].includes(mode))) {
      throw new Error(`Invalid or duplicate Smart-Ontology adapter: ${id}`)
    }
    const registration = { ...adapter, capabilities: [...new Set(adapter.capabilities)] }
    this.engines.set(id, registration)
    for (const { id: caseId } of this.store.list()) {
      if (this.store.require(caseId).runs.some(run => run.engine === id && run.status === 'queued')) this.queue.add(caseId)
    }
    this.drain()
    return () => { if (this.engines.get(id) === registration) this.engines.delete(id) }
  }

  materialInputs(value, snapshot) {
    if (usesArchivedMaterials(value, snapshot?.materials)) throw new CaseError('旧样例已归档，请使用本轮上传的材料', 409)
    return (snapshot?.materials ?? []).map(id => {
      const { bytes: _bytes, ...material } = this.store.material(value.id, id)
      return { ...material, path: join(this.store.blobs, material.sha256), parseCache: join(this.store.blobs, '..', 'material-parses') }
    })
  }

  async previewMaterials(value, signal) {
    if (!value.input?.materials.length) throw new CaseError('请先确认本次输入', 409)
    const result = await pythonCommand({ mode: 'preview-materials', materials: this.materialInputs(value, value.input) }, signal)
    return { ...result, inputId: value.input.id }
  }

  inventory(model) {
    return [...this.engines.values()].map(({ id, title, capabilities, ready, requiresModel }) => ({
      id, title, capabilities, ready: ready() && (!requiresModel || model.ready),
      ...(requiresModel && !model.ready && { modelError: model.error }),
    }))
  }

  defaults() {
    return { ontology: 'ontocast', facts: this.engines.has('ontogpt') ? 'ontogpt' : 'ontocast' }
  }

  async close() {
    this.lifetime.abort()
    await this.active
  }

  async start(caseId, { mode, engine = this.defaults()[mode], schemaId, retry }) {
    const adapter = this.engines.get(engine)
    const codeCase = this.store.require(caseId).source === 'code'
    if (codeCase !== (engine === 'joern-code')) throw new CaseError('代码任务与案例引擎不能混用', 409)
    if (!adapter?.capabilities.includes(mode)) throw new CaseError('该引擎不支持此阶段')
    if (!adapter.ready()) throw new CaseError(`请先完成 ${adapter.title} 的配置`, 409)
    const model = adapter.requiresModel ? modelIdentity(await this.models.resolve()) : null
    let selected
    const result = this.store.update(caseId, value => {
      const previous = retry && value.runs.find(run => run.id === retry)
      const repeatable = previous?.status === 'failed' || (mode === 'ontology' && previous?.status === 'succeeded')
      if (retry && (!repeatable || previous.engine !== engine || previous.mode !== mode)) {
        throw new CaseError('只能重试同一引擎的失败运行或重跑已完成的候选 Schema', 409)
      }
      const snapshot = previous?.snapshot ?? value.input
      if (!snapshot) throw new CaseError('先确认本次材料和业务问题', 409)
      if (usesArchivedMaterials(value, snapshot.materials)) throw new CaseError('旧样例已归档，请确认新材料后启动运行', 409)
      const schema = mode === 'facts' ? (previous?.schemaId ?? schemaId ?? value.schemas.at(-1)?.id) : null
      if (mode === 'facts' && !value.schemas.some(item => item.id === schema)) throw new CaseError('先定稿 Schema', 409)
      const existing = value.runs.find(run => run.engine === engine && run.mode === mode && run.snapshot.id === snapshot.id &&
        run.schemaId === schema && (retry ? run.retry === retry : !run.retry) && (!model ||
          run.model === model.model && (run.modelSource ?? 'environment') === model.source && (run.modelProvider ?? null) === model.provider))
      if (existing) { selected = existing.id; return }
      const run = { id: randomUUID(), mode, engine, schemaId: schema, retry: retry || null, snapshot,
        status: 'queued', createdAt: time(), model: model?.model ?? null,
        ...(model && { modelSource: model.source, modelProvider: model.provider }) }
      value.runs.push(run)
      selected = run.id
    })
    this.queue.add(caseId)
    this.drain()
    return { id: selected, case: summarize(result) }
  }

  drain() {
    if (this.active || this.lifetime.signal.aborted || !this.queue.size) return
    this.active = this.process().catch(error => console.error('Smart-Ontology run worker:', error))
      .finally(() => { this.active = null; this.drain() })
  }

  async process() {
    while (this.queue.size && !this.lifetime.signal.aborted) {
      const caseId = this.queue.values().next().value
      this.queue.delete(caseId)
      const state = this.store.require(caseId)
      const run = state.runs.find(item => item.status === 'queued' && this.engines.has(item.engine))
      if (!run) continue
      const adapter = this.engines.get(run.engine)
      let claimed = false
      this.store.update(caseId, value => {
        const record = value.runs.find(item => item.id === run.id)
        if (record.status !== 'queued') return
        record.status = 'running'
        record.startedAt = time()
        record.workerPid = process.pid
        claimed = true
      })
      if (!claimed) continue
      try {
        if (!adapter.ready()) throw new CaseError(`${adapter.title} 尚未配置`, 409)
        const model = adapter.requiresModel ? await this.models.resolve(run.model ? {
          model: run.model, source: run.modelSource ?? 'environment', provider: run.modelProvider ?? null,
        } : undefined) : undefined
        const schema = state.schemas.find(item => item.id === run.schemaId)
        const materials = this.materialInputs(state, run.snapshot)
        const questions = state.questionVersions.find(item => item.id === run.snapshot.question)?.text
        const result = await adapter.run({ mode: run.mode, title: state.title, questions, materials,
          ...(schema && { ttl: schema.ttl, iri: schema.iri }) }, this.lifetime.signal, model, event => {
          if (!event || typeof event.id !== 'string') return
          this.store.update(caseId, value => {
            const record = value.runs.find(item => item.id === run.id)
            record.intermediates ??= []
            const index = record.intermediates.findIndex(item => item.id === event.id)
            const checkpoint = { ...event, updatedAt: time() }
            if (index < 0) record.intermediates.push(checkpoint)
            else record.intermediates[index] = checkpoint
          })
        })
        if (typeof result?.ttl !== 'string' || !Array.isArray(result.anchors) ||
            !Array.isArray(run.mode === 'ontology' ? result.elements : result.facts)) throw new Error('引擎没有返回约定产物')
        this.store.update(caseId, value => {
          const record = value.runs.find(item => item.id === run.id)
          Object.assign(record, { status: 'succeeded', finishedAt: time(), result })
          delete record.workerPid
          if (run.mode === 'ontology' && !value.schemaDraft && !value.schemas.length) {
            value.schemaDraft = { ttl: result.ttl, elements: result.elements, revision: randomUUID(), runId: run.id, history: [] }
          }
        })
      } catch (error) {
        const interrupted = this.lifetime.signal.aborted
        this.store.update(caseId, value => {
          const record = value.runs.find(item => item.id === run.id)
          Object.assign(record, interrupted ? { status: 'queued' }
            : { status: 'failed', finishedAt: time(), error: error.message })
          if (!interrupted && error.diagnostics) record.diagnostics = error.diagnostics
          if (!interrupted) for (const item of record.intermediates ?? []) {
            if (item.status === 'running') Object.assign(item, { status: 'failed', error: error.message, updatedAt: time() })
          }
          delete record.workerPid
        })
      }
      if (this.store.require(caseId).runs.some(item => item.status === 'queued' && this.engines.has(item.engine))) this.queue.add(caseId)
    }
  }

  review(caseId) {
    const value = this.store.require(caseId)
    const quality = value.schemaQuality
    const input = qualityInput(value)
    const prior = value.schemaDraft?.history?.at(-1)?.elements ?? []
    const current = value.schemaDraft?.elements ?? []
    const changes = []
    if (value.schemaDraft?.history?.length) {
      const keys = items => new Map(items.map(item => [`${item.kind}:${item.id}`, item]))
      const previous = keys(prior), next = keys(current)
      for (const [id, item] of next) {
        if (JSON.stringify(item) !== JSON.stringify(previous.get(id))) {
          changes.push({ label: item.label, id: item.id, action: previous.has(id) ? '修改' : '新增', before: previous.get(id), after: item })
        }
      }
      for (const [id, item] of previous) if (!next.has(id)) changes.push({ label: item.label, id: item.id, action: '删除', before: item })
    }
    const scopedProposals = (value.qualityProposals ?? []).filter(proposal => proposal.scope === input?.scope)
    const applied = new Set(input?.draft.qualityEdits?.map(edit => edit.proposalId) ?? [])
    const summary = summarize(value)
    const extractedSchemas = new Set(value.runs.filter(run => run.mode === 'facts' && run.status === 'succeeded').map(run => run.schemaId))
    return { ...summary, semanticAssets: value.semanticAssets ?? [], flowDrafts: value.flowDrafts ?? [],
      versionHistory: this.versions.history(caseId),
      schemaReview: value.schemaDraft ? inspectSchemaReview(value.schemaDraft.elements) : null,
      schemas: summary.schemas.map((schema, index) => extractedSchemas.has(schema.id)
      ? { ...schema, elements: value.schemas[index].elements } : schema),
      schemaQuality: quality && quality.basis === input?.basis ? quality : null,
      qualityReview: input && {
        notes: (value.qualityNotes ?? []).filter(note => note.scope === input.scope),
        proposals: scopedProposals.map(proposal => {
          const { scope, basis, operations, witnesses, ...summary } = proposal
          return { ...summary, applied: applied.has(proposal.id), canApply: !applied.has(proposal.id) &&
            operations.length > 0 && reviewable(proposal, input) }
        }),
      },
      schemaDraft: value.schemaDraft && { ...value.schemaDraft, history: undefined, qualityScope: undefined, qualityEdits: undefined,
      canUndo: Boolean(value.schemaDraft.history?.length), canUndoQuality: Boolean(value.schemaDraft.history?.length) &&
        JSON.stringify(value.schemaDraft.qualityEdits ?? []) !== JSON.stringify(value.schemaDraft.history.at(-1).qualityEdits ?? []), changes },
      runs: value.runs.map(({ result, factReviews, diagnostics, intermediates, ...run }) => ({ ...run,
        intermediateCount: intermediates?.length ?? 0, hasDiagnostics: Boolean(diagnostics), result: result && {
        anchors: result.anchors, elements: result.elements,
        ...(value.source === 'code' && { codeStats: result.codeStats, unresolved: result.unresolved, conflicts: result.conflicts }),
        facts: result.facts?.map((fact, index) => ({ ...fact, decision: factReviews?.[index] })),
      }, factsAccepted: factReviews ? Object.values(factReviews).filter(review => review.kind !== 'rejected').length : 0 })) }
  }

  async assess(caseId, revision, signal) {
    const current = this.store.require(caseId)
    const input = qualityInput(current)
    if (!input) throw new CaseError('请先准备 Schema 草稿', 409)
    this.checkRevision(current, revision ?? input.draft.revision)
    if (current.schemaQuality?.basis === input.basis) return current.schemaQuality
    const report = await this.evaluateQuality(current, input, signal)
    this.store.update(caseId, value => {
      if (qualityInput(value)?.basis !== input.basis) throw new CaseError('评估依据已更新，请重新运行质量评估', 409)
      value.schemaQuality = report
    })
    return report
  }

  async evaluateQuality(current, input, signal) {
    const result = await pythonCommand({ mode: 'assess-schema', ttl: input.draft.ttl,
      materials: this.materialInputs(current, input.snapshot), semanticProfile: input.origin?.result?.semanticProfile,
      context: input.context }, signal)
    return { ...result, basis: input.basis, revision: input.draft.revision, runId: input.origin?.id ?? null,
      snapshot: input.snapshot ?? null }
  }

  async supplementQuality(caseId, { revision, item, kind, note, evidence }, signal) {
    const current = this.store.require(caseId)
    this.checkRevision(current, revision)
    const input = qualityInput(current)
    if (!input || !['expert', 'not_applicable'].includes(kind) || !/^(GOAL|S(0[1-9]|1\d|2\d))$/.test(item) ||
        (item === 'GOAL' && kind !== 'expert')) throw new CaseError('请选择可补充的质量条目和处理方式')
    const detail = text(note, '补充说明', 4000)
    const verified = evidence ? await pythonCommand({ mode: 'verify-quality-source', materials: this.materialInputs(current, input.snapshot),
      evidence: { anchor: text(evidence.anchor, '原文位置', 230), quote: text(evidence.quote, '原文引文', 500) } }, signal) : null
    const record = { id: randomUUID(), scope: input.scope, item, kind, note: detail, evidence: verified,
      reviewer: '本机所有者', createdAt: time(), revision }
    const notes = [...(current.qualityNotes ?? []), record]
    const preview = { ...current, qualityNotes: notes }
    const report = await this.evaluateQuality(preview, qualityInput(preview), signal)
    this.store.update(caseId, value => {
      if (qualityInput(value)?.basis !== input.basis) throw new CaseError('评估依据已更新，请刷新后补充', 409)
      value.qualityNotes = notes
      value.schemaQuality = report
    })
    return record
  }

  async proposeQuality(caseId, { revision, item, focus }, signal) {
    const current = this.store.require(caseId)
    this.checkRevision(current, revision)
    const input = qualityInput(current)
    const note = input?.supplements[item]
    if (note?.kind !== 'expert') throw new CaseError('请先保存该条目的专家补充', 409)
    if (focus && !input.elements.has(focus)) throw new CaseError('选中的元素已不存在', 409)
    const report = await this.assess(caseId, revision, signal)
    const suggestion = await suggestQualityRevision({ input, item, focus, note, report: reportItem(report, item) }, signal, await this.models.resolve())
    const result = suggestion.operations.length ? await pythonCommand({ mode: 'adjust', ttl: input.draft.ttl,
      operations: suggestion.operations }, signal) : input.draft
    const changes = qualityChanges(input.draft.elements, result.elements)
    const prerequisites = new Set(suggestion.basis.map(item => item.id))
    for (const change of changes) {
      if (!prerequisites.has(change.id)) suggestion.basis.push({ id: change.id, signature: elementSignature(change.before) })
    }
    const proposal = { ...suggestion, id: randomUUID(), scope: input.scope, revision, item, noteId: note.id, focus,
      changes, createdAt: time() }
    if (!changes.length) proposal.operations = []
    this.store.update(caseId, value => {
      if (qualityInput(value)?.basis !== input.basis) throw new CaseError('补充或草稿已更新，请重新生成修订建议', 409)
      value.qualityProposals = [...(value.qualityProposals ?? []), proposal]
    })
    return { id: proposal.id }
  }

  async applyQuality(caseId, { revision, proposals }, signal) {
    const current = this.store.require(caseId)
    this.checkRevision(current, revision)
    const input = qualityInput(current)
    if (!input || !Array.isArray(proposals) || !proposals.length || proposals.length > 8) throw new CaseError('请选择 1 至 8 条 Schema 修订建议')
    const applied = input.draft.qualityEdits ?? []
    const picked = [...new Set(proposals.map(identity))].map(id => current.qualityProposals?.find(proposal =>
      proposal.id === id && proposal.scope === input.scope))
    if (picked.some(proposal => !proposal?.operations.length || !reviewable(proposal, input) ||
      applied.some(edit => edit.proposalId === proposal.id))) throw new CaseError('建议已采纳或其依据已变化，请刷新后审阅', 409)
    if (new Set(picked.map(proposal => proposal.item)).size !== picked.length) throw new CaseError('每个条目仅可选择一条修订建议', 409)
    const touched = picked.flatMap(proposal => proposal.changes.map(change => change.id))
    if (new Set(touched).size !== touched.length) throw new CaseError('所选建议改动了同一元素，请逐项审阅后采纳', 409)
    const operations = picked.flatMap(proposal => proposal.operations)
    const before = await this.assess(caseId, revision, signal)
    const result = await pythonCommand({ mode: 'adjust', ttl: input.draft.ttl, operations }, signal)
    const revisedElements = elementsById(result.elements)
    const edits = picked.map(proposal => ({ proposalId: proposal.id, item: proposal.item, noteId: proposal.noteId,
      remaining: proposal.remaining, reviewer: '本机所有者', appliedAt: time(),
      witnesses: proposal.witnesses.map(id => ({ id, signature: elementSignature(revisedElements.get(id)) })) }))
    const preview = { ...current }
    this.setDraft(preview, { ...result, fusionSources: input.draft.fusionSources, qualityScope: input.draft.qualityScope ?? input.draft.runId ?? revision,
      qualityEdits: [...applied, ...edits] }, input.draft.runId, input.draft.derivedFrom)
    const report = await this.evaluateQuality(preview, qualityInput(preview), signal)
    report.recheck = { action: 'apply', proposals: picked.map(proposal => proposal.id), changes: compareQuality(before, report) }
    return this.store.update(caseId, value => {
      if (qualityInput(value)?.basis !== input.basis) throw new CaseError('评估依据或草稿已更新，请重新审阅', 409)
      value.schemaDraft = preview.schemaDraft
      value.schemaQuality = report
    })
  }

  setCandidate(caseId, runId, revision) {
    return this.store.update(caseId, value => {
      this.checkRevision(value, revision)
      const run = value.runs.find(item => item.id === runId && item.mode === 'ontology' && item.status === 'succeeded')
      if (!run) throw new CaseError('找不到可用候选', 404)
      this.setDraft(value, run.result, run.id)
    })
  }

  checkRevision(value, expected) {
    if ((value.schemaDraft?.revision ?? null) !== (expected ?? null)) throw new CaseError('草稿已更新，请刷新后再操作', 409)
  }

  setDraft(value, data, runId, derivedFrom = null) {
    let history = value.schemaDraft?.history ?? []
    if (value.schemaDraft) {
      const { history: _history, ...prior } = value.schemaDraft
      history = [...history, { ...prior, qualityScope: prior.qualityScope ?? prior.runId ?? prior.revision }]
    }
    value.schemaDraft = { ttl: data.ttl, elements: data.elements, revision: randomUUID(), runId, derivedFrom,
      fusionSources: data.fusionSources ?? [], qualityScope: data.qualityScope, qualityEdits: data.qualityEdits, history: history.slice(-20) }
  }

  async edit(caseId, input, signal) {
    const current = this.store.require(caseId)
    this.checkRevision(current, input.revision)
    if (!current.schemaDraft && input.format === undefined) throw new CaseError('请先选择一个候选')
    const ttl = input.ttl
    if (typeof ttl !== 'string' || !ttl.trim() || Buffer.byteLength(ttl) > 1024 * 1024) throw new CaseError('Schema 文本须小于 1 MiB')
    if (!['turtle', 'xml', undefined].includes(input.format)) throw new CaseError('仅支持 TTL 和 RDF/XML')
    const result = await pythonCommand({ mode: 'inspect', ttl, format: input.format }, signal)
    return this.store.update(caseId, value => {
      this.checkRevision(value, input.revision)
      const prior = value.schemaDraft
      this.setDraft(value, { ...result, fusionSources: input.format ? [] : prior.fusionSources,
        ...(!input.format && { qualityScope: prior.qualityScope ?? prior.runId ?? prior.revision, qualityEdits: prior.qualityEdits }) }, input.format ? null : prior.runId,
        input.format ? result.source ?? null : value.schemaDraft.derivedFrom)
    })
  }

  async adjust(caseId, revision, operations, signal) {
    const current = this.store.require(caseId)
    this.checkRevision(current, revision)
    if (!current.schemaDraft || !Array.isArray(operations) || !operations.length || operations.length > 100) {
      throw new CaseError('请提供 1 至 100 项草稿修改')
    }
    const result = await pythonCommand({ mode: 'adjust', ttl: current.schemaDraft.ttl, operations }, signal)
    return this.store.update(caseId, value => {
      this.checkRevision(value, revision)
      const prior = value.schemaDraft
      this.setDraft(value, { ...result, fusionSources: prior.fusionSources, qualityScope: prior.qualityScope ?? prior.runId ?? prior.revision,
        qualityEdits: prior.qualityEdits }, prior.runId, prior.derivedFrom)
    })
  }

  async reviewFacts(caseId, input, signal) {
    const { runId, indices, kind } = input
    if (!Array.isArray(indices) || !indices.length || indices.length > 500 || !indices.every(Number.isSafeInteger) ||
        !['observation', 'inference', 'rejected'].includes(kind)) throw new CaseError('请选择有效的实例和审阅决定')
    const batch = [...new Set(indices)]
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, 4000) : ''
    if ((kind !== 'observation' || input.row) && batch.length !== 1) throw new CaseError('推断、纠正和拒绝须逐条审阅')
    if ((kind === 'inference' || input.row) && !note) throw new CaseError('请填写推断或修订理由')
    const row = input.row ? await pythonCommand({ mode: 'correct-fact', row: input.row }, signal) : null
    return this.store.update(caseId, value => {
      const run = value.runs.find(item => item.id === runId && item.status === 'succeeded' && item.mode === 'facts')
      if (!run) throw new CaseError('没有可审阅的实例批次', 404)
      run.factReviews ??= {}
      for (const index of batch) {
        const fact = run.result.facts?.[index]
        if (!fact) throw new CaseError('实例不存在', 404)
        const evidence = input.evidence ?? fact.evidence
        if (!Array.isArray(evidence) || evidence.some(id => !run.result.anchors.some(anchor => anchor.id === id))) {
          throw new CaseError('证据位置必须来自本批材料')
        }
        if (kind !== 'rejected' && !evidence.length) throw new CaseError('请指定本批材料的原文证据')
        if (batch.length > 1 && (!fact.evidence.length || !fact.schemaBound || fact.conflict)) {
          throw new CaseError('批量确认只适用于有原文、属于已定稿 Schema 且无已知冲突的候选')
        }
        if (kind === 'observation' && !row && (!fact.schemaBound || fact.conflict) && !note) {
          throw new CaseError('请说明如何处理此条的 Schema 问题或冲突')
        }
        run.factReviews[index] = { kind, evidence, note, row: row ?? fact.row, reviewer: '本机所有者', reviewedAt: time() }
      }
    })
  }

  async undo(caseId, revision, signal) {
    const current = this.store.require(caseId)
    this.checkRevision(current, revision)
    const history = current.schemaDraft?.history ?? []
    const previous = history.at(-1)
    if (!previous) throw new CaseError('没有可撤销的编辑', 409)
    const restored = { ...previous, revision: randomUUID(), history: history.slice(0, -1) }
    const input = qualityInput(current)
    const undoingQuality = JSON.stringify(input.draft.qualityEdits ?? []) !== JSON.stringify(restored.qualityEdits ?? [])
    let report
    if (undoingQuality) {
      const preview = { ...current, schemaDraft: restored }
      const before = await this.assess(caseId, revision, signal)
      report = await this.evaluateQuality(preview, qualityInput(preview), signal)
      report.recheck = { action: 'undo', changes: compareQuality(before, report) }
    }
    return this.store.update(caseId, value => {
      if (qualityInput(value)?.basis !== input.basis) throw new CaseError('评估依据或草稿已更新，请重新审阅', 409)
      value.schemaDraft = restored
      if (report) value.schemaQuality = report
    })
  }

  async confirm(caseId, revision, signal, requestedVersion) {
    const current = this.store.require(caseId)
    this.checkRevision(current, revision)
    if (!current.schemaDraft) throw new CaseError('没有可定稿的 Schema')
    const existing = current.schemas.find(item => item.revision === revision)
    if (existing) return current
    const release = this.versions.plan(caseId, current, requestedVersion)
    const frozen = await pythonCommand({ mode: 'freeze', ttl: current.schemaDraft.ttl, iri: release.seriesIri,
      versionIri: release.versionIri, versionInfo: release.versionInfo, priorVersion: release.parentVersionIri,
      compatibility: release.compatibility, created: current.createdAt, modified: release.createdAt }, signal)
    release.schemaHash = schemaHash(frozen.ttl)
    return this.store.update(caseId, value => {
      this.checkRevision(value, revision)
      if (value.schemas.some(item => item.revision === revision)) return
      const input = qualityInput(value)
      const quality = value.schemaQuality?.basis === input.basis ? value.schemaQuality : null
      const qualityAtApproval = quality ? { status: 'assessed', profile: quality.profile, summary: quality.summary,
        gaps: quality.templates.filter(item => item.status !== 'mapped' || item.gaps?.length)
          .map(({ id, status, gap }) => ({ id, status, gap })), goal: { status: quality.goal.status, gap: quality.goal.gap },
        notes: Object.values(input.supplements) } : { status: 'not_run', notes: Object.values(input.supplements) }
      const schema = { ...frozen, id: release.schemaId, revision, iri: release.seriesIri,
        versionIri: release.versionIri, versionInfo: release.versionInfo, releaseId: release.id,
        parentReleaseId: release.parentId, parentVersionIri: release.parentVersionIri,
        compatibility: release.compatibility, change: release.change, schemaHash: release.schemaHash,
        sourceSnapshot: release.sourceSnapshot, runId: current.schemaDraft.runId,
        derivedFrom: current.schemaDraft.derivedFrom, fusionSources: current.schemaDraft.fusionSources ?? [],
        approvedAt: time(), publishedAt: null, qualityAtApproval }
      this.versions.record({ ...release, schemaHash: schema.schemaHash })
      value.schemas.push(schema)
    })
  }

  publish(caseId, schemaId, { assetIds = [], flowIds = [] } = {}) {
    if (![assetIds, flowIds].every(items => Array.isArray(items) && items.length <= 100)) throw new CaseError('请选择有效的发布产物')
    const assets = [...new Set(assetIds.map(identity))].sort(), flows = [...new Set(flowIds.map(identity))].sort()
    return this.store.update(caseId, value => {
      const schema = value.schemas.find(item => item.id === schemaId)
      if (!schema) throw new CaseError('找不到已定稿的 Schema', 404)
      if (assets.some(id => !value.semanticAssets?.some(item => item.id === id && item.approvedAt && item.revision === schema.revision)) ||
          flows.some(id => !value.flows?.some(item => item.id === id && item.reviewedAt && !usesArchivedMaterials(value, flowMaterials(item))))) {
        throw new CaseError('仅可发布对应 Schema 的已确认产物及已审阅流程', 409)
      }
      schema.publishedAt ??= time()
      this.versions.publish(caseId, schema.id)
      if (!assets.length && !flows.length) return
      schema.publications ??= []
      if (schema.publications.some(item => JSON.stringify([item.assets, item.flows]) === JSON.stringify([assets, flows]))) return
      schema.publications.push({ id: randomUUID(), assets, flows, publishedAt: time(),
        releaseId: schema.releaseId ?? null, versionIri: schema.versionIri ?? null, versionInfo: schema.versionInfo ?? null })
    })
  }

  async download(caseId, schemaId, format, signal, publicationId) {
    const value = this.store.require(caseId)
    const schema = value.schemas.find(item => item.id === schemaId && item.publishedAt)
    if (!schema) throw new CaseError('请先发布该 Schema', 404)
    const formats = { ttl: ['turtle', 'text/turtle; charset=utf-8'], owl: ['xml', 'application/rdf+xml'],
      jsonld: ['json-ld', 'application/ld+json'], skos: ['skos', 'text/turtle; charset=utf-8'],
      manifest: ['manifest', 'application/ld+json'] }
    if (!formats[format]) throw new CaseError('仅支持 TTL / OWL / JSON-LD / SKOS / Manifest')
    const publication = publicationId && schema.publications?.find(item => item.id === publicationId)
    if (publicationId && !publication) throw new CaseError('找不到该发布版本', 404)
    const assetIds = publication?.assets ?? (format === 'skos'
      ? (value.semanticAssets ?? []).filter(item => item.approvedAt && item.revision === schema.revision).map(item => item.id)
      : [])
    const assets = assetIds.map(id => {
      const { kind, title, content } = value.semanticAssets.find(item => item.id === id)
      return { id, kind, title, content }
    })
    const flows = (publication?.flows ?? []).map(id => {
      const { title, start, nodes } = value.flows.find(item => item.id === id)
      return { id, title, start, nodes }
    })
    const mediaType = formats[format][1]
    let content
    if (format === 'manifest') {
      content = JSON.stringify(this.versions.has(caseId, schema.id)
        ? this.versions.manifest(caseId, schema.id, publication && `${schema.versionIri ?? schema.iri}/publication/${publication.id}`)
        : { '@context': { dct: 'http://purl.org/dc/terms/', owl: 'http://www.w3.org/2002/07/owl#' },
          '@id': `${schema.versionIri ?? schema.iri}/manifest`, 'dct:isVersionOf': { '@id': schema.iri },
          'owl:versionInfo': schema.versionInfo ?? 'legacy', 'dct:identifier': schema.id,
          'dct:created': schema.approvedAt, 'dct:modified': schema.publishedAt }, null, 2)
    } else {
      const result = await pythonCommand({ mode: format === 'skos' ? 'export-skos' : 'export',
        ttl: schema.ttl, iri: schema.iri, versionIri: schema.versionIri ?? `${schema.iri}/1.0.0`,
        versionInfo: schema.versionInfo ?? '1.0.0', priorVersion: schema.parentVersionIri ?? null,
        compatibility: schema.compatibility ?? 'initial', derivedFrom: schema.derivedFrom,
        modified: schema.publishedAt ?? schema.approvedAt, created: schema.approvedAt,
        ...(publication && { publicationIri: `${schema.versionIri ?? schema.iri}/publication/${publication.id}` }),
        assets, flows, format: formats[format][0] }, signal)
      content = result.content
    }
    if (this.versions.has(caseId, schema.id)) this.versions.artifact(caseId, schema.id, format, content, mediaType)
    return { content, mediaType, filename: `schema-${schema.versionInfo ?? schema.id}${publication ? `-${publication.id}` : ''}.${format}` }
  }
}
