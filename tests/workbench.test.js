import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CaseStore } from '../plugins/workbench/store.js'
import { compileFlow, runRules, Diagnosis } from '../plugins/workbench/diagnosis.js'
import { Comparison } from '../plugins/workbench/comparison.js'
import { Runs, summarize } from '../plugins/workbench/runs.js'
import { createModelService } from '../plugins/workbench/models.js'
import { instanceModel, projectInstances } from '../plugins/workbench/assets/instance-graph.js'
import { nextVersion, releaseIri, SchemaVersioning, seriesIri } from '../plugins/workbench/versioning.js'
import { inspectSchemaReview } from '../plugins/workbench/schema_review.js'

test('DSH model selection shares endpoint and credential, including rotation for queued runs', async () => {
  const a = { provider: 'gateway', model: 'alpha' }
  let selected = a
  let key = 'first-key'
  const profile = { api: 'openai-completions', baseURL: 'https://models.example/v1/', apiKeyEnv: 'gateway_key',
    models: [{ id: 'alpha' }, { id: 'beta' }] }
  const models = createModelService({ agentDefaultModel: { currentSelection: () => selected },
    llm: { listConfigurableProviders: () => [{ provider: 'gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'gateway'] }] },
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { gateway: profile } } }] },
    credentials: { resolve(ref) { assert.equal(ref, 'gateway_key'); return key ? { value: key } : undefined } },
  })
  const pinned = await models.status()
  assert.deepEqual(pinned, { ready: true, source: 'dsh', ...a })
  assert.deepEqual(await models.resolve(), { source: 'dsh', ...a, url: 'https://models.example/v1', key })
  key = 'rotated-key'
  selected = { ...a, model: 'beta' }
  assert.equal((await models.resolve(pinned)).model, 'alpha')
  assert.equal((await models.resolve(pinned)).key, 'rotated-key')
  assert.equal((await models.resolve()).model, 'beta')
  key = ''
  assert.equal((await models.status()).ready, false)
  await assert.rejects(models.resolve(), /API Key/)
  profile.api = 'openai-responses'
  await assert.rejects(models.resolve(), /OpenAI Chat Completions/)
})

test('model service lists configured models and probes a pinned model', async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) })
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }),
      { headers: { 'Content-Type': 'application/json' } })
  }
  const profile = { api: 'openai-completions', baseURL: 'https://models.example/v1', apiKeyEnv: 'gateway_key',
    models: [{ id: 'alpha' }, { id: 'beta' }] }
  const models = createModelService({
    agentDefaultModel: { currentSelection: () => ({ provider: 'gateway', model: 'alpha' }) },
    llm: { listConfigurableProviders: () => [{ provider: 'gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'gateway'] }] },
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { gateway: profile } } }] },
    credentials: { resolve: async () => ({ value: 'key' }) },
  })
  const catalog = await models.list()
  const gateway = catalog.providers.find(item => item.provider === 'gateway')
  assert.deepEqual(gateway.models.map(item => item.id), ['alpha', 'beta'])
  assert.deepEqual(catalog.defaultSelection, { source: 'dsh', provider: 'gateway', model: 'alpha' })
  const result = await models.test({ source: 'dsh', provider: 'gateway', model: 'beta' }, { stream: false })
  assert.equal(result.ok, true)
  assert.equal(result.provider, 'gateway')
  assert.equal(requests[0].body.model, 'beta')
  assert.equal(requests[0].body.stream, false)
  assert.equal(requests[0].body.max_tokens, 64)
})

