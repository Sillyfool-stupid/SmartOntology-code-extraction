import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CaseError, identity } from '../workbench/store.js'
import { createModelService } from '../workbench/models.js'
import { assertWorkspaceSession } from '../workbench/workspace-links.js'
import { ExtractionService } from './service.js'
import { extensions, limits, sourceLimits } from './repository.js'
import { CodeOntology, joernStatus } from './ontology.js'
import { browseDirectories } from './directories.js'

export const inject = ['connection', 'sessions', 'sessionController', 'agentDefaultModel', 'llm', 'settings', 'credentials', 'smartOntologyCode']
const api = '/api/smart-ontology/code-extractions'
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
const json = data => Response.json(data, { headers })
const timeoutMs = (name, fallback) => {
  const value = Number(process.env[name])
  return Number.isSafeInteger(value) && value >= 1000 ? value : fallback
}

async function readUploads(request) {
  const max = 65 * 1024 ** 2
  const type = request.headers.get('content-type') ?? ''
  if (!type.startsWith('multipart/form-data;') || !request.body) throw new CaseError('请使用文件上传表单', 415)
  if (Number(request.headers.get('content-length')) > max) throw new CaseError('每批上传最多 64 MiB', 413)
  let size = 0
  const body = request.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
    size += chunk.byteLength
    if (size > max) throw new CaseError('每批上传最多 64 MiB', 413)
    controller.enqueue(chunk)
  } }))
  let form
  try { form = await new Response(body, { headers: { 'Content-Type': type } }).formData() }
  catch { throw new CaseError('无法读取上传内容，或本批超过 64 MiB') }
  const files = form.getAll('files')
  if (!files.length || files.length > 20 || files.some(f=>!(f instanceof File))) throw new CaseError('每批请选择 1 至 20 份文档')
  if (files.reduce((n,f)=>n+f.size,0) > 64 * 1024 ** 2) throw new CaseError('每批上传最多 64 MiB',413)
  const result = []
  for (const file of files) { request.signal.throwIfAborted(); result.push({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) }) }
  return result
}

async function readSourceUpload(request) {
  const max = sourceLimits.maxBytes + 4 * 1024 ** 2
  const type = request.headers.get('content-type') ?? ''
  if (!type.startsWith('multipart/form-data;') || !request.body) throw new CaseError('请使用文件上传表单', 415)
  if (Number(request.headers.get('content-length')) > max) throw new CaseError('源码文件合计超过 64 MiB 上限', 413)
  let size = 0
  const body = request.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
    size += chunk.byteLength
    if (size > max) throw new CaseError('源码文件合计超过 64 MiB 上限', 413)
    controller.enqueue(chunk)
  } }))
  let form
  try { form = await new Response(body, { headers: { 'Content-Type': type } }).formData() }
  catch { throw new CaseError('无法读取上传源码，或本批文件过大') }
  const files = form.getAll('files')
  if (!files.length || files.length > sourceLimits.maxFiles || files.some(file => !(file instanceof File))) {
    throw new CaseError(`请选择 1 至 ${sourceLimits.maxFiles} 个源码文件`)
  }
  let paths
  try { paths = JSON.parse(String(form.get('paths') ?? '')) }
  catch { throw new CaseError('源码文件路径信息无效') }
  if (!Array.isArray(paths) || paths.length !== files.length) throw new CaseError('源码文件路径信息不完整')
  return {
    files: await Promise.all(files.map(async file => ({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) }))),
    paths,
    title: String(form.get('title') ?? ''),
    description: String(form.get('description') ?? ''),
  }
}

