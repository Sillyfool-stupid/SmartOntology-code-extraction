import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(process.env.SMART_ONTOLOGY_PLAYWRIGHT
  ? pathToFileURL(process.env.SMART_ONTOLOGY_PLAYWRIGHT).href : 'playwright')

function onePagePdf(text) {
  const content = `BT /F1 12 Tf 36 730 Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
  ]
  let file = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(file)
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = Buffer.byteLength(file)
  return Buffer.from(`${file}xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}` +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

const temp = mkdtempSync(join(tmpdir(), 'so-e2e-'))
const repo = process.cwd()
const docs = join(temp, 'Documents')
mkdirSync(docs)
const adapter = join(temp, 'second-engine.mjs')
writeFileSync(adapter, `import { createUserMessage } from ${JSON.stringify(import.meta.resolve('@deepseek-ai/dsh-llm'))};
export const inject = ['smartOntologyEngines', 'tools', 'connection', 'attachments', 'sessions'];
export function apply(ctx) { ctx.effect(() => ctx.smartOntologyEngines.register({
  id: 'second-test', title: 'Controlled test adapter', ready: () => true, capabilities: ['ontology'],
  async run() {
    const id = 'urn:controlled:Step';
    return { ttl: '<' + id + '> a <http://www.w3.org/2002/07/owl#Class> .', anchors: [],
      elements: [{ id, kind: 'class', label: 'Step', definition: 'A unit of test equipment', evidence: [] }] };
  }
}));
ctx.connection.fetch.register({ path: '/api/test-schema-quality-tool', methods: ['GET'], requestBody: 'buffered',
  async fetch(request) {
    const id = new URL(request.url).searchParams.get('session');
    const quality = ctx.tools.get('smart_ontology_schema_quality');
    const result = await quality.execute({}, {agent: {session: {id}}, signal: request.signal});
    return Response.json(JSON.parse(result));
  },
});
ctx.connection.fetch.register({ path: '/api/test-case-attachments', methods: ['POST'], requestBody: 'buffered',
  async fetch(request) {
    const { id, action, args } = await request.json();
    const session = ctx.sessions.get(id);
    if (!session) return Response.json({error: 'unavailable test session'}, {status: 404});
    try {
      if (action === 'seed') {
        const files = await Promise.all(['维护记录.txt', '复核记录.txt', '本轮暂不纳入.txt'].map(name =>
          ctx.attachments.saveFile({ name, data: Buffer.from('Test attachment ' + name) })));
        session.append('user/message', createUserMessage({ source: {kind: 'user'},
          content: files.map(attachment => ({type: 'file', attachment})) }), {surfaceOp: 'append'});
      }
      const tool = ctx.tools.get(action === 'include' ? 'smart_ontology_include_attachments' : 'smart_ontology_list_attachments');
      return Response.json(JSON.parse(await tool.execute(args ?? {}, {agent: {session}, signal: request.signal})));
    } catch (error) { return Response.json({error: error.message}, {status: error.status ?? 500}); }
  },
}); }
`)
const patch = join(temp, 'patch.yml')
writeFileSync(patch, readFileSync('cordis.patch.yml', 'utf8')
  .replaceAll('name: ./plugins/', `name: ${repo}/plugins/`) + '\n' +
  readFileSync('deploy/linux-amd64/cordis.patch.yml', 'utf8').replace("!!js dshHomePath('workspace')", JSON.stringify(docs)) +
  `\n- insert:\n    - id: controlled-engine\n      name: ${adapter}\n`)
const providerId = 'fixture-gateway'
const apiKey = 'sk-fixture-shared-model-test-key'
const seenModelCalls = new Set()
const model = createServer(async (request, response) => {
  try {
    let body = ''
    for await (const chunk of request) body += chunk
    const data = JSON.parse(body)
    if (data.model !== 'fixture' || request.headers.authorization !== `Bearer ${apiKey}`) {
      response.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"wrong model or credential"}}')
      return
    }
    const last = data.messages.at(-1).content
    const prompt = typeof last === 'string' ? last : JSON.stringify(last)
    let answer = {}
    const step = '<https://workbench.invalid/ontology/ocap#Step>'
    const triples = `${step} a <http://www.w3.org/2002/07/owl#Class> .`
    if (data.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('Check the configured model connection'))) {
      answer = 'Shared model connection verified'
      seenModelCalls.add('chat')
    } else if (data.messages[0].content.includes?.('Draft one business workflow')) {
      const values = JSON.parse(last)
      const source = Object.keys(values.excerpts).find(id => values.excerpts[id].origin === 'ocr-image') ?? Object.keys(values.excerpts)[0]
      answer = { title: '设备维护复核流程', start: 'inspect', nodes: [
        { id: 'inspect', title: '检查运行压力', source, edges: [
          { to: 'hold', label: '低于下限', source, conditions: [{ field: 'pressure', op: 'lt', value: 5 }] },
          { to: 'resume', label: '达到下限', source, conditions: [{ field: 'pressure', op: 'ge', value: 5 }] },
        ] }, { id: 'hold', title: '暂停设备', source, edges: [] }, { id: 'resume', title: '恢复设备', source, edges: [] },
      ], gaps: [] }
    } else if (data.messages[0].content.includes?.('Draft one reusable ontology artifact')) {
      const values = JSON.parse(last)
      const source = Object.keys(values.excerpts)[0]
      assert.ok(values.excerpts[source].quote.includes('maintenance'))
      answer = { title: '检查后需要复核', sources: [source], content: {
        body: [{ kind: 'class', name: step.slice(1, -1), terms: ['?inspection'] }],
        head: [{ kind: 'class', name: 'urn:maintenance:ReviewRequired', terms: ['?inspection'] }],
      } }
    } else if (data.messages[0].content.includes?.('Perform a diagnostic replay')) {
      seenModelCalls.add('diagnosis')
      const values = JSON.parse(last)
      const observed = values.input.waferRelated
      answer = { path: observed === undefined ? [] : [{ edge: observed ? 'wafer-1' : 'wafer-2', reason: '依据合成记录。', evidence: ['fact-0'] }],
        missing: observed === undefined ? '缺少晶圆相关性判断' : '', recommendations: values.criteria.map((_x, index) => ({ index: index + 1, result: 'pass', evidence: ['fact-0'], reason: '符合测试预期' })) }
    } else if (data.messages[0].content.includes?.('Propose a grounded semantic network')) {
      seenModelCalls.add('semantica')
      const values = JSON.parse(last)
      const evidence = [values.records[0].id]
      answer = { entities: [{ id: 'a', name: 'Failure review', type: 'InspectionStep', evidence },
        { id: 'b', name: 'Wafer', type: 'Wafer', evidence }],
      relationships: [{ source: 'a', target: 'b', type: 'inspects', evidence }] }
    } else if (data.messages[0].content.includes?.('为 Smart-Ontology 的质量报告起草')) {
      const values = JSON.parse(last)
      const type = values.elements.find(item => item.label === 'Step').id
      const id = values.item.id === 'S02' ? 'urn:review:hasNextStep' : type
      const operation = values.item.id === 'S02'
        ? { action: 'upsert', id, kind: 'relation', label: 'has next step', domain: [type], range: [type] }
        : { action: 'upsert', id, kind: 'class', label: 'Step', definition: 'Step explained by an expert.' }
      answer = { reason: '依据测试补充生成可复检的修订。', operations: [operation], witnesses: [id], remaining: '' }
    } else if (data.messages[0].content.includes?.('图6-1 的29类语义模板')) {
      const values = JSON.parse(last)
      assert.equal(Object.keys(values.templates).length, 29)
      const excerpt = Object.keys(values.inputs)[0]
      answer = { coverage: {
        S08: { statements: [{ text: '可复核的测试陈述', excerpt, questions: ['Q1'] }] },
        S29: { statements: [{ text: '没有出处的陈述', excerpt: 'E999999' }] },
      }, goals: [{ question: 'Q1', expected: '测试验收场景', excerpt }] }
    } else if (prompt.includes('entities_1')) {
      seenModelCalls.add('ontogpt')
      answer = { entities_1: 'D1' }
    } else if (prompt.includes('exact name of this instance')) {
      answer = { name: 'D1' }
    } else if (prompt.includes('"ontology_id"') && prompt.includes('"title"') && prompt.includes('"description"')) {
      answer = { ontology_id: 'ocap', title: 'OCAP', description: 'Fault diagnostics steps.' }
    }
    if (prompt.includes('"proposals"')) answer = { proposals: [{ kind: 'class', local_name: 'Step', label: 'Step', definition: 'A diagnostic step.', justification: 'Diagnostic steps are reusable.' }] }
    if (prompt.includes('FreshOntologyRenderReport')) { answer = { graph: triples }; seenModelCalls.add('ontocast') }
    if (prompt.includes('"semantic_graph"')) answer = { semantic_graph: `
      <urn:fixture:D1> a ${step}; <urn:review:hasNextStep> <urn:fixture:D2> .
      <urn:fixture:D2> a ${step}; <urn:review:hasNextStep> <urn:fixture:D3> .
      <urn:fixture:D3> a ${step}; <urn:review:hasNextStep> <urn:fixture:D4> .
      <urn:fixture:D4> a ${step} .
    ` }
    if (prompt.includes('"insert_graph"')) answer = { insert_graph: triples }
    const content = typeof answer === 'string' ? answer : JSON.stringify(answer)
    const common = { id: 'fixture', model: 'fixture', created: 1 }
    if (data.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [delta, finish_reason] of [[{ role: 'assistant', content }, null], [{}, 'stop']]) {
        response.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
      }
      response.end('data: [DONE]\n\n')
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ ...common, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }))
    }
  } catch { response.writeHead(400).end() }
}).listen(0, '127.0.0.1')
await once(model, 'listening')
const env = { ...process.env, DSH_HOME: join(temp, 'dsh'), DSH_TELEMETRY_DISABLED: '1' }
for (const name of ['DEEPSEEK_API_KEY', 'SMART_ONTOLOGY_MODEL_URL', 'SMART_ONTOLOGY_MODEL_NAME', 'SMART_ONTOLOGY_MODEL_KEY']) delete env[name]
const server = spawn(process.execPath, ['node_modules/@deepseek-ai/dsh/lib/bin.js', 'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
  env,
})
let output = ''
let browser
const messages = []
server.stderr.on('data', b => { output += b })
server.stdout.on('data', b => { output += b })
try {
  const url = await new Promise((resolve, reject) => {
    const tick = () => {
      const match = output.match(/dsh web: (https?:\/\/[^\s]+)/)
      if (match) resolve(match[1])
    }
    const timer = setTimeout(() => reject(new Error('DSH did not announce readiness')), 18000)
    timer.unref()
    server.stdout.on('data', tick)
    server.once('exit', code => reject(new Error(`DSH exited ${code}`)))
  })
  browser = await chromium.launch({ executablePath: process.env.SMART_ONTOLOGY_CHROME, headless: true })
  const page = await browser.newPage({ viewport: { width: 1380, height: 950 }, locale: 'en-US' })
  page.setDefaultTimeout(12000)
  page.on('console', message => { if (message.type() === 'error') messages.push(message.text()) })
  page.on('response', response => { if (response.status() === 404) messages.push(new URL(response.url()).pathname) })
  page.on('pageerror', error => messages.push(error.message))
  const origin = new URL(url).origin
  const unauthorized = await fetch(`${origin}/api/smart-ontology`)
  assert.equal(unauthorized.status, 401)
  await page.goto(url)
  const welcome = page.getByRole('button', { name: /Continue|继续/, exact: true })
  await welcome.click({ timeout: 8000 }).catch(() => {})
  await page.getByRole('button', { name: /Settings|设置/, exact: true }).click()
  assert.equal(await page.getByRole('button', { name: /Log in with DeepSeek|Sign in to DeepSeek|Configure later/i }).count(), 0)
  await page.getByText('Models', { exact: true }).first().click()
  await page.getByRole('button', { name: 'Add model provider', exact: true }).click()
  await page.getByText('Custom model API', { exact: true }).first().click()
  await page.getByLabel('Provider ID', { exact: true }).fill(providerId)
  await page.getByPlaceholder('https://gateway.example/v1', { exact: true }).fill(`http://127.0.0.1:${model.address().port}/v1`)
  await page.getByLabel('API protocol', { exact: true }).selectOption('openai-completions')
  await page.getByLabel('API key', { exact: true }).last().fill(apiKey)
  await page.getByRole('button', { name: 'Add model', exact: true }).click()
  await page.getByRole('textbox', { name: 'Model ID 1', exact: true }).fill('fixture')
  await page.getByRole('button', { name: 'Create provider', exact: true }).click()
  await page.getByRole('button', { name: `Edit ${providerId}`, exact: true }).waitFor()
  assert.ok(!readFileSync(join(temp, 'dsh/profiles/web/cordis.patch.yml'), 'utf8').includes(apiKey))
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: /^Select model/ }).click()
  await page.getByRole('menuitemradio', { name: 'fixture', exact: true }).click()
  const editor = page.locator('[contenteditable="true"]').first()
  await editor.fill('Check the configured model connection')
  await editor.press('Enter')
  await page.getByText('Shared model connection verified', { exact: true }).first().waitFor()
  assert.ok(seenModelCalls.has('chat'))
  const publicModel = await page.evaluate(async () => (await fetch('/api/smart-ontology?session=model-probe')).json())
  assert.deepEqual(publicModel.model, { ready: true, source: 'dsh', provider: providerId, model: 'fixture' })
  assert.ok(!JSON.stringify(publicModel).includes(apiKey))
  console.log('Verified account-free startup and a DSH chat using the API configured in the browser.')
  await page.locator('button.so-header-button').click()
  await page.getByLabel('案例名称', { exact: true }).fill('本机试验 · 晶圆 OCAP')
  await page.getByLabel('业务问题', { exact: true }).fill('异常是否与晶圆有关，以及下一步是什么？')
  await page.getByRole('button', { name: '建立案例', exact: true }).click()
  await page.getByRole('heading', { name: '本机试验 · 晶圆 OCAP' }).waitFor()
  await page.getByRole('button', { name: '确认问题', exact: true }).click()
  const materialSession = await page.evaluate(async () => (await (await fetch('/api/smart-ontology')).json()).cases[0].lastSession)
  const readMaterialsCase = () => page.evaluate(async session =>
    (await (await fetch('/api/smart-ontology?session=' + session)).json()).case, materialSession)
  const localFiles = [{ name: '操作指南.txt', mimeType: 'text/plain', buffer: Buffer.from('Wafer test operating guide.') },
    { name: '检查项.md', mimeType: 'text/markdown', buffer: Buffer.from('## Inspection checklist') }]
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: '批量上传本地文档' }).click()])
  assert.equal(chooser.isMultiple(), true)
  await chooser.setFiles(localFiles)
  await page.getByText('待确认的 2 份本地文档').waitFor()
  assert.equal((await readMaterialsCase()).materials.length, 0)
  await page.getByRole('button', { name: '确认批量纳入' }).click()
  await page.getByText('已纳入 2 份材料。').waitFor()
  for (const file of localFiles) assert.equal(await page.getByRole('checkbox', { name: `选用 ${file.name}`, exact: true }).isChecked(), false)
  const postMaterials = files => page.evaluate(async ({ session, files }) => {
    const form = new FormData()
    for (const [name, content] of files) form.append('files', new File([content], name))
    const response = await fetch('/api/smart-ontology/materials?session=' + session, { method: 'POST', body: form })
    return { status: response.status, body: await response.json() }
  }, { session: materialSession, files })
  const repeated = await postMaterials([['操作指南.txt', 'Wafer test operating guide.'], ['检查项.md', '## Inspection checklist']])
  assert.equal(repeated.status, 200)
  assert.ok(repeated.body.files.every(file => file.status === 'already_included'))
  const bad = await postMaterials([['这份也应回滚.txt', 'material'], ['错误文档.pdf', 'plain text']])
  assert.equal(bad.status, 422)
  assert.equal((await postMaterials([['错误图片.png', 'plain text']])).status, 422)
  assert.equal((await readMaterialsCase()).materials.length, 2)
  const attachmentTool = (action, args) => page.evaluate(async payload => {
    const response = await fetch('/api/test-case-attachments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload) })
    return { status: response.status, body: await response.json() }
  }, { id: materialSession, action, args })
  const seeded = await attachmentTool('seed')
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body))
  const [first, second, excluded] = seeded.body.attachments
  assert.equal(excluded.name, '本轮暂不纳入.txt')
  const crossSession = await attachmentTool('include', { attachmentIds: [first.id, 'not-in-this-session'] })
  assert.equal(crossSession.status, 404)
  assert.equal((await readMaterialsCase()).materials.length, 2)
  const attached = await attachmentTool('include', { attachmentIds: [first.id, second.id] })
  assert.equal(attached.status, 200, JSON.stringify(attached.body))
  assert.equal(attached.body.files.filter(file => file.status === 'added').length, 2)
  assert.deepEqual((await attachmentTool('list')).body.attachments.map(file => file.included), [true, true, false])
  await page.getByRole('checkbox', { name: '选用 操作指南.txt' }).check()
  await page.getByRole('checkbox', { name: '选用 维护记录.txt' }).check()
  await page.getByRole('button', { name: '确认本次输入', exact: true }).click()
  const materialCase = await readMaterialsCase()
  assert.deepEqual(materialCase.materials.filter(file => materialCase.input.materials.includes(file.id)).map(file => file.name), ['操作指南.txt', '维护记录.txt'])
  await page.getByRole('button', { name: '查看材料解析', exact: true }).click()
  await page.getByText('2 处文本 · 0 处待核对', { exact: true }).waitFor()
  await page.getByText('识别文字与原件位置', { exact: true }).click()
  await page.locator('summary').filter({ hasText: '操作指南.txt，第 1 段' }).click()
  await page.getByText('Wafer test operating guide.', { exact: true }).waitFor()
  await page.getByRole('checkbox', { name: '选用 操作指南.txt' }).uncheck()
  await page.getByRole('checkbox', { name: '选用 维护记录.txt' }).uncheck()
  console.log('Verified browser batch uploads, retry deduplication, atomic validation, DSH attachment tools and independent input selection.')
  assert.equal(await page.getByRole('button', { name: '纳入公开 OCAP 样例', exact: true }).count(), 0)
  const removedAction = await page.evaluate(async session => (await fetch('/api/smart-ontology', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, action: 'include-fixture' }),
  })).status, materialSession)
  assert.equal(removedAction, 400)
  const procedureName = '异常处置规程.txt'
  const procedure = (await postMaterials([[procedureName, 'After an abnormal wafer probe result, record the observed condition. '
    + 'If the result is wafer-related, notify the responsible engineer. Otherwise check the probe contact condition.']])).body.files[0]
  await page.getByRole('checkbox', { name: `选用 ${procedureName}`, exact: true }).check()
  await page.getByRole('button', { name: '确认本次输入', exact: true }).click()
  await page.getByText('已确认生成输入', { exact: false }).waitFor()
  const sideFlow = page.locator('.so-case-panel').getByRole('tablist', { name: '本体构建流程' })
  const sideTab = name => sideFlow.getByRole('tab', { name, exact: true })
  assert.deepEqual(await sideFlow.getByRole('tab').allTextContents(),
    ['问题与材料', '本体运行', 'Schema 审阅', '语义覆盖与质量', '实例抽取', '诊断与验收'])
  assert.equal(await sideFlow.evaluate(element => {
    const edges = element.getBoundingClientRect()
    const bounds = [...element.querySelectorAll('[role="tab"]')].map(tab => tab.getBoundingClientRect())
    return new Set(bounds.map(rect => rect.top)).size === 2 && bounds.every(rect => rect.right <= edges.right)
  }), true)
  await sideTab('问题与材料').and(page.locator('button:enabled')).waitFor()
  await sideTab('问题与材料').press('ArrowRight')
  await sideTab('本体运行').and(page.locator('[aria-selected="true"]')).waitFor()
  assert.equal(await page.getByRole('heading', { name: '案例材料', exact: true }).isVisible(), false)
  assert.equal(await page.getByRole('combobox', { name: '候选生成引擎' }).inputValue(), 'ontocast')
  await page.getByRole('button', { name: '生成候选 Schema', exact: true }).click()
  await page.getByText('已完成', { exact: false }).last().waitFor({ timeout: 90000 })
  await page.getByRole('button', { name: '全宽审阅', exact: true }).click()
  await page.getByRole('heading', { name: '案例审阅', exact: true }).waitFor()
  const reviewPage = page.locator('.so-review-page')
  const reviewTab = name => reviewPage.getByRole('tablist', { name: '本体构建流程' }).getByRole('tab', { name, exact: true })
  await reviewPage.getByRole('heading', { name: '比较 Schema 运行', exact: true }).waitFor()
  await reviewTab('Schema 审阅').click()
  assert.equal(await reviewPage.locator('iframe').count(), 0)
  await page.locator('svg.so-graph[data-layout="automatic"][data-layout-direction="RIGHT"] .node').first().waitFor()
  await reviewTab('语义覆盖与质量').click()
  assert.equal(await page.locator('svg.so-graph').isVisible(), false)
  const quality = page.getByRole('region', { name: 'Schema 质量报告' })
  await quality.getByRole('button', { name: '质量评估' }).click()
  await quality.getByRole('status').getByText(/29 项中 .*1 项有原文引文/).waitFor()
  assert.equal(await quality.locator('.so-quality-item h3').count(), 29)
  await quality.getByText(/业务分层约束 ·/).click()
  await quality.getByText('可复核的测试陈述').waitFor()
  const procedureLink = quality.getByRole('link', { name: `${procedureName}，第 1 段` }).first()
  assert.equal(new URL(await procedureLink.getAttribute('href'), origin).searchParams.get('material'), procedure.materialId)
  assert.equal(await quality.getByText('没有出处的陈述').count(), 0)
  await quality.getByText('Q1 · 测试验收场景').waitFor()
  const qualitySession = await page.evaluate(async () => (await (await fetch('/api/smart-ontology')).json()).cases[0].lastSession)
  const readQuality = () => page.evaluate(async session => {
    const body = await (await fetch(`/api/smart-ontology?session=${session}&review=1`)).json()
    return body.case.schemaQuality
  }, qualitySession)
  const report = await readQuality()
  assert.equal(report.templates.at(-1).id, 'S29')
  assert.equal(report.goal.status, 'pending')
  const conversationReport = await page.evaluate(async session =>
    (await fetch(`/api/test-schema-quality-tool?session=${session}`)).json(), qualitySession)
  assert.deepEqual(conversationReport, report)
  await quality.getByRole('button', { name: '质量评估' }).click()
  assert.deepEqual(await readQuality(), report)
  console.log('Verified identical 29-template reports from the quality button and registered DSH chat tool, including source links.')
  const item = code => quality.locator('.so-quality-item').filter({ has: page.getByRole('heading', { name: new RegExp(`^${code} `) }) })
  for (const code of ['S02', 'S08']) {
    const entry = item(code)
    await entry.getByText('补充信息与修订', { exact: true }).click()
    await entry.getByRole('textbox', { name: `${code} 补充说明` }).fill(`保存测试补充 ${code}`)
    await entry.getByRole('button', { name: '保存补充' }).click()
    await entry.locator('.so-quality-note').getByText(`保存测试补充 ${code}`, { exact: true }).waitFor()
    await entry.getByRole('button', { name: '生成 AI 修订建议' }).click()
    await entry.getByRole('button', { name: '采纳此建议' }).waitFor()
  }
  await item('S02').getByRole('button', { name: '采纳此建议' }).click()
  await item('S02').getByText('修订已通过结构复检', { exact: true }).waitFor()
  assert.equal((await readQuality()).recheck.action, 'apply')
  await quality.getByRole('button', { name: '撤销上次质量修订' }).click()
  await quality.getByText('已撤销并复检', { exact: true }).waitFor()
  assert.equal((await readQuality()).templates.find(entry => entry.id === 'S02').status, 'pending')
  for (const code of ['S02', 'S08']) await item(code).getByRole('checkbox', { name: '加入批量采纳' }).check()
  await quality.getByRole('button', { name: '批量采纳（2）' }).click()
  for (const code of ['S02', 'S08']) await item(code).getByText('修订已通过结构复检', { exact: true }).waitFor()
  const revised = await readQuality()
  assert.equal(revised.recheck.proposals.length, 2)
  assert.ok(revised.summary.pending > 0)
  assert.deepEqual(await page.evaluate(async session =>
    (await fetch(`/api/test-schema-quality-tool?session=${session}`)).json(), qualitySession), revised)
  await quality.getByRole('button', { name: '撤销上次质量修订' }).click()
  await quality.getByText('已撤销并复检', { exact: true }).waitFor()
  for (const code of ['S02', 'S08']) assert.equal((await readQuality()).templates.find(entry => entry.id === code).refined, false)
  console.log('Verified expert supplements, AI previews, single and batch adoption, deterministic rechecks and undo.')
  await reviewTab('Schema 审阅').click()
  await page.getByText('编辑 Turtle 草稿', { exact: true }).click()
  const turtle = page.getByRole('textbox', { name: 'Turtle 草稿' })
  const originalTurtle = await turtle.inputValue()
  await turtle.fill(`${originalTurtle}
    @prefix review: <urn:review:> .
    @prefix owl: <http://www.w3.org/2002/07/owl#> .
    @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
    @prefix schema: <https://schema.org/> .
    @prefix wb: <urn:workbench:annotation:> .
    @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
    review:Wafer a owl:Class ; rdfs:label "Wafer" ; rdfs:subClassOf <https://workbench.invalid/ontology/ocap#Step> .
    review:SampleWafer a owl:Class ; rdfs:label "Sample Wafer" ; rdfs:subClassOf review:Wafer .
    review:Prober a owl:Class ; rdfs:label "Prober" .
    review:Station a owl:Class ; rdfs:label "Test Station" ; rdfs:subClassOf review:Prober .
    review:Variant a owl:Class ; rdfs:label "Station Model" ; rdfs:subClassOf review:Station .
    review:Unrelated a owl:Class ; rdfs:label "Unrelated Class" .
    review:checks a owl:ObjectProperty ; rdfs:label "checks" ;
      schema:domainIncludes <https://workbench.invalid/ontology/ocap#Step> ;
      schema:rangeIncludes review:Wafer ; wb:domainState "pending" .
    review:testedAt a owl:ObjectProperty ; rdfs:label "tested at" ;
      schema:domainIncludes review:Wafer ; schema:rangeIncludes review:Prober .
    review:count a owl:DatatypeProperty ; rdfs:label "count" ; rdfs:domain review:Wafer ; rdfs:range xsd:integer .
  `)
  await page.getByRole('button', { name: '保存修改', exact: true }).click()
  const graph = page.locator('svg.so-graph')
  const wafer = graph.getByRole('button', { name: 'Wafer', exact: true })
  await wafer.locator('circle').waitFor()
  assert.equal(await readQuality(), null)
  const subclass = graph.locator('.so-graph-edge.subclass[data-from="urn:review:Wafer"][marker-end]')
  const relation = graph.locator('.so-graph-edge.relation[data-to="urn:review:Wafer"][marker-end]')
  await subclass.waitFor({ state: 'attached' })
  await relation.waitFor({ state: 'attached' })
  assert.equal(await subclass.getAttribute('data-to'), 'https://workbench.invalid/ontology/ocap#Step')
  assert.notEqual(await subclass.evaluate(edge => getComputedStyle(edge).strokeDasharray), 'none')
  assert.equal(await relation.evaluate(edge => getComputedStyle(edge).strokeDasharray), 'none')
  assert.match(await relation.getAttribute('d'), / L/)
  const layout = page.getByRole('combobox', { name: '布局方式', exact: true })
  await layout.selectOption('DOWN')
  await page.locator('svg.so-graph[data-layout-direction="DOWN"] .node').first().waitFor()
  await layout.selectOption('manual')
  await page.locator('svg.so-graph[data-layout="manual"] .node').first().waitFor()
  await page.getByRole('button', { name: '自动整理', exact: true }).click()
  await page.locator('svg.so-graph[data-layout-direction="RIGHT"] .node').first().waitFor()
  const focus = page.getByRole('button', { name: '聚焦所选类', exact: true })
  assert.equal(await focus.isDisabled(), true)
  await wafer.getByText('count', { exact: true }).waitFor()
  await wafer.press('Enter')
  const inspector = page.getByRole('complementary', { name: '图谱审阅侧栏' })
  await focus.click()
  await graph.locator('[data-focus-center="true"][aria-label="Wafer"]').waitFor()
  for (const name of ['Step', 'Sample Wafer', 'Prober']) {
    await graph.getByRole('button', { name, exact: true }).waitFor()
  }
  assert.equal(await graph.locator('[data-class-id]').count(), 4)
  const inlineSize = await graph.boundingBox()
  const fullscreenButton = page.getByRole('button', { name: '全屏查看 Schema' })
  const exitFullscreen = page.getByRole('button', { name: '退出全屏' })
  await fullscreenButton.click()
  await exitFullscreen.waitFor()
  await graph.locator('[data-focus-center="true"][aria-label="Wafer"]').waitFor()
  const fullscreenSize = await graph.boundingBox()
  assert.ok(fullscreenSize.width > inlineSize.width && fullscreenSize.height > inlineSize.height)
  await inspector.getByRole('heading', { name: 'Wafer', exact: true }).waitFor()
  await page.getByRole('tab', { name: '关系', exact: true }).click()
  await page.getByRole('group', { name: '关系列表' }).waitFor()
  await page.getByRole('tab', { name: '关系图', exact: true }).click()
  await graph.locator('[data-focus-center="true"][aria-label="Wafer"]').waitFor()
  await exitFullscreen.click()
  await fullscreenButton.waitFor()
  await page.evaluate(() => {
    const request = Element.prototype.requestFullscreen
    Element.prototype.requestFullscreen = function () {
      Element.prototype.requestFullscreen = request
      return Promise.reject(new Error('Fullscreen unavailable in fixture'))
    }
  })
  await fullscreenButton.click()
  await page.locator('.so-schema-workspace[data-fullscreen="viewport"]').waitFor()
  await page.keyboard.press('Escape')
  await fullscreenButton.waitFor()
  await graph.locator('[data-focus-center="true"][aria-label="Wafer"]').waitFor()
  console.log('Verified full-screen Schema, preserved graph focus, tabs, and Escape from the viewport fallback.')
  await page.getByRole('button', { name: '展开下一层', exact: true }).click()
  await graph.getByRole('button', { name: 'Test Station', exact: true }).waitFor()
  assert.equal(await graph.getByRole('button', { name: 'Station Model', exact: true }).count(), 0)
  await page.getByRole('button', { name: '展开下一层', exact: true }).click()
  await graph.getByRole('button', { name: 'Station Model', exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '展开下一层', exact: true }).isDisabled(), true)
  assert.equal(await graph.getByRole('button', { name: 'Unrelated Class', exact: true }).count(), 0)
  await graph.getByRole('button', { name: 'Station Model', exact: true }).press('Enter')
  await inspector.getByRole('heading', { name: 'Station Model', exact: true }).waitFor()
  await graph.locator('[data-focus-center="true"][aria-label="Wafer"]').waitFor()
  await page.getByRole('button', { name: '收起一层', exact: true }).click()
  await graph.getByRole('button', { name: 'Station Model', exact: true }).waitFor({ state: 'detached' })
  await inspector.getByRole('heading', { name: 'Wafer', exact: true }).waitFor()
  await page.getByRole('button', { name: '返回全图', exact: true }).click()
  await graph.getByRole('button', { name: 'Unrelated Class', exact: true }).waitFor()
  assert.equal(await graph.locator('[data-focus-center="true"]').count(), 0)
  await inspector.waitFor({ state: 'detached' })
  await wafer.press('Enter')
  for (const label of ['关系', '属性', '父类', '子类']) await inspector.getByRole('heading', { name: label, exact: true }).waitFor()
  await inspector.getByRole('button', { name: '编辑类', exact: true }).click()
  await inspector.getByRole('textbox', { name: '名称', exact: true }).fill('Reviewed Wafer')
  await inspector.getByRole('button', { name: '保存元素修改' }).click()
  await graph.getByRole('button', { name: 'Reviewed Wafer', exact: true }).waitFor()
  await page.getByRole('button', { name: '撤销上次修改', exact: true }).click()
  await wafer.waitFor()
  await page.getByRole('tab', { name: '类', exact: true }).click()
  await page.getByRole('group', { name: '类列表', exact: true }).getByText('类 · 7', { exact: true }).waitFor()
  await page.getByRole('tab', { name: '关系', exact: true }).click()
  await page.getByRole('group', { name: '关系列表', exact: true }).getByText('关系 · 2', { exact: true }).waitFor()
  await page.getByText('起点类', { exact: true }).waitFor()
  await page.getByText('目标类', { exact: true }).waitFor()
  await page.locator('dd').getByText('待专家确认', { exact: true }).waitFor()
  await page.locator('dd').getByRole('button', { name: 'Wafer', exact: true }).waitFor()
  await page.getByRole('button', { name: '编辑关系', exact: true }).click()
  await page.getByRole('checkbox', { name: '确认当前起点类', exact: true }).check()
  await page.getByRole('button', { name: '保存元素修改' }).click()
  await page.getByRole('button', { name: '编辑关系', exact: true }).waitFor()
  assert.equal(await page.locator('dd').getByText('待专家确认', { exact: true }).count(), 0)
  await page.getByRole('button', { name: '撤销上次修改', exact: true }).click()
  await page.getByRole('tab', { name: '属性', exact: true }).click()
  await page.getByRole('group', { name: '属性列表', exact: true }).getByText('属性 · 1', { exact: true }).waitFor()
  await page.getByText('值的数据类型', { exact: true }).waitFor()
  await page.getByText('xsd:integer', { exact: true }).waitFor()
  await page.getByRole('button', { name: '编辑属性', exact: true }).click()
  await page.getByRole('combobox', { name: '值的数据类型', exact: true }).selectOption('http://www.w3.org/2001/XMLSchema#decimal')
  await page.getByRole('button', { name: '保存元素修改' }).click()
  await page.getByText('xsd:decimal', { exact: true }).waitFor()
  await page.getByRole('button', { name: '撤销上次修改', exact: true }).click()
  await page.getByText('xsd:integer', { exact: true }).waitFor()
  await page.getByText('上次修改 · 9 个元素', { exact: true }).click()
  const changes = page.locator('.so-schema-tools > details').filter({ hasText: '上次修改 · 9 个元素' })
  for (const label of ['类 · 6', '关系 · 2', '属性 · 1']) {
    await changes.getByRole('heading', { name: label, exact: true }).waitFor()
  }
  await page.getByRole('button', { name: '撤销上次修改', exact: true }).click()
  await page.getByRole('tab', { name: '类', exact: true }).click()
  await page.getByRole('group', { name: '类列表', exact: true }).getByText('类 · 1', { exact: true }).waitFor()
  assert.equal(await turtle.inputValue(), originalTurtle)
  await page.getByText('编辑 Turtle 草稿', { exact: true }).click()
  console.log('Verified graph layouts, incremental class focus, full-graph restoration, class inspector, and edits across all three tabs.')
  await reviewTab('语义覆盖与质量').click()
  await quality.getByRole('button', { name: '质量评估' }).click()
  await quality.getByText(/29 项中/).waitFor()
  assert.ok((await readQuality()).summary.pending > 0)
  await reviewTab('Schema 审阅').click()
  await page.getByRole('button', { name: '定稿 Schema', exact: true }).click()
  await page.getByText('1 个已定稿版本').waitFor()
  await page.getByText('最新版本的定稿质量记录', { exact: true }).click()
  await page.getByText(/S02 · 专家已补充信息/).waitFor()
  await page.getByRole('button', { name: '发布最新版本', exact: true }).click()
  await page.getByRole('link', { name: '下载 Turtle' }).waitFor()
  const schema = await page.request.get(new URL(await page.getByRole('link', { name: '下载 Turtle' }).getAttribute('href'), origin).href)
  assert.equal(schema.status(), 200)
  const schemaTtl = await schema.text()
  assert.match(schemaTtl, /versionIRI/)
  assert.match(schemaTtl, /versionInfo "1\.0\.0"/)
  console.log('Verified actual OntoCast 0.9.2 candidate generation and native RDF publication.')
  await page.getByRole('button', { name: '返回对话', exact: true }).click()
  await page.locator('button.so-header-button').waitFor()
  await sideTab('实例抽取').click()
  if (process.env.SMART_ONTOLOGY_ONTOGPT_PYTHON) {
    const extractionEngine = page.getByRole('combobox', { name: '实例抽取引擎' })
    assert.equal(await extractionEngine.inputValue(), 'ontogpt')
    await extractionEngine.selectOption('ontocast')
  }
  await page.getByRole('button', { name: '抽取实例', exact: true }).click()
  for (let i = 0; ; i++) {
    const outcome = await page.evaluate(async () => {
      const cases = (await (await fetch('/api/smart-ontology')).json()).cases
      const workspace = (await (await fetch(`/api/smart-ontology?session=${cases[0].lastSession}`)).json()).case
      return workspace.runs.find(run => run.mode === 'facts')
    })
    if (outcome?.status === 'succeeded') break
    if (outcome?.status === 'failed' || i > 50) throw new Error(`Extraction didn't succeed: ${JSON.stringify(outcome)}`)
    await new Promise(resolve => setTimeout(resolve, 1200))
  }
  const control = await page.evaluate(async () => (await (await fetch('/api/smart-ontology')).json()).cases[0])
  const cmd = fields => page.evaluate(async ({ fields, session }) => {
    const response = await fetch('/api/smart-ontology', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, ...fields }) })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error)
    return body
  }, { fields, session: control.lastSession })
  const state = await page.evaluate(async session => (await (await fetch(`/api/smart-ontology?session=${session}&review=1`)).json()).case, control.lastSession)
  const facts = state.runs.find(run => run.mode === 'facts')
  assert.ok(facts.result.facts.length)
  const instanceClass = 'https://workbench.invalid/ontology/ocap#Step'
  const instanceIndex = facts.result.facts.findIndex(fact => fact.row[0] === '<urn:fixture:D1>' && fact.row[2] === `<${instanceClass}>`)
  assert.ok(instanceIndex >= 0)
  assert.ok(state.schemas.find(item => item.id === facts.schemaId).elements.some(item => item.id === instanceClass))
  await cmd({ action: 'review-facts', kind: 'observation', note: 'review seed', runId: facts.id, indices: [instanceIndex], evidence: [facts.result.anchors[0].id] })
  await page.getByRole('button', { name: '打开实例审阅', exact: true }).click()
  const instanceGraph = reviewPage.locator('svg[aria-label="实例关系图"]')
  const instance = id => instanceGraph.locator(`[data-node-id="instance:urn:fixture:${id}"][data-shape="instance"]`)
  const instanceNode = instance('D1')
  const focusedInstance = id => instanceGraph.locator(`[data-node-id="instance:urn:fixture:${id}"][data-focus-center="true"]`)
  await instanceGraph.locator(`[data-node-id="class:${instanceClass}"][data-shape="circle"]:not(.reference) circle`).waitFor()
  await instanceNode.locator('rect').waitFor()
  const membership = instanceGraph.locator(`path.instance-of[data-from="instance:urn:fixture:D1"][data-to="class:${instanceClass}"][marker-end]`)
  await membership.waitFor({ state: 'attached' })
  assert.match(await membership.getAttribute('d'), /^M.+ L/)
  await reviewPage.getByText('实例总览', { exact: true }).waitFor()
  assert.equal(await instance('D2').count(), 0)
  await instanceNode.press('Enter')
  await focusedInstance('D1').waitFor()
  await instance('D2').locator('rect').click()
  await focusedInstance('D2').waitFor()
  await instance('D3').waitFor()
  assert.equal(await instance('D4').count(), 0)
  await instance('D3').press('Enter')
  await focusedInstance('D3').waitFor()
  await instance('D4').waitFor()
  assert.equal(await instanceNode.count(), 0)
  await reviewPage.getByRole('button', { name: '返回上一层', exact: true }).click()
  await focusedInstance('D2').waitFor()
  await reviewPage.getByRole('button', { name: '返回实例总览', exact: true }).click()
  await instanceNode.waitFor()
  assert.equal(await instance('D2').count(), 0)
  const search = reviewPage.getByRole('searchbox', { name: '查找实例' })
  await search.fill('D4')
  await instance('D4').waitFor()
  await search.clear()
  await instanceNode.press('Enter')
  await focusedInstance('D1').waitFor()
  const instanceDetails = page.getByRole('complementary', { name: '实例图详情' })
  await instanceDetails.getByRole('heading', { name: '所属类' }).waitFor()
  await instanceDetails.getByText('已确认观测', { exact: true }).waitFor()
  await instanceDetails.getByText(/原文证据 · \d+ 处/).first().click()
  await instanceDetails.getByRole('link').first().waitFor()
  await instanceDetails.getByRole('listitem').filter({ hasText: '已确认观测' }).getByRole('button', { name: '审阅此条 RDF' }).click()
  await reviewPage.getByRole('button', { name: '确认观测', exact: true }).waitFor()
  await reviewPage.getByRole('button', { name: '仅实例', exact: true }).click()
  await instanceNode.waitFor()
  assert.equal(await membership.count(), 0)
  await reviewPage.getByRole('button', { name: 'Schema + 实例', exact: true }).click()
  await reviewPage.getByRole('button', { name: '返回上一层', exact: true }).click()
  await reviewPage.getByRole('combobox', { name: '所属类', exact: true }).selectOption(instanceClass)
  await membership.waitFor({ state: 'attached' })
  await reviewPage.getByRole('button', { name: '全屏查看实例' }).click()
  await reviewPage.locator('.so-instance-workspace[data-fullscreen]').waitFor()
  await reviewPage.getByRole('button', { name: '退出全屏', exact: true }).click()
  await reviewPage.locator('.so-instance-workspace[data-fullscreen]').waitFor({ state: 'detached' })
  await reviewPage.getByRole('button', { name: '返回对话', exact: true }).click()
  console.log('Verified top-level instances, three focus levels and return actions, graph search, source evidence, RDF review, and fullscreen.')
  const material = procedure.materialId
  assert.ok(state.materials.some(item => item.id === material))
  await cmd({ action: 'approve-flow', flow: { material, start: 'wafer', nodes: [
    { id: 'wafer', title: '异常是否与晶圆有关？', field: 'waferRelated', edges: [
      { equals: true, label: '是', to: 'notify', locator: '异常处置规程，第 1 段' }, { equals: false, label: '否', to: 'check', locator: '异常处置规程，第 1 段' }] },
    { id: 'notify', title: '通知晶圆厂工程师', edges: [] }, { id: 'check', title: '检查探针接触条件', edges: [] },
  ] } })
  await cmd({ action: 'approve-card', question: '能否沿正确分支并返回依据？', criteria: '路径与原文一致\n缺少判定时报告缺口' })
  for (const [inputs, node] of [[{ waferRelated: true }, 'notify'], [{ waferRelated: false }, 'check'], [{}, 'wafer']]) {
    const diagnosed = (await cmd({ action: 'diagnose', inputs, synthetic: true, runId: facts.id })).diagnoses.at(-1)
    assert.equal(diagnosed.ai.node, node, JSON.stringify(diagnosed.ai))
    assert.deepEqual(diagnosed.model, { source: 'dsh', provider: providerId, model: 'fixture' })
    assert.equal(diagnosed.rule.node, node)
    assert.equal(diagnosed.difference, null)
    await cmd({ action: 'sign', decision: 'pass', diagnosisId: diagnosed.id, reason: 'fixture' })
  }
  console.log('Verified actual OntoCast extraction, fact review, and three AI/rule paths through expert signoff against a deterministic model stub.')
  await cmd({ action: 'start-run', mode: 'ontology', engine: 'second-test' })
  const readReview = () => page.evaluate(async session => (await (await fetch(`/api/smart-ontology?session=${session}&review=1`)).json()).case, control.lastSession)
  let comparisonState
  for (let i = 0; i < 8; i++) {
    comparisonState = await readReview()
    if (comparisonState.runs.some(item => item.engine === 'second-test' && item.status === 'succeeded')) break
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  const leftRun = comparisonState.runs.find(item => item.engine === 'ontocast' && item.mode === 'ontology').id
  const rightRun = comparisonState.runs.find(item => item.engine === 'second-test' && item.status === 'succeeded').id
  const comparison = await cmd({ action: 'compare', leftRun, rightRun })
  assert.equal(comparison.onlyRight[0].id, 'urn:controlled:Step')
  const revision = comparisonState.schemaDraft.revision
  const proposed = (await cmd({ action: 'propose-fusion', leftRun, rightRun, revision })).fusion
  assert.ok(proposed.pairs.length > 0)
  await cmd({ action: 'apply-fusion', fusionId: proposed.id, choices: proposed.pairs.map(() => 'split'), revision })
  const fused = await readReview()
  assert.deepEqual(fused.schemaDraft.fusionSources, [leftRun, rightRun])
  assert.ok(fused.schemaDraft.elements.some(item => item.id === 'urn:controlled:Step'))
  console.log('Verified a separately registered adapter, same-input comparison and reviewed schema fusion.')
  let ontoGPTBatch
  for (const [engine, mode, interpreter] of [
    ['ontogpt', 'facts', process.env.SMART_ONTOLOGY_ONTOGPT_PYTHON],
    ['semantica', 'ontology', process.env.SMART_ONTOLOGY_SEMANTICA_PYTHON],
  ]) {
    if (!interpreter) continue
    const started = await cmd({ action: 'start-run', mode, ...(engine === 'ontogpt' ? {} : { engine }), schemaId: facts.schemaId })
    for (let i = 0; ; i++) {
      const state = await readReview()
      const result = state.runs.find(item => item.id === started.id)
      if (result?.status === 'succeeded') {
        assert.equal(result.modelProvider, providerId)
        if (engine === 'ontogpt') ontoGPTBatch = result.id
        assert.equal(result.engine, engine)
        assert.ok(mode === 'facts' ? result.result.facts.length : result.result.elements.length)
        const diff = await cmd({ action: 'compare', leftRun: mode === 'facts' ? facts.id : leftRun, rightRun: result.id })
        assert.equal(diff.mode, mode)
        console.log(`Verified actual ${engine} adapter independently.`)
        break
      }
      if (result?.status === 'failed' || i > 90) throw new Error(`${engine} did not finish: ${result?.error ?? result?.status}`)
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }
  for (const stage of ['ontocast', 'diagnosis', ...(process.env.SMART_ONTOLOGY_ONTOGPT_PYTHON ? ['ontogpt'] : []),
    ...(process.env.SMART_ONTOLOGY_SEMANTICA_PYTHON ? ['semantica'] : [])]) assert.ok(seenModelCalls.has(stage), stage)
  await page.getByRole('button', { name: '比较实例运行', exact: true }).click()
  await reviewPage.getByRole('heading', { name: '比较实例运行', exact: true }).waitFor()
  assert.equal(await reviewPage.getByRole('heading', { name: '比较 Schema 运行', exact: true }).isVisible(), false)
  if (ontoGPTBatch) {
    await reviewPage.getByRole('combobox', { name: '左侧运行' }).selectOption(facts.id)
    const rightOptions = await reviewPage.getByRole('combobox', { name: '右侧运行' }).locator('option').evaluateAll(items => items.map(item => item.value))
    assert.deepEqual(rightOptions, ['', ontoGPTBatch])
    await reviewPage.getByRole('combobox', { name: '右侧运行' }).selectOption(ontoGPTBatch)
    await reviewPage.getByRole('button', { name: '比较', exact: true }).click()
    await reviewPage.getByText('右侧独有', { exact: true }).waitFor()
    assert.equal(await reviewPage.getByRole('button', { name: '让 AI 起草融合' }).isVisible(), false)
  }
  await reviewTab('本体运行').click()
  await reviewPage.getByRole('heading', { name: '比较 Schema 运行', exact: true }).waitFor()
  assert.equal(await reviewPage.getByRole('heading', { name: '比较实例运行', exact: true }).isVisible(), false)
  await reviewPage.getByRole('combobox', { name: '左侧运行' }).selectOption(leftRun)
  await reviewPage.getByRole('combobox', { name: '右侧运行' }).selectOption(rightRun)
  await reviewPage.getByRole('button', { name: '比较', exact: true }).click()
  await reviewPage.getByText(/Step — A unit of test equipment/).waitFor()
  await reviewPage.getByRole('button', { name: '让 AI 起草融合' }).waitFor()
  await reviewTab('诊断与验收').click()
  await reviewPage.getByText('已验收 · fixture', { exact: true }).waitFor()
  console.log('Verified six workflow tabs, focused stage content and stage-specific Schema/instance comparisons.')
  await page.locator('button').filter({ has: page.locator('.so-sidebar-icon') }).click()
  const catalog = page.locator('.so-page').filter({ has: page.locator('.so-case-list') })
  await catalog.getByRole('button', { name: '新建案例', exact: true }).waitFor()
  await catalog.getByRole('button', { name: '在此案例新建对话', exact: true }).waitFor()
  for (const width of [1380, 520]) {
    await page.setViewportSize({ width, height: 950 })
    const layout = await catalog.evaluate(async panel => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const transitions = document.getAnimations().filter(animation =>
        animation instanceof CSSTransition && animation.effect?.target?.contains(panel))
      await Promise.allSettled(transitions.map(transition => transition.finished))
      const bounds = panel.getBoundingClientRect()
      const left = Math.max(bounds.left, 0)
      const right = Math.min(bounds.right, document.documentElement.clientWidth)
      const containers = []
      for (let ancestor = panel; ancestor && containers.length < 5; ancestor = ancestor.parentElement) {
        const box = ancestor.getBoundingClientRect()
        containers.push({ className: ancestor.className, left: box.left, right: box.right })
      }
      return { overflow: panel.scrollWidth - panel.clientWidth, containers,
        clipped: [...panel.querySelectorAll('header button, .so-case-list button')]
          .filter(button => button.getClientRects().length > 0)
          .flatMap(button => {
            const box = button.getBoundingClientRect()
            return box.left < left - 1 || box.right > right + 1 ? [{ text: button.textContent, left: box.left, right: box.right }] : []
          }) }
    })
    assert.ok(layout.overflow <= 1, `Case list has horizontal overflow at ${width}px`)
    assert.deepEqual(layout.clipped, [], `Case actions are clipped at ${width}px (${JSON.stringify(layout.containers)})`)
  }
  await page.setViewportSize({ width: 1380, height: 950 })
  console.log('Verified case list and all actions fit at desktop and narrow widths.')
  await catalog.getByRole('button', { name: '在此案例新建对话', exact: true }).click()
  await page.getByRole('heading', { name: '本机试验 · 晶圆 OCAP' }).waitFor()
  const readCases = async () => (await page.evaluate(async () => (await fetch('/api/smart-ontology')).json())).cases
  const [oldCase] = await readCases()
  assert.equal(oldCase.sessions.length, 2)
  assert.equal(oldCase.lastSession, oldCase.sessions[1])
  await page.locator('.so-case-panel').getByRole('button', { name: '新建案例', exact: true }).click()
  const titleField = page.getByRole('textbox', { name: '案例名称', exact: true })
  await titleField.waitFor()
  assert.equal(await titleField.inputValue(), '')
  assert.deepEqual(await readCases(), [oldCase])
  await page.locator('button').filter({ has: page.locator('.so-sidebar-icon') }).click()
  await catalog.getByRole('button', { name: '新建案例', exact: true }).click()
  await titleField.fill('独立案例 · 无需先发送消息')
  await page.getByRole('button', { name: '建立案例', exact: true }).click()
  await page.getByRole('heading', { name: '独立案例 · 无需先发送消息', exact: true }).waitFor()
  const finalCases = await readCases()
  assert.equal(finalCases.length, 2)
  assert.deepEqual(finalCases.find(item => item.id === oldCase.id), oldCase)
  const nextCase = finalCases.find(item => item.id !== oldCase.id)
  assert.equal(nextCase.sessions.length, 1)
  assert.ok(!oldCase.sessions.includes(nextCase.lastSession))
  console.log('Verified both new-case entries open an unlinked DSH conversation and creation leaves the existing case intact.')
  const invoke = async fields => {
    const result = await page.evaluate(async ({ session, fields }) => {
      const response = await fetch('/api/smart-ontology', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, ...fields }) })
      return { ok: response.ok, status: response.status, body: await response.json() }
    }, { session: nextCase.lastSession, fields })
    if (!result.ok) throw Error(`${fields.action}: ${result.status} ${result.body.error}`)
    return result.body
  }
  const maintenance = onePagePdf('Check operating pressure during equipment maintenance. Hold the equipment below 5. '
    + 'Resume at or above 5. Each inspection requires review. MEMORY_PRIVATE_CITATION.')
  const uploaded = await page.evaluate(async ({ session, maintenance }) => {
    const form = new FormData()
    form.append('files', new File([Uint8Array.from(maintenance)], '设备维护规程.pdf', { type: 'application/pdf' }))
    return await (await fetch(`/api/smart-ontology/materials?session=${session}`, { method: 'POST', body: form })).json()
  }, { session: nextCase.lastSession, maintenance: [...maintenance] })
  const maintenanceQuestion = '哪些设备检查需要复核？'
  await invoke({ action: 'confirm-questions', questions: maintenanceQuestion })
  await invoke({ action: 'confirm-input', materials: [uploaded.files[0].materialId] })
  const maintenanceDraft = await invoke({ action: 'edit-schema', format: 'turtle', ttl: `@prefix owl: <http://www.w3.org/2002/07/owl#> .
    <${instanceClass}> a owl:Class . <urn:maintenance:ReviewRequired> a owl:Class .` })
  const maintenanceSchema = (await invoke({ action: 'confirm-schema', revision: maintenanceDraft.schemaDraft.revision })).schemas.at(-1)
  const maintenanceRun = await invoke({ action: 'start-run', engine: 'ontocast', mode: 'facts', schemaId: maintenanceSchema.id })
  const readMaintenance = async () => await page.evaluate(async session => (await (await fetch(
    `/api/smart-ontology?session=${session}&review=1`)).json()).case, nextCase.lastSession)
  let extracted
  for (let attempt = 0; attempt < 90; attempt++) {
    extracted = (await readMaintenance()).runs.find(item => item.id === maintenanceRun.id)
    if (extracted.status === 'succeeded') break
    if (extracted.status === 'failed') throw Error(extracted.error)
    await new Promise(resolve => setTimeout(resolve, 750))
  }
  const inspected = extracted.result.facts.findIndex(item => item.row[0] === '<urn:fixture:D1>' && item.row[2] === `<${instanceClass}>`)
  assert.ok(inspected >= 0)
  await invoke({ action: 'review-facts', runId: extracted.id, indices: [inspected], kind: 'observation',
    evidence: [extracted.result.anchors[0].id], note: 'synthetic maintenance fixture' })
  await page.getByRole('button', { name: '全宽审阅', exact: true }).click()
  await reviewTab('诊断与验收').click()
  await reviewPage.getByText('流程与对照规则', { exact: true }).click()
  assert.equal(await reviewPage.getByText('载入图 7 分支草稿', { exact: true }).count(), 0)
  await reviewPage.getByRole('button', { name: '从已确认材料起草流程' }).click()
  const workflowGraph = reviewPage.locator('svg[aria-label="业务流程图"]')
  await workflowGraph.getByRole('button', { name: '流程节点 检查运行压力' }).press('Enter')
  await reviewPage.getByRole('complementary', { name: '流程节点详情' }).getByText('pressure < 5', { exact: true }).waitFor()
  const flowEvidence = reviewPage.getByRole('complementary', { name: '流程节点详情' }).getByRole('link', { name: '设备维护规程.pdf，第 1 页' }).first()
  assert.match(await flowEvidence.getAttribute('href'), /#page=1$/)
  await reviewPage.getByRole('button', { name: '确认流程并生成规则' }).click()
  await reviewPage.getByRole('combobox', { name: '已审阅流程' }).waitFor()
  const maintenanceFlow = (await readMaintenance()).flows[0]
  assert.equal(maintenanceFlow.sources[0].materialId, uploaded.files[0].materialId)
  assert.equal(maintenanceFlow.nodes.inspect.edges[1].conditions[0].op, 'ge')
  await reviewTab('Schema 审阅').click()
  await reviewPage.getByText('规则、查询模板与术语表', { exact: true }).click()
  const assets = reviewPage.locator('.so-asset-review')
  await assets.getByRole('button', { name: '用 AI 起草产物' }).click()
  await assets.getByRole('button', { name: '试跑并验证' }).waitFor()
  const maintenanceType = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>'
  const seed = '<urn:maintenance:fixture>', stepType = `<${instanceClass}>`, reviewType = '<urn:maintenance:ReviewRequired>'
  await assets.getByLabel(/合成样例 JSON/).fill(JSON.stringify({ match: { facts: [[seed, maintenanceType, stepType]],
    expected: [[seed, maintenanceType, reviewType]] }, nonMatch: { facts: [[seed, maintenanceType, reviewType]] }, missing: { facts: [] } }))
  await assets.getByRole('button', { name: '试跑并验证' }).click()
  await assets.getByText('缺数据 · 通过 · 预期 0 条，得到 0 条').waitFor()
  await assets.getByRole('button', { name: '确认规则生效' }).click()
  await assets.getByRole('button', { name: '在已审实例中运行' }).waitFor()
  const savedRule = (await readMaintenance()).semanticAssets.find(item => item.kind === 'rule')
  assert.deepEqual(savedRule.trial.inferences[0].row, ['<urn:fixture:D1>', maintenanceType, reviewType])
  assert.ok(savedRule.trial.inferences[0].premises[0].evidence.length > 0)
  const validQuery = `SELECT ?item WHERE { ?item a ${stepType} . FILTER(?item = ?target) }`
  const queryAsset = await invoke({ action: 'save-semantic-asset', kind: 'query', revision: maintenanceSchema.revision, title: '按标识查检查项',
    content: { question: maintenanceQuestion, sparql: validQuery, params: ['target'] } })
  const queryResult = await invoke({ action: 'test-semantic-asset', id: queryAsset.id, token: queryAsset.token,
    runId: extracted.id, bindings: { target: '<urn:fixture:D1>' } })
  assert.deepEqual(queryResult.rows, [{ item: '<urn:fixture:D1>' }])
  await assert.rejects(invoke({ action: 'save-semantic-asset', kind: 'query', revision: maintenanceSchema.revision, title: '外部查询',
    content: { question: maintenanceQuestion, sparql: 'SELECT * WHERE { SERVICE <urn:example:outside> {?s ?p ?o} }' } }), /SERVICE/)
  await invoke({ action: 'approve-semantic-asset', id: queryAsset.id, token: queryAsset.token })
  const glossary = await invoke({ action: 'save-semantic-asset', kind: 'glossary', revision: maintenanceSchema.revision, title: '设备维护术语',
    content: { terms: [{ label: '运行压力检查', definition: '判断设备是否达到规定压力下限。', aliases: ['压力检查'], schemaTerm: instanceClass }] } })
  await invoke({ action: 'approve-semantic-asset', id: glossary.id, token: glossary.token })
  await reviewPage.getByText('选择随本体发布的产物', { exact: true }).click()
  for (const title of ['检查后需要复核', '按标识查检查项', '设备维护术语', '设备维护复核流程']) await reviewPage.getByRole('checkbox', { name: new RegExp(title) }).check()
  await reviewPage.getByRole('button', { name: '发布所选本体产物' }).click()
  const published = reviewPage.locator('.so-ontology-publication a[href*="publication="]')
  await published.first().waitFor()
  const publishedLinks = await published.evaluateAll(links => Object.fromEntries(links.map(link => [link.textContent, link.href])))
  const exports = Object.fromEntries(await Promise.all(Object.entries(publishedLinks).map(async ([label, uri]) => {
    const result = await page.request.get(uri)
    assert.equal(result.status(), 200)
    return [label, await result.text()]
  })))
  for (const content of [exports['下载 Turtle'], exports['下载 RDF/XML'], exports['下载 JSON-LD']]) {
    for (const feature of ['versionIRI', 'versionInfo', 'swrl#', 'QueryTemplate', 'WorkflowTransition', '压力检查']) assert.ok(content.includes(feature), feature)
    for (const internal of ['MEMORY_PRIVATE_CITATION', '设备维护规程.pdf', 'urn:fixture:D1', 'synthetic maintenance fixture']) assert.ok(!content.includes(internal), internal)
  }
  for (const feature of ['ConceptScheme', 'prefLabel', 'versionInfo', '运行压力检查']) assert.ok(exports['下载 SKOS'].includes(feature), feature)
  for (const feature of ['owl:versionInfo', 'dcat:distribution', 'so:schemaHash']) assert.ok(exports['下载 发布清单'].includes(feature), feature)
  console.log('Verified workflow drafting and page evidence from an uploaded PDF, SWRL approval, bound SPARQL, SKOS, JSON-LD, manifest, and OWL/TTL publication.')
  if (process.env.SMART_ONTOLOGY_TEST_OCR_DIR) {
    const files = ['scan.pdf', 'inspection.docx', 'inspection.md', 'flow.png'].map(name => ({
      name, bytes: [...readFileSync(join(process.env.SMART_ONTOLOGY_TEST_OCR_DIR, name))],
    }))
    const receipt = await page.evaluate(async ({ session, files }) => {
      const form = new FormData()
      for (const { name, bytes } of files) form.append('files', new File([Uint8Array.from(bytes)], name))
      return (await fetch(`/api/smart-ontology/materials?session=${session}`, { method: 'POST', body: form })).json()
    }, { session: nextCase.lastSession, files })
    await invoke({ action: 'confirm-input', materials: receipt.files.map(file => file.materialId) })
    const parsed = await invoke({ action: 'preview-materials' })
    assert.ok(parsed.records.some(row => row.origin === 'ocr' && row.page === 1 && row.quote.includes('chamber pressure')))
    assert.ok(parsed.records.some(row => row.locator.includes('单元格') && row.quote === 'Wafer probe'))
    assert.ok(parsed.records.some(row => row.origin === 'ocr-image' && row.locator.includes('inspection.docx') && row.quote.includes('wafer probe stable')))
    assert.ok(parsed.records.some(row => row.origin === 'ocr-image' && row.locator.includes('inspection.md，第 3 行') && row.quote.includes('wafer probe stable')))
    assert.ok(parsed.gaps.some(gap => gap.locator.includes('inspection.md，第 5 行')))
    const ocrFlow = await invoke({ action: 'draft-flow' })
    assert.ok(ocrFlow.gaps.some(gap => gap.includes('核对') && gap.includes('连线')))
    assert.equal(ocrFlow.flow.nodes.inspect.edges.length, 0)

    await invoke({ action: 'confirm-input', materials: [receipt.files[0].materialId] })
    const scan = (await invoke({ action: 'preview-materials' })).records[0]
    for (const [engine, mode] of [['ontocast', 'ontology'], ['semantica', 'ontology'], ['ontogpt', 'facts']]) {
      const run = await invoke({ action: 'start-run', mode, engine, schemaId: maintenanceSchema.id })
      let result
      for (let attempt = 0; attempt < 100; attempt++) {
        result = (await readMaintenance()).runs.find(item => item.id === run.id)
        if (['failed', 'succeeded'].includes(result.status)) break
        await new Promise(resolve => setTimeout(resolve, 750))
      }
      assert.equal(result.status, 'succeeded', result.error)
      assert.deepEqual(result.result.anchors[0], scan)
    }
    console.log('Verified live MinerU parsing with PDF, DOCX and Markdown images, OCR-only workflow gaps, and identical scan provenance across all three engines.')
  }
  console.log('Verified authenticated DSH bootstrap, case creation, user material confirmation, and a second linked chat.')
} catch (error) {
  const redact = value => String(value).replace(/(http[^\s?]+)\?[^\s]+/g, '$1?[redacted]')
  console.error(redact(error.message), messages.map(redact), redact(output).slice(-3500))
  if (browser) {
    const pages = browser.contexts().flatMap(context => context.pages())
    if (pages[0]) console.error((await pages[0].locator('body').innerText()).slice(0, 2500))
  }
  process.exitCode = 1
} finally {
  await browser?.close()
  if (server.exitCode === null) {
    const stopped = new Promise(resolve => server.once('exit', resolve))
    server.kill('SIGTERM')
    await stopped
  }
  model.closeAllConnections()
  model.close()
  rmSync(temp, { recursive: true, force: true })
}