test('instance graph uses effective RDF types and preserves distinct instance and class nodes', () => {
  const type = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>'
  const step = 'urn:fixture:Step', external = 'urn:external:Placed', related = 'urn:fixture:related'
  const own = `<${step}>`, target = '<urn:fixture:item>', removed = '<urn:fixture:removed>'
  const schema = new Map([[step, [{ kind: 'class', label: 'Diagnostic step' }]], [related, [{ kind: 'relation', label: 'Related to' }]]])
  const facts = [
    { row: [own, type, own], subjectLabel: 'Diagnostic instance' },
    { row: [own, type, '<urn:fixture:OldType>'], decision: { kind: 'inference', row: [own, type, `<${external}>`] } },
    { row: [own, `<${related}>`, target], objectLabel: 'Referenced item' },
    { row: [own, '<urn:fixture:name>', '"Name\\n\\U0001F600"@en'] },
    { row: [removed, type, own], decision: { kind: 'rejected' } },
    { row: [own, type, '<http://www.w3.org/2002/07/owl#NamedIndividual>'] },
  ]
  const model = instanceModel(facts, schema)
  const instance = model.instances.get(step)
  assert.equal(instance.label, 'Diagnostic instance')
  assert.deepEqual([...instance.types], [step, external])
  assert.deepEqual(instance.statements[3].value, { value: 'Name\n😀', language: 'en', datatype: undefined })
  assert.equal(model.classes.get(step).label, 'Diagnostic step')
  assert.equal(model.classes.get(external).reference, true)
  assert.equal(model.instances.has('urn:fixture:removed'), false)
  assert.equal(model.instances.get('urn:fixture:item').types.size, 0)
  const schemaGraph = { edges: [{ from: step, to: external, kind: 'subclass' }] }
  const combined = projectInstances(model, schemaGraph, '', '', true, 80, instance)
  assert.equal(combined.classes.size, 4)
  assert.deepEqual(combined.edges.map(({ kind, from, to, status }) => [kind, from, to, status]), [
    ['instance-of', `instance:${step}`, `class:${step}`, 'candidate'],
    ['instance-of', `instance:${step}`, `class:${external}`, 'inference'],
    ['fact-relation', `instance:${step}`, 'instance:urn:fixture:item', 'candidate'],
    ['subclass', `class:${step}`, `class:${external}`, undefined],
  ])
  const filtered = projectInstances(model, schemaGraph, step, 'diagnostic', false, 80)
  assert.deepEqual([...filtered.classes.keys()], [`instance:${step}`])
  assert.equal(filtered.edges.length, 0)
})

test('instance overview prioritizes top-level entries and focus follows one relationship at a time', () => {
  const rdfType = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>'
  const relation = (from, to, predicate = 'next') => ({ row: [`<urn:${from}>`, `<urn:${predicate}>`, `<urn:${to}>`] })
  const facts = [relation('y', 'x'), relation('x', 'y'), relation('x', 'x'),
    relation('leaf', 'end'), relation('middle', 'leaf'), relation('root', 'middle'), relation('root', 'middle', 'references'),
    { row: ['<urn:isolated>', rdfType, '<urn:Step>'] },
    { ...relation('other', 'root'), decision: { kind: 'rejected' } }]
  const model = instanceModel(facts, new Map())
  const project = (center, search = '', limit = 80) => projectInstances(model, { edges: [] }, '', search, false, limit,
    center && model.instances.get(`urn:${center}`))
  const shown = graph => [...graph.classes.values()].map(node => node.label)
  assert.deepEqual(shown(project()), ['root', 'x', 'isolated'])
  assert.deepEqual(shown(project(undefined, 'end')), ['end'])
  assert.deepEqual(shown(project('root')), ['root', 'middle'])
  assert.equal(project('root').edges.length, 2)
  const second = project('middle')
  assert.deepEqual(shown(second), ['middle', 'leaf', 'root'])
  assert.deepEqual(second.edges.map(({ from, to }) => [from, to]), [
    ['instance:urn:middle', 'instance:urn:leaf'], ['instance:urn:root', 'instance:urn:middle'],
    ['instance:urn:root', 'instance:urn:middle'],
  ])
  assert.deepEqual(shown(project('leaf')), ['leaf', 'middle', 'end'])
  assert.equal(project('middle', '', 2).matching, 3)
  assert.equal(project('middle', '', 2).visible, 2)
  assert.deepEqual(shown(project('isolated')), ['isolated'])
})

function caseFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'so-case-test-'))
  const store = new CaseStore(directory)
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const value = store.create('session_a', { title: 'OCAP', questions: '原始问题' })
  return { store, id: value.id, directory }
}