export function apply(ctx) {
  const directory = process.env.SMART_ONTOLOGY_DATA ?? join(process.env.DSH_HOME ?? '.dsh', 'smart-ontology')
  const models = createModelService(ctx)
  const service = new ExtractionService(join(directory, 'code-extractions'), models)
  const ontology = new CodeOntology(service, ctx.smartOntologyCode)
  ctx.effect(() => async () => { await ontology.close(); await service.close() })
  const view = task => ({ ...service.view(task), ontology: ontology.view(task) })

  const safe = handler => async request => {
    try { return await handler(request) }
    catch (error) {
      if (!(error instanceof CaseError)) console.error('Code extraction operation failed:', error)
      return Response.json({ error: error instanceof CaseError ? error.message : '代码提取操作失败，请检查服务日志' }, { status: error instanceof CaseError ? error.status : 500, headers })
    }
  }
  const current = session => {
    const task = service.fromSession(identity(session))
    if (!task) throw new CaseError('当前对话没有关联代码提取任务',404)
    return task
  }
  async function sessionExists(session, signal) {
    identity(session)
    if (!ctx.sessions.get(session)) {
      const catalog = await ctx.sessionController.list({}, signal)
      if (!catalog.items.some(item=>item.sessionId===session)) throw new CaseError('当前对话不存在',404)
    }
    assertWorkspaceSession(directory,session,'extraction')
  }
  ctx.connection.fetch.register({ path: api, methods: ['GET','POST'], requestBody: 'buffered', fetch: safe(async request => {
    const query = new URL(request.url).searchParams
    if (request.method === 'GET') {
      if (!query.has('session')) return json({ tasks: service.list() })
      const task = service.fromSession(identity(query.get('session')))
      return json({ task: task ? { ...service.view(task, query.has('detail')), ontology: ontology.view(task) } : null, model: await models.status(), routing: service.modelRouting(), extensions, limits })
    }
    if (!request.headers.get('content-type')?.startsWith('application/json')) throw new CaseError('请求必须为 JSON',415)
    const input = await request.json().catch(()=>null)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CaseError('请求格式错误')
    const session = identity(input.session)
    if (input.action === 'create') {
      await sessionExists(session,request.signal)
      return json({ task: service.view(service.create(session,input)) })
    }
    const task = current(session)
    let result
    switch(input.action) {
      case 'start-ontology': await ontology.start(task,input); result = service.require(task.id); break
      case 'cancel-ontology': await ontology.cancel(task); result = service.require(task.id); break
      case 'repair-ontology': await ontology.repair(task); result = service.require(task.id); break
      case 'save-materials': result = await service.update(task.id,input); break
      case 'select-documents': result = service.select(task.id,input); break
      case 'scan': result = service.startScan(task.id); break
      case 'confirm-input': result = await service.confirm(task.id,input); break
      case 'generate': result = service.startRun(task.id,input.useSuccessful === true); break
      case 'save-prompt': result = service.prompt(task.id,input); break
      case 'confirm-prompt': result = service.prompt(task.id,input,true); break
      case 'skip': result = service.skip(task.id); break
      case 'cancel': result = service.cancel(task.id,input.jobId); break
      default: throw new CaseError('未知的代码提取操作')
    }
    return json({ task: view(result) })
  }) })
  ctx.connection.fetch.register({ path: `${api}/models`, methods: ['GET'], requestBody: 'buffered', fetch: safe(async () => json({
    ...(await models.list()),
    routing: service.modelRouting(),
  })) })
  ctx.connection.fetch.register({ path: `${api}/model-config`, methods: ['PUT'], requestBody: 'buffered', fetch: safe(async request => {
    if (!request.headers.get('content-type')?.startsWith('application/json')) throw new CaseError('请求必须为 JSON', 415)
    const input = await request.json().catch(() => null)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CaseError('请求格式错误')
    return json({ routing: service.setModelRouting(input), model: await models.status() })
  }) })
  ctx.connection.fetch.register({ path: `${api}/model-test`, methods: ['POST'], requestBody: 'buffered', fetch: safe(async request => {
    if (!request.headers.get('content-type')?.startsWith('application/json')) throw new CaseError('请求必须为 JSON', 415)
    const input = await request.json().catch(() => null)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CaseError('请求格式错误')
    const target = input.target
    if (!['document', 'ontology'].includes(target)) throw new CaseError('测试用途无效')
    const selection = Object.hasOwn(input, 'selection') ? input.selection : service.modelRouting()[target]
    return json(await models.test(selection, {
      signal: request.signal,
      stream: target === 'document',
      timeoutMs: timeoutMs('SMART_ONTOLOGY_MODEL_TEST_TIMEOUT_MS', 60000),
    }))
  }) })
  ctx.connection.fetch.register({ path: `${api}/engine`, methods: ['GET'], requestBody: 'buffered', fetch: safe(async () => json(await joernStatus())) })
  ctx.connection.fetch.register({ path: `${api}/schema.ttl`, methods: ['GET'], requestBody: 'buffered', fetch: safe(async request => {
    const task = current(new URL(request.url).searchParams.get('session'))
    const value = task.ontology && ctx.smartOntologyCode.store.fromSession(task.ontology.session)
    const ttl = value?.schemaDraft?.ttl ?? value?.schemas.at(-1)?.ttl
    if (!ttl) throw new CaseError('尚未生成代码本体',404)
    return new Response(ttl,{headers:{...headers,'Content-Type':'text/turtle; charset=utf-8','Content-Disposition':'attachment; filename="schema.ttl"'}})
  }) })
  ctx.connection.fetch.register({ path: `${api}/directories`, methods: ['GET'], requestBody: 'buffered', fetch: safe(async request => {
    return json(await browseDirectories(new URL(request.url).searchParams.get('path') ?? ''))
  }) })
  ctx.connection.fetch.register({ path: `${api}/documents`, methods: ['POST'], requestBody: 'streaming', fetch: safe(async request => {
    const query = new URL(request.url).searchParams, task = current(query.get('session'))
    const files = await readUploads(request)
    request.signal.throwIfAborted()
    return json({ task: service.view(service.addUploads(task.id,files,Number(query.get('version')))) })
  }) })
  ctx.connection.fetch.register({ path: `${api}/source-files`, methods: ['POST'], requestBody: 'streaming', fetch: safe(async request => {
    const query = new URL(request.url).searchParams, task = current(query.get('session'))
    const input = await readSourceUpload(request)
    request.signal.throwIfAborted()
    return json({ task: view(await service.uploadSource(task.id, { ...input, version: Number(query.get('version')) })) })
  }) })
  ctx.connection.fetch.register({ path: `${api}/document`, methods: ['GET'], requestBody: 'buffered', fetch: safe(async request => {
    const query = new URL(request.url).searchParams, task = current(query.get('session'))
    const doc = service.document(task.id,query.get('document'))
    return new Response(doc.bytes,{headers:{...headers,'Content-Type':doc.type,'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(doc.name)}`}})
  }) })
  ctx.connection.fetch.register({ path: `${api}/style.css`, methods: ['GET'], requestBody: 'buffered', fetch: async () => new Response(await readFile(new URL('./style.css',import.meta.url)),{headers:{'Content-Type':'text/css; charset=utf-8'}}) })
}