test('schema releases use stable series IRIs and semantic version changes', () => {
  const base = [{ id: 'urn:test:A', kind: 'class', label: 'A', definition: 'A' }]
  assert.deepEqual(nextVersion(null, base), { version: '1.0.0', level: 'major', reason: 'first-release' })
  assert.equal(nextVersion({ versionInfo: '1.0.0', elements: base },
    [{ ...base[0], label: 'Renamed A' }]).version, '1.0.1')
  assert.equal(nextVersion({ versionInfo: '1.0.0', elements: base },
    [...base, { id: 'urn:test:B', kind: 'class', label: 'B', definition: 'B' }]).version, '1.1.0')
  assert.equal(nextVersion({ versionInfo: '1.0.0', elements: base }, []).version, '2.0.0')
  assert.equal(nextVersion({ versionInfo: '1.0.0', elements: base }, base, '2.0.0').version, '2.0.0')
  assert.throws(() => nextVersion({ versionInfo: '1.0.0', elements: base }, base, '1.0.0'), /大于/)
})

test('schema version registry stores parents, channels, manifests, and content-addressed artifacts', t => {
  const { store, id } = caseFixture(t)
  const versioning = new SchemaVersioning(store)
  const draft = {
    ttl: '@prefix owl: <http://www.w3.org/2002/07/owl#> . <urn:test:A> a owl:Class .',
    elements: [{ id: 'urn:test:A', kind: 'class', label: 'A', definition: 'A' }],
    revision: 'revision-one', runId: 'run-one',
  }
  const first = versioning.record(versioning.plan(id, { schemaDraft: draft, schemas: [],
    input: { id: 'input-one', question: 'question-one', materials: ['material-one'] }, runs: [] }))
  assert.equal(first.seriesIri, seriesIri(id))
  assert.equal(first.versionIri, releaseIri(seriesIri(id), '1.0.0'))
  assert.equal(first.parentId, null)
  assert.equal(versioning.latest(id).versionInfo, '1.0.0')
  const second = versioning.record(versioning.plan(id, { schemaDraft: { ...draft, revision: 'revision-two',
    ttl: draft.ttl.replace('Class', 'Class . <urn:test:B> a owl:Class'),
    elements: [...draft.elements, { id: 'urn:test:B', kind: 'class', label: 'B', definition: 'B' }] },
  schemas: [{ id: first.schemaId, elements: draft.elements }],
  input: { id: 'input-two', question: 'question-one', materials: ['material-one'] }, runs: [] }))
  assert.equal(second.versionInfo, '1.1.0')
  assert.equal(second.parentId, first.id)
  assert.equal(versioning.history(id).length, 2)
  versioning.artifact(id, first.schemaId, 'ttl', Buffer.from('artifact'), 'text/turtle')
  assert.equal(store.artifact(versioning.artifacts(id, first.schemaId)[0].sha256).toString(), 'artifact')
  versioning.publish(id, first.schemaId)
  assert.equal(versioning.channel(id).schemaId, first.schemaId)
  const manifest = versioning.manifest(id, first.schemaId)
  assert.equal(manifest['owl:versionInfo'], '1.0.0')
  assert.equal(manifest['dcat:distribution'][0].format, undefined)
  assert.equal(manifest['dcat:distribution'][0]['dct:format'], 'text/turtle')
})

test('schema review groups automatic, pending and blocking decisions', async t => {
  const elements = [
    { id: 'urn:test:Order', kind: 'class', label: 'Order', definition: 'Order' },
    { id: 'urn:test:createdBy', kind: 'relation', label: 'created by', domain: 'urn:test:Order',
      range: 'urn:test:Customer' },
    { id: 'urn:test:status', kind: 'field', label: 'status', domain: 'urn:test:Order',
      range: `${'http://www.w3.org/2001/XMLSchema#'}string`, field_states: { range: 'pending' } },
    { id: 'urn:test:quantity', kind: 'field', label: 'quantity', domain: 'urn:test:Order' },
    { id: 'urn:test:approvedBy', kind: 'relation', label: 'approved by', domain: 'urn:test:Order',
      range: 'urn:test:Approver', field_states: { domain: 'pending' } },
    { id: 'urn:test:brokenRelation', kind: 'relation', label: 'broken relation', domain: 'urn:test:Order' },
    { id: 'urn:test:limit', kind: 'constraint', label: 'limit' },
  ]
  const report = inspectSchemaReview(elements)
  assert.deepEqual(report.summary, { total: 7, auto: 2, review: 4, blocked: 1 })
  assert.deepEqual(report.items.map(item => [item.id, item.field, item.severity]), [
    ['urn:test:brokenRelation', 'range', 'blocked'],
    ['urn:test:approvedBy', 'domain', 'review'],
    ['urn:test:limit', 'domain', 'review'],
    ['urn:test:quantity', 'range', 'review'],
    ['urn:test:status', 'range', 'review'],
  ])
  assert.deepEqual(report.items.find(item => item.id === 'urn:test:status').suggestions,
    ['http://www.w3.org/2001/XMLSchema#string'])

  const { store, id } = caseFixture(t)
  store.update(id, value => {
    value.schemaDraft = { ttl: '', elements, revision: 'review-one', runId: null, history: [] }
  })
  const runs = new Runs(store, { resolve: async () => ({ model: 'test' }) })
  try {
    assert.deepEqual(runs.review(id).schemaReview, report)
  } finally {
    await runs.close()
  }
})

test('links existing sessions without replacing them, and freezes input revisions', t => {
  const { store, id, directory } = caseFixture(t)
  assert.equal(store.fromSession('other_session'), null)
  store.link(id, 'session_b')
  const material = store.include(id, Buffer.from('revision one'), 'plan.txt').materials[0]
  store.questions(id, { questions: '已确认的问题一' }, true)
  const frozen = store.confirmInput(id, [material.id]).input
  store.update(id, value => value.runs.push({ snapshot: frozen }))
  const after = store.include(id, Buffer.from('revision two'), 'plan.txt')
  assert.equal(after.materials[1].replaces, material.id)
  store.propose('session_b', { title: '测试', questions: 'AI 建议' })
  assert.equal(store.require(id).questionDraft.text, '已确认的问题一')
  store.questions(id, { questions: '已确认的问题二' }, true)
  assert.equal(store.require(id).input, null)
  assert.deepEqual(store.require(id).runs[0].snapshot, frozen)
  const another = new CaseStore(directory)
  try {
    assert.equal(another.fromSession('session_a').lastSession, 'session_b')
    assert.equal(another.material(id, material.id).bytes.toString(), 'revision one')
  } finally { another.close() }
})

test('retired demo material remains readable as evidence and cannot be selected for a new run', async t => {
  const { store, id } = caseFixture(t)
  const bytes = Buffer.from('old demo contents')
  const sample = store.include(id, bytes, '旧样例.txt').materials[0]
  store.questions(id, { questions: '已确认的问题' }, true)
  const snapshot = store.confirmInput(id, [sample.id]).input
  store.update(id, value => {
    value.materials[0].fixture = 'wafer-probing-2024'
    value.runs.push({ id: 'previous', status: 'succeeded', mode: 'ontology', snapshot })
  })
  const runs = new Runs(store, { resolve: async () => ({ model: 'test' }) })
  try {
    const summary = summarize(store.require(id))
    assert.equal(summary.input, null)
    assert.equal(summary.materials[0].archived, true)
    assert.deepEqual(summary.runs[0].snapshot, snapshot)
    assert.deepEqual(store.material(id, sample.id).bytes, bytes)
    assert.throws(() => store.confirmInput(id, [sample.id]), /已归档/)
    await assert.rejects(runs.start(id, { mode: 'ontology', engine: 'ontocast' }), /已归档/)
    const replacement = store.include(id, bytes, '本轮上传.txt').materials.at(-1)
    assert.notEqual(replacement.id, sample.id)
    const current = store.confirmInput(id, [replacement.id])
    assert.deepEqual(runs.materialInputs(current, current.input).map(item => item.id), [replacement.id])
  } finally { await runs.close() }
})

test('reviewed OCAP rules preserve branch evidence and stop at missing inputs', () => {
  const flow = compileFlow({ material: 'ocap', page: 8, start: 'wafer', nodes: [
    { id: 'wafer', title: '晶圆相关？', field: 'waferRelated', edges: [
      { to: 'notify', label: '是', equals: true, locator: '图 7 的 Yes 箭头' },
      { to: 'inspect', label: '否', equals: false, locator: '图 7 的 No 箭头' },
    ] }, { id: 'notify', title: '通知工程师', edges: [] }, { id: 'inspect', title: '检查', edges: [] },
  ] }, [{ id: 'ocap' }])
  assert.equal(runRules(flow, { waferRelated: true }).path[0].locator, '图 7 的 Yes 箭头')
  assert.equal(runRules(flow, { waferRelated: false }).node, 'inspect')
  assert.deepEqual(runRules(flow, {}), { path: [], status: 'missing', node: 'wafer', missing: 'waferRelated' })
  assert.equal(runRules(flow, { waferRelated: 'maybe' }).status, 'unmatched')
})

test('generic workflow decisions preserve evidence and stop for ambiguous or unsupported branches', () => {
  const excerpts = { E1: { materialId: 'work-order', locator: '工单说明，第 1 段', page: null, quote: '压力低于 5 时暂停流程。' } }
  const branch = (to, op, value) => ({ to, label: to, source: 'E1', conditions: [{ field: 'pressure', op, value }] })
  const make = edges => compileFlow({ title: '压力检查', start: 'check', nodes: [
    { id: 'check', title: '检查压力', edges }, { id: 'hold', title: '暂停', edges: [] }, { id: 'resume', title: '继续', edges: [] },
  ] }, [{ id: 'work-order' }], excerpts)
  const flow = make([branch('hold', 'lt', 5), branch('resume', 'ge', 5)])
  assert.equal(runRules(flow, { pressure: 3 }).node, 'hold')
  assert.equal(runRules(flow, { pressure: 5 }).node, 'resume')
  assert.equal(runRules(flow, { pressure: 3 }).path[0].source, 'E1')
  assert.equal(runRules(flow, {}).status, 'missing')
  assert.equal(runRules(make([branch('hold', 'le', 5), branch('resume', 'ge', 5)]), { pressure: 5 }).status, 'ambiguous')
  assert.equal(runRules(make([branch('hold', 'le', 5), { to: 'resume', label: '继续', source: 'E1',
    conditionText: '工程师复核设备状态后决定' }]), { pressure: 5 }).status, 'unsupported')
  assert.throws(() => make([{ ...branch('hold', 'lt', 5), source: 'forged' }]), /原文出处/)
})

test('diagnosis disagreement can be signed with reasons, with the original paths unchanged', t => {
  const { store, id } = caseFixture(t)
  const diagnosis = new Diagnosis(store)
  const rule = { status: 'missing', path: [], node: 'wafer' }
  const ai = { status: 'completed', path: [{ id: 'wafer-1' }], recommendations: [{ result: 'pass' }] }
  store.update(id, value => { value.diagnoses = [{ id: 'one', rule, ai, difference: { node: 'wafer' } }] })
  assert.throws(() => diagnosis.sign(id, { diagnosisId: 'one', decision: 'pass', reason: '' }), /验收理由/)
  const signed = diagnosis.sign(id, { diagnosisId: 'one', decision: 'pass', reason: '专家确认推断及出处' }).diagnoses[0]
  assert.deepEqual(signed.rule, rule)
  assert.deepEqual(signed.ai, ai)
  assert.equal(signed.decision.verdict, 'pass')
  assert.throws(() => diagnosis.sign(id, { diagnosisId: 'one', decision: 'fail', reason: '覆盖' }), /已有正式结论/)
})

test('compares comparable runs while preserving instance provenance and input boundaries', t => {
  const { store, id } = caseFixture(t)
  const compare = new Comparison(store)
  const schemaId = 'schema-v1'
  store.update(id, value => {
    for (const [engine, right, where] of [['a', 'yes', 'Q1'], ['b', 'no', 'Q1'], ['c', 'no', 'Q2']]) {
      value.runs.push({ id: engine, status: 'succeeded', mode: 'facts', schemaId, snapshot: { question: where, materials: ['document'] },
        result: { facts: [{ row: ['event', 'waferRelated', right], evidence: [`anchor-${engine}`] }], anchors: [`anchor-${engine}`] } })
    }
  })
  const diff = compare.compare(id, { leftRun: 'a', rightRun: 'b' })
  assert.deepEqual(diff.onlyLeft[0].evidence, ['anchor-a'])
  assert.deepEqual(diff.onlyRight[0].evidence, ['anchor-b'])
  assert.throws(() => compare.compare(id, { leftRun: 'a', rightRun: 'c' }), /同一材料与问题版本/)
})

test('a registered engine runs its declared stage once for repeated requests', async t => {
  const { store, id } = caseFixture(t)
  const material = store.include(id, Buffer.from('source'), 'plan.txt').materials[0]
  store.questions(id, { questions: '问题' }, true)
  store.confirmInput(id, [material.id])
  const runs = new Runs(store)
  let calls = 0
  const detach = runs.register({ id: 'test', title: 'test', capabilities: ['ontology'], ready: () => true,
    async run() { calls++; return { ttl: 'generated', elements: [], anchors: [] } } })
  const first = await runs.start(id, { engine: 'test', mode: 'ontology' })
  const again = await runs.start(id, { engine: 'test', mode: 'ontology' })
  assert.equal(first.id, again.id)
  await runs.active
  assert.equal(calls, 1)
  const completed = store.require(id).runs[0]
  assert.equal(completed.status, 'succeeded')
  store.questions(id, { questions: '修订后的问题' }, true)
  store.confirmInput(id, [material.id])
  const repeat = await runs.start(id, { engine: 'test', mode: 'ontology', retry: first.id })
  assert.notEqual(repeat.id, first.id)
  assert.equal((await runs.start(id, { engine: 'test', mode: 'ontology', retry: first.id })).id, repeat.id)
  await runs.active
  const repeated = store.require(id).runs.at(-1)
  assert.equal(repeated.status, 'succeeded')
  assert.deepEqual(repeated.snapshot, completed.snapshot)
  assert.equal(store.require(id).schemaDraft.runId, first.id)
  assert.equal(calls, 2)
  await assert.rejects(runs.start(id, { engine: 'test', mode: 'facts' }), /不支持/)
  detach()
  await runs.close()
})

test('a failed engine run retains diagnostics without including them in the polled case', async t => {
  const { store, id } = caseFixture(t)
  const material = store.include(id, Buffer.from('source'), 'plan.txt').materials[0]
  store.questions(id, { questions: '问题' }, true)
  store.confirmInput(id, [material.id])
  const runs = new Runs(store)
  const diagnostics = { returncode: 0, output_files: [], calls: [{ phase: 'ontology_render', finish_reason: 'length' }] }
  const detach = runs.register({ id: 'failed-test', title: 'test', capabilities: ['ontology'], ready: () => true,
    async run() { throw Object.assign(new Error('没有产物'), { diagnostics }) } })
  const run = await runs.start(id, { engine: 'failed-test', mode: 'ontology' })
  await runs.active
  const workspace = store.require(id)
  assert.deepEqual(workspace.runs.find(item => item.id === run.id).diagnostics, diagnostics)
  for (const view of [summarize(workspace), runs.review(id)]) {
    assert.equal(view.runs[0].status, 'failed')
    assert.equal(view.runs[0].hasDiagnostics, true)
    assert.equal(view.runs[0].diagnostics, undefined)
  }
  detach()
  await runs.close()
})

test('local schema checkpoints survive merge failure and stay out of polling payloads', async t => {
  const { store, id } = caseFixture(t)
  const material = store.include(id, Buffer.from('source'), 'plan.txt').materials[0]
  store.questions(id, { questions: '问题' }, true)
  store.confirmInput(id, [material.id])
  const runs = new Runs(store)
  const detach = runs.register({ id: 'checkpoint-test', title: 'test', capabilities: ['ontology'], ready: () => true,
    async run(input, signal, model, progress) {
      progress({ id: 'packet-0', stage: 'local', status: 'running', text: '原文' })
      progress({ id: 'packet-0', stage: 'local', status: 'success', text: '原文', ttl: 'local schema', elements: [] })
      progress({ id: 'merge-before', stage: 'merge', status: 'running', ttl: 'union' })
      throw new Error('合并超限')
    } })
  await runs.start(id, { engine: 'checkpoint-test', mode: 'ontology' })
  await runs.active
  const workspace = store.require(id)
  assert.equal(workspace.runs[0].intermediates.length, 2)
  assert.equal(workspace.runs[0].intermediates[0].ttl, 'local schema')
  for (const view of [summarize(workspace), runs.review(id)]) {
    assert.equal(view.runs[0].status, 'failed')
    assert.equal(view.runs[0].intermediateCount, 2)
    assert.equal(view.runs[0].intermediates, undefined)
  }
  assert.equal(workspace.schemaDraft, undefined)
  detach()
  await runs.close()
})
