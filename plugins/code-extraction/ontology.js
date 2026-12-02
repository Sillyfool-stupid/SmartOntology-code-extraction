import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { CaseError, digest } from '../workbench/store.js'
import { modelFetch } from '../workbench/models.js'
import { mergeDocumentCandidates } from './candidates.js'

const worker=fileURLToPath(new URL('./code_worker.py',import.meta.url))
const windowsPython=fileURLToPath(new URL('../../.venv/Scripts/python.exe',import.meta.url))
const linuxPython=fileURLToPath(new URL('../../.venv/bin/python',import.meta.url))
const python=()=>process.env.SMART_ONTOLOGY_PYTHON??(existsSync(windowsPython)?windowsPython:existsSync(linuxPython)?linuxPython:'python3')
const exec=promisify(execFile)
const active=status=>['preparing','queued','running'].includes(status)
const base='urn:code-ontology:concept:'
const xsd='http://www.w3.org/2001/XMLSchema#'
const rdfType='http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const prompt=name=>readFileSync(new URL(`./prompts/${name}.txt`,import.meta.url),'utf8')
const save=(path,data)=>{const tmp=path+'.pending';writeFileSync(tmp,JSON.stringify(data));renameSync(tmp,path)}
const bytes=value=>Buffer.byteLength(typeof value==='string'?value:JSON.stringify(value))
const timeoutLabel=ms=>ms>=60000&&ms%60000===0?`${ms/60000} 分钟`:`${ms} 毫秒`
const ontologyTimeoutMs=()=>{
  const configured=Number(process.env.SMART_ONTOLOGY_ONTOLOGY_TIMEOUT_MS)
  return Number.isSafeInteger(configured)&&configured>=60000?configured:600000
}
const canonicalId=id=>{if(typeof id!=='string'||!/^(?:urn:code-ontology:concept:)?[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(id))throw new CaseError('模型返回无效概念 ID',502);return id.startsWith(base)?id:base+id}
export function inferFieldDomains(items) {
  const classIds=new Set(items.filter(item=>item.kind==='class').map(item=>item.id))
  let changed=false
  for(const item of items){
    if(item.kind!=='field'||item.domain)continue
    const parent=item.parent&&classIds.has(canonicalId(item.parent))?canonicalId(item.parent):null
    const local=item.id.startsWith(base)?item.id.slice(base.length):''
    const inferred=parent??[...classIds].filter(id=>id.startsWith(base))
      .map(id=>id.slice(base.length)).filter(prefix=>prefix.length>=3&&local.length>prefix.length&&local.startsWith(prefix))
      .sort((left,right)=>right.length-left.length)[0]
    if(!inferred)continue
    item.domain=inferred.startsWith(base)?inferred:base+inferred
    changed=true
  }
  return changed
}
const modules=new Set(['domain','task','application','upper','unclassified'])
const moduleAliases={'领域':'domain','任务':'task','应用':'application','上层':'upper','待归类':'unclassified'}
const normalizeModule=value=>modules.has(value)?value:moduleAliases[value]??'unclassified'
const relationTypes=new Set(['has','contains','sourcedFrom','uses','relatedTo','belongsTo','references'])
const inferRelationType=item=>{
  if(relationTypes.has(item.relationType))return item.relationType
  const value=`${item.id??''} ${item.label??''}`.toLowerCase()
  if(/source|sourcedfrom|derivedfrom/.test(value))return 'sourcedFrom'
  if(/contain|storehas/.test(value))return 'contains'
  if(/belongsto|partof/.test(value))return 'belongsTo'
  if(/reference|foreignkey/.test(value))return 'references'
  if(/uses|consume|require/.test(value))return 'uses'
  if(/has|own|aggregate/.test(value))return 'has'
  return 'relatedTo'
}
const relationVerb={has:'has',contains:'contains',sourcedFrom:'sourced from',uses:'uses',relatedTo:'related to',belongsTo:'belongs to',references:'references'}
const humanize=value=>String(value??'').replace(/^.*[:/#]/, '').replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/[_-]+/g,' ').replace(/\s+/g,' ').trim().toLowerCase()
const isEnglishText=value=>typeof value==='string'&&value.trim().length>0&&!/[\u3400-\u9fff\uf900-\ufaff\uFFFD]/u.test(value)
const cleanText=value=>{
  if(typeof value==='string'){
    if(value.includes('\uFFFD')||!value.isWellFormed())return false
    return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value)
  }
  if(Array.isArray(value))return value.every(cleanText)
  if(value&&typeof value==='object')return Object.values(value).every(cleanText)
  return true
}
const assertCleanText=(value,label='模型结果')=>{if(!cleanText(value))throw new CaseError(`${label}包含无效 Unicode 字符，请重试`,502)}
const datatypeNames={
  string:'string',str:'string',text:'string',normalizedstring:'normalizedString',token:'token',
  boolean:'boolean',bool:'boolean',
  integer:'integer',int:'int',int32:'int',int32t:'int',
  nonnegativeinteger:'nonNegativeInteger',nonnegativeint:'nonNegativeInteger',uint:'unsignedInt',
  positiveinteger:'positiveInteger',positiveint:'positiveInteger',
  long:'long',int64:'long',int64t:'long',short:'short',int16:'short',int16t:'short',byte:'byte',int8:'byte',int8t:'byte',
  unsignedint:'unsignedInt',unsignedinteger:'unsignedInt',uint32:'unsignedInt',uint32t:'unsignedInt',
  unsignedlong:'unsignedLong',uint64:'unsignedLong',uint64t:'unsignedLong',
  unsignedshort:'unsignedShort',uint16:'unsignedShort',uint16t:'unsignedShort',
  unsignedbyte:'unsignedByte',uint8:'unsignedByte',uint8t:'unsignedByte',
  decimal:'decimal',float:'float',double:'double',
  date:'date',datetime:'dateTime',time:'time',duration:'duration',anyuri:'anyURI',
}
const normalizeDatatype=id=>{
  if(typeof id!=='string')return null
  const name=id.trim().replace(/^xsd:/i,'').replace(xsd,'').toLowerCase().replace(/[\s_-]+/g,'')
  const canonical=datatypeNames[name]
  return canonical?xsd+canonical:null
}
const datatype=id=>{const value=normalizeDatatype(id);if(!value)throw new CaseError(`模型返回未支持的数据类型：${String(id).slice(0,80)}`,502);return value}
const escapeRegex=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
export function locateSourceQuote(source,quote){
  if(typeof source!=='string'||typeof quote!=='string'||!quote.trim())return null
  const trimmed=quote.trim()
  if(source.includes(trimmed))return trimmed
  const pattern=trimmed.split(/\s+/).map(escapeRegex).join('\\s+')
  const direct=source.match(new RegExp(pattern))
  if(direct)return direct[0]
  // Models often quote the expression inside a TRY/ASSERT-style macro.
  for(const line of source.split(/\r?\n/)){
    const original=line.trim()
    const unwrapped=original.replace(/^([A-Z][A-Z0-9_]*)\((.*)\);$/,'$2;')
    if(unwrapped===original)continue
    if(unwrapped===trimmed||unwrapped.match(new RegExp(`^${pattern}$`)))return original
  }
  return null
}
export function splitSourceText(value){
  if(typeof value!=='string'||value.length<2)return [value,'']
  const middle=Math.floor(value.length/2)
  const left=value.lastIndexOf('\n',middle)
  const right=value.indexOf('\n',middle)
  let boundary=middle
  if(left>=0||right>=0){
    const leftDistance=left>=0?middle-left:Number.POSITIVE_INFINITY
    const rightDistance=right>=0?right-middle:Number.POSITIVE_INFINITY
    boundary=leftDistance<=rightDistance?left+1:right+1
  }
  return [value.slice(0,boundary),value.slice(boundary)]
}

export function codeWorker(request,signal) {
  signal?.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const child=spawn(python(),[worker],{stdio:['pipe','pipe','pipe'],env:{...process.env,PYTHONIOENCODING:'utf-8'},detached:process.platform!=='win32'})
    const stdoutDecoder=new StringDecoder('utf8'),stderrDecoder=new StringDecoder('utf8')
    let output='',stderr='',ended=false
    const kill=()=>{if(ended)return;if(process.platform==='win32'){execFile('taskkill',['/PID',String(child.pid),'/T','/F'],()=>{})}else{try{process.kill(-child.pid,'SIGTERM')}catch{child.kill()}}}
    const timer=setTimeout(kill,40*60_000)
    const abort=()=>{kill();reject(signal.reason??new Error('已取消'))}
    signal?.addEventListener('abort',abort,{once:true})
    child.stdout.on('data',b=>{output+=stdoutDecoder.write(b);if(bytes(output)>40*1024**2){kill();reject(new Error('代码引擎结果超过上限'))}})
    child.stderr.on('data',b=>stderr=(stderr+stderrDecoder.write(b)).slice(-2000))
    child.stdin.on('error',()=>{})
    child.once('error',reject)
    child.once('close',()=>{ended=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);try{output+=stdoutDecoder.end();stderr=(stderr+stderrDecoder.end()).slice(-2000);const data=JSON.parse(output);assertCleanText(data,'代码引擎结果');if(data.error)reject(new CaseError(data.error,422));else resolve(data.result)}catch(error){reject(error instanceof CaseError?error:new CaseError('代码引擎未返回有效结果：'+stderr,502))}})
    child.stdin.end(JSON.stringify(request))
  })
}

export async function joernStatus() {
  const home=process.env.JOERN_HOME
  if(!home||!existsSync(join(home,'joern')))return {ready:false,error:'请挂载 Linux Joern 并设置 JOERN_HOME'}
  try {
    const java=process.env.JAVA_HOME?join(process.env.JAVA_HOME,'bin','java'):'java'
    const result=await exec(java,['-version'],{timeout:10000,windowsHide:true})
    const jars=await import('node:fs/promises').then(fs=>fs.readdir(join(home,'lib')))
    const version=jars.find(name=>/^io\.joern\.joern-cli-/.test(name))?.replace(/^io\.joern\.joern-cli-|\.jar$/g,'')??'unknown'
    return {ready:true,version,java:(result.stderr||result.stdout).split('\n')[0],platform:process.platform,architecture:process.arch}
  }catch{return {ready:false,error:'Joern 目录或 Java 不可用，请检查挂载与 JAVA_HOME'}}
}

export class CodeOntology {
  constructor(service,bridge,{prepare=codeWorker,ask}={}) {
    this.service=service;this.bridge=bridge;this.prepare=prepare;this.ask=ask??this.request.bind(this);this.jobs=new Map();this.controllers=new Map()
    this.unregister=bridge.runs.register({id:'joern-code',title:'Joern 代码本体',capabilities:['ontology','facts'],requiresModel:true,ready:()=>!!process.env.JOERN_HOME&&existsSync(join(process.env.JOERN_HOME,'joern')),run:(request,signal,model,progress)=>this.run(request,signal,model,progress)})
    for(const row of service.list()) {const task=service.require(row.id);if(task.ontology?.status==='preparing'){task.ontology.status='failed';task.ontology.error='服务重启中断源码准备，请重试';service.save(task)}}
  }
  view(task) {
    if(!task.ontology)return null
    if(task.ontology.input!==task.input)return {...task.ontology,status:'stale',schemaReady:false,error:'材料已变化，请确认新输入后重新运行'}
    const value=this.bridge.store.fromSession(task.ontology.session)
    const run=value?.runs.findLast(r=>r.mode==='ontology')
    return {...task.ontology,...(run&&task.ontology.status!=='preparing'&&{status:run.status,runId:run.id,error:run.error,startedAt:run.startedAt,finishedAt:run.finishedAt,progress:run.intermediates?.at(-1)}),schemaReady:!!value?.schemaDraft}
  }
  async start(task,input) {
    if(task.stage!=='prepared'||task.result?.input!==task.input)throw new CaseError('请先确认本轮文档提示词或跳过文档',409)
    if(active(this.view(task)?.status))throw new CaseError('本体抽取正在执行',409)
    const config={view:input.view??'cpg',language:input.language??'c',contextTokens:Number(input.contextTokens??131072),inputBudget:Number(input.inputBudget??65536),outputTokens:Number(input.outputTokens??16384),concurrency:Number(input.concurrency??2)}
    if(!['ast','cfg','cpg'].includes(config.view)||!['c','java','javascript','python'].includes(config.language))throw new CaseError('请选择支持的结构视图与语言')
    for(const key of ['contextTokens','inputBudget','outputTokens'])if(!Number.isSafeInteger(config[key])||config[key]<1024||config[key]>1000000)throw new CaseError('模型预算参数无效')
    if(!Number.isSafeInteger(config.concurrency)||config.concurrency<1||config.concurrency>4)throw new CaseError('并发数须为 1 至 4')
    if(config.inputBudget+config.outputTokens+1024>config.contextTokens)throw new CaseError('输入预算、输出预算及安全余量不能超过模型上下文窗口')
    const engine=await joernStatus();if(!engine.ready)throw new CaseError(engine.error,409)
    const resolved=await (this.service.resolveModel ? this.service.resolveModel('ontology') : this.service.models.resolve())
    const promptRevision=task.result.promptId?task.prompts.find(p=>p.id===task.result.promptId):null
    const background=promptRevision?.text??''
    const documentCandidates=promptRevision?.candidateItems??[]
    const prompts={schema:prompt('schema'),align:prompt('align'),facts:prompt('facts')}
    if(bytes({background,system:prompts.schema})+2000>config.inputBudget)throw new CaseError('背景提示词超过本轮输入预算，请精简提示词或调大预算')
    const semanticConfig={view:config.view,language:config.language,contextTokens:config.contextTokens,inputBudget:config.inputBudget,outputTokens:config.outputTokens}
    const fingerprint=digest(JSON.stringify({input:task.input,config:semanticConfig,engine:engine.version,prompts,background,documentCandidates,model:{source:resolved.source,provider:resolved.provider??null,url:resolved.url,model:resolved.model}}))
    const same=task.ontology?.fingerprint===fingerprint
    const session=same?task.ontology.session:`code-${task.id}-${randomUUID().slice(0,8)}`
    const root=same?task.ontology.root:join(this.service.directory,'ontology',task.id,randomUUID())
    task.ontology={session,root,fingerprint,input:task.input,config,status:'preparing',createdAt:new Date().toISOString()};this.service.save(task)
    const controller=new AbortController();this.controllers.set(session,controller)
    const promise=this.begin(task.id,{repository:task.repository.path,background,documentCandidates,prompts,config,engine},controller.signal).catch(error=>{
      const current=this.service.require(task.id);if(current.ontology?.session===session){current.ontology.status='failed';current.ontology.error=controller.signal.aborted?'已取消本体运行':error.message;this.service.save(current)}
    }).finally(()=>this.jobs.delete(session))
    this.jobs.set(session,promise)
    return this.view(task)
  }
  async begin(id,options,signal) {
    const original=this.service.require(id),{root,session}=original.ontology
    const prepared=await this.prepare({mode:'prepare',root,repository:options.repository,...options.config},signal)
    signal.throwIfAborted()
    const {store,runs}=this.bridge
    let value=store.fromSession(session)
    if(!value)value=store.create(session,{title:original.title,questions:original.description||'根据代码构建业务本体及可追溯的实例。'})
    const sourceSnapshot={taskId:id,inputId:original.input,promptId:original.result?.promptId??null,
      repository:original.repository,view:options.config.view,language:options.config.language,
      fingerprint:original.ontology?.fingerprint??null,stats:prepared.stats}
    value=store.update(value.id,c=>{c.source='code';c.codeTaskId=id;c.codeView=options.config.view;c.codeSnapshot=sourceSnapshot})
    const materials=[],packs=[]
    for(const file of prepared.files) {
      const contents=JSON.parse(readFileSync(file.path,'utf8'))
      const buffer=Buffer.from(JSON.stringify(contents))
      value=store.include(value.id,buffer,file.file.replaceAll('/','_').slice(-220)+'.json',{type:'application/x-smart-ontology-code'})
      const material=value.materials.find(m=>m.sha256===digest(buffer));materials.push(material.id)
      for(const row of contents.records){packs.push({...row,id:`${material.id}:${row.ordinal}`,materialId:material.id})}
    }
    if(!packs.length)throw new CaseError('所选范围没有可抽取的代码证据')
    mkdirSync(root,{recursive:true})
    const spec={...options,root,packs,stats:prepared.stats,session}
    const specPath=join(root,'execution.json');save(specPath,spec)
    value=store.include(value.id,Buffer.from(JSON.stringify({execution:specPath})), 'code-execution.json',{type:'application/x-smart-ontology-execution'})
    const execution=value.materials.find(m=>m.sha256===digest(Buffer.from(JSON.stringify({execution:specPath}))))
    value=store.questions(value.id,{questions:original.description||'根据代码构建业务本体及可追溯的实例。'},true)
    value=store.confirmInput(value.id,[...materials,execution.id])
    signal.throwIfAborted()
    const previous=value.runs.findLast(r=>r.mode==='ontology')
    await runs.start(value.id,{mode:'ontology',engine:'joern-code',...(previous?.status==='failed'&&{retry:previous.id})})
    const current=this.service.require(id);current.ontology.status='queued';current.ontology.stats=prepared.stats;this.service.save(current)
  }
  async cancel(task) {
    if(!task.ontology)throw new CaseError('尚未启动本体运行')
    this.controllers.get(task.ontology.session)?.abort(new Error('已取消代码抽取'))
    const value=this.bridge.store.fromSession(task.ontology.session)
    if(value)this.bridge.store.update(value.id,c=>{for(const r of c.runs)if(r.engine==='joern-code'&&r.status==='queued'){r.status='failed';r.error='已取消代码抽取';r.finishedAt=new Date().toISOString()}})
  }
  async repair(task) {
    if(!task.ontology?.root||!task.ontology?.session)throw new CaseError('尚未生成本体，无法重渲染',409)
    const value=this.bridge.store.fromSession(task.ontology.session)
    if(!value)throw new CaseError('找不到代码本体内部记录',404)
    const checkpoints=readdirSync(task.ontology.root).filter(name=>/^ontology-[a-f0-9]+\.json$/.test(name))
      .map(name=>({name,mtime:statSync(join(task.ontology.root,name)).mtimeMs})).sort((a,b)=>b.mtime-a.mtime)
    const checkpoint=checkpoints[0]?.name
    if(!checkpoint)throw new CaseError('找不到可用于修复的本体检查点',404)
    const state=JSON.parse(readFileSync(join(task.ontology.root,checkpoint),'utf8'))
    const spec=JSON.parse(readFileSync(join(task.ontology.root,'execution.json'),'utf8'))
    const anchors=spec.packs.map(p=>({id:p.id,materialId:p.materialId,locator:p.locator,quote:p.text.slice(0,1000)}))
    inferFieldDomains(state.items)
    const result=await this.prepare({mode:'render-schema',items:state.items,facts:[],anchors},new AbortController().signal)
    writeFileSync(join(task.ontology.root,'schema.ttl'),result.ttl)
    this.bridge.store.update(value.id,c=>{
      if(c.schemaDraft){c.schemaDraft.ttl=result.ttl;c.schemaDraft.elements=result.elements}
      const run=c.runs.findLast(r=>r.mode==='ontology'&&r.status==='succeeded')
      if(run?.result){run.result.ttl=result.ttl;run.result.elements=result.elements;run.result.anchors=result.anchors}
    })
    return this.view(this.service.require(task.id))
  }
  async request(system,data,signal,model,config,options={}) {
    const messages=[{role:'system',content:system},{role:'user',content:JSON.stringify(data)}]
    // UTF-8 bytes bound token consumption conservatively when no matching tokenizer is available.
    if(bytes(messages)>config.inputBudget)throw Object.assign(new Error('当前证据包超过输入预算'),{split:true})
    const timeoutMs=config.timeoutMs??ontologyTimeoutMs()
    const timeout=AbortSignal.timeout(timeoutMs)
    const startedAt=new Date().toISOString(),startedMs=Date.now()
    let response
    const thinking=options.thinking??(/^deepseek-v4/i.test(model.model)?{type:'disabled'}:null)
    try {response=await modelFetch(`${model.url}/chat/completions`,{method:'POST',redirect:'error',signal:AbortSignal.any([signal,timeout]),headers:{'Content-Type':'application/json',...(model.key&&{Authorization:`Bearer ${model.key}`})},body:JSON.stringify({model:model.model,messages,temperature:0.1,max_tokens:config.outputTokens,...(thinking&&{thinking})})})}
    catch(error){if(timeout.aborted&&!signal.aborted)throw new CaseError(`模型请求超时（${timeoutLabel(timeoutMs)}），远端执行状态未知；请核对服务状态后手动重试`,504);throw error}
    if(!response.ok)throw new CaseError(`模型请求失败（HTTP ${response.status}）`,502)
    const raw=await response.text()
    if(config.traceDirectory){
      mkdirSync(config.traceDirectory,{recursive:true})
      let usage={};try{usage=JSON.parse(raw)?.usage??{}}catch{}
      save(join(config.traceDirectory,`${Date.now()}-${randomUUID()}.json`),{request:{model:model.model,messages},status:response.status,timing:{startedAt,completedAt:new Date().toISOString(),durationMs:Date.now()-startedMs},usage,response:model.key?raw.replaceAll(model.key,'[credential]'):raw})
    }
    if(bytes(raw)>2*1024**2)throw new CaseError('模型返回超过上限',502)
    const choice=JSON.parse(raw)?.choices?.[0]
    if(choice?.finish_reason==='length')throw Object.assign(new Error('模型输出截断，拆分当前证据包'),{split:true})
    if(choice?.finish_reason&&choice.finish_reason!=='stop')throw new CaseError(`模型未正常结束：${choice.finish_reason}`,502)
    let answer
    try{answer=JSON.parse(choice.message.content.trim().replace(/^```(?:json)?\s*|\s*```$/g,''))}
    catch{throw Object.assign(new Error('模型输出不是完整 JSON，拆分当前任务'),{split:true})}
    assertCleanText(answer,'模型返回')
    return answer
  }
  async run(request,signal,model,progress) {
    const execution=request.materials.find(m=>m.type==='application/x-smart-ontology-execution')
    if(!execution)throw new CaseError('缺少冻结的代码运行配置')
    const spec=JSON.parse(readFileSync(JSON.parse(readFileSync(execution.path,'utf8')).execution,'utf8'))
    const priorController=this.controllers.get(spec.session)
    const controller=priorController??new AbortController();this.controllers.set(spec.session,controller)
    signal=AbortSignal.any([signal,controller.signal]);signal.throwIfAborted()
    spec.config.traceDirectory=join(spec.root,'requests')
    const checkpoint=join(spec.root,`${request.mode}-${digest(JSON.stringify({model:{source:model.source,provider:model.provider??null,url:model.url,model:model.model},ttl:request.ttl??'',prompts:spec.prompts,config:spec.config}))}.json`)
    const state=existsSync(checkpoint)?JSON.parse(readFileSync(checkpoint,'utf8')):{completed:{},items:[],facts:[],unresolved:[],conflicts:[]}
    const anchors=spec.packs.map(p=>({id:p.id,materialId:p.materialId,locator:p.locator,quote:p.text.slice(0,1000)}))
    const record=()=>save(checkpoint,state)
    const notify=(done,title)=>progress?.({id:`code-${request.mode}`,stage:request.mode==='ontology'?'local-schema':'instances',title,status:'running',completed:done,total:spec.packs.length,classes:state.items.filter(i=>i.kind==='class').length})
    // Reuse the inspected/frozen schema supplied by the case workflow for instance extraction.
    let approved=[]
    if(request.mode==='facts'){
      const {pythonCommand}=await import('../workbench/engines/ontocast.js')
      approved=(await pythonCommand({mode:'inspect',ttl:request.ttl},signal,python())).elements
    }
    const relevant=(items,pack,limit=3500)=>{
      const terms=new Set((pack.text+' '+pack.file).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu)??[])
      const ranked=items.map(i=>({i,score:[i.id,i.label,i.definition].join(' ').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(t=>terms.has(t)).length})).sort((a,b)=>b.score-a.score)
      const chosen=[];for(const {i} of ranked){const compact={id:i.id,kind:i.kind,label:i.label,definition:i.definition,module:i.module,sourceName:i.sourceName,relationType:i.relationType,parent:i.parent,domain:i.domain,range:i.range};if(bytes([...chosen,compact])>limit)continue;chosen.push(compact)}return chosen
    }
    const registrySnapshot=structuredClone(state.items)
    const extractPart=async(pack,part)=>{
      const system=spec.prompts[request.mode==='ontology'?'schema':'facts']
      const registry=relevant(request.mode==='ontology'?registrySnapshot:approved,part)
      const data={background:spec.background,questions:request.questions,evidence:{id:pack.id,locator:part.locator,text:part.text,nodes:part.nodes,edges:part.edges},registry}
      if(bytes([{role:'system',content:system},{role:'user',content:JSON.stringify(data)}])>spec.config.inputBudget){data.evidence.nodes=[];data.evidence.edges=[]}
      const answer=await this.ask(system,data,signal,model,spec.config)
      const unresolved=answer.unresolved??[]
      if(!Array.isArray(unresolved)||unresolved.some(x=>typeof x!=='string'||x.length>2000))throw new CaseError('模型返回的待核查内容格式无效',502)
      if(request.mode==='ontology'){
        if(!Array.isArray(answer.items)||answer.items.length>24)throw new CaseError('模型返回的 Schema 批次格式无效',502)
        const classIds=new Set([...answer.items.filter(item=>item.kind==='class').map(item=>canonicalId(item.id)),...registrySnapshot.filter(item=>item.kind==='class').map(item=>item.id)])
        const candidates=answer.items.flatMap(item=>{
          if(!['class','relation','field'].includes(item.kind)||typeof item.label!=='string'||!item.label.trim()||item.label.length>200||typeof item.definition!=='string'||item.definition.length>3000)throw new CaseError('Schema 条目缺少类型、名称或定义',502)
          if(!Array.isArray(item.evidence)||!item.evidence.length||item.evidence.some(id=>id!==pack.id))throw new CaseError('Schema 证据 ID 无法在当前源码中定位',502)
          const quote=locateSourceQuote(pack.text,item.quote)
          if(!quote){unresolved.push(`Model item ${String(item.id).slice(0,160)} quote could not be located and was skipped`);return []}
          const id=canonicalId(item.id)
          const sourceName=isEnglishText(item.sourceName)?item.sourceName.trim():''
          const relationType=item.kind==='relation'?inferRelationType(item):undefined
          const parent=item.parent?canonicalId(item.parent):undefined
          let domain=item.domain?canonicalId(item.domain):undefined
          let label=isEnglishText(item.label)?item.label.trim():humanize(sourceName||id)
          if(!isEnglishText(item.label))unresolved.push(`${id} returned a non-English label; replaced it with ${label}`)
          if(item.kind==='relation'&&!isEnglishText(item.label))label=`${relationVerb[relationType]} ${humanize(item.range||id)}`
          let definition=isEnglishText(item.definition)?item.definition.trim():`Extracted from code symbol ${sourceName||humanize(id)}.`
          if(!isEnglishText(item.definition))unresolved.push(`${id} returned a non-English definition; reduced it to a code-symbol description`)
          let range
          if(item.range){
            if(item.kind!=='field')range=canonicalId(item.range)
            else {
              const candidate=typeof item.range==='string'?(item.range.startsWith(base)?item.range:base+item.range):''
              range=classIds.has(candidate)?candidate:normalizeDatatype(item.range)
              if(!range)unresolved.push(`${id} range type ${String(item.range).slice(0,80)} was not recognized; range omitted`)
            }
          }
          if(item.kind==='field'&&!domain){
            const owner={id,kind:'field',parent}
            inferFieldDomains([...classIds].map(classId=>({id:classId,kind:'class'})).concat(owner))
            domain=owner.domain
          }
          return [{id,kind:item.kind,label,definition,module:normalizeModule(item.module),evidence:[pack.id],quote,...(sourceName&&{sourceName}),...(relationType&&{relationType}),...(parent&&item.kind!=='field'&&{parent}),...(domain&&{domain}),...(range&&{range})}]
        })
        return {candidates,facts:[],unresolved}
      }
      if(!Array.isArray(answer.facts)||answer.facts.length>32)throw new CaseError('实例批次格式无效',502)
      const facts=[]
      for(const fact of answer.facts){
        if(!Array.isArray(fact.evidence)||!fact.evidence.length||fact.evidence.some(id=>id!==pack.id))throw new CaseError('实例证据 ID 无法回查',502)
        const quote=locateSourceQuote(pack.text,fact.quote)
        if(!quote){unresolved.push(`Model instance ${String(fact.subject).slice(0,160)} quote could not be located and was skipped`);continue}
        const property=approved.find(e=>e.id===fact.predicate&&['relation','field'].includes(e.kind))
        const predicate=fact.predicate==='rdf:type'?rdfType:fact.predicate
        const isType=predicate===rdfType
        if(!isType&&!property)throw new CaseError('实例谓词未在定稿 Schema 中定义',502)
        if(isType&&!approved.some(e=>e.id===fact.object&&e.kind==='class'))throw new CaseError('实例类型未在定稿 Schema 中定义',502)
        const literal=fact.literal===true
        if(isType&&literal||property?.kind==='relation'&&literal||property?.kind==='field'&&!literal)throw new CaseError('实例对象类型与 Schema 不一致',502)
        const subject='urn:code-ontology:instance:'+encodeURIComponent(String(fact.subject).slice(0,200))
        const object=literal?JSON.stringify(String(fact.object))+(fact.datatype?`^^<${datatype(fact.datatype)}>`:''):isType?`<${fact.object}>`:`<urn:code-ontology:instance:${encodeURIComponent(String(fact.object).slice(0,200))}>`
        facts.push({row:[`<${subject}>`,`<${predicate}>`,object],evidence:[pack.id]})
      }
      return {candidates:[],facts,unresolved}
    }
    const extractPack=async pack=>{
      const combined={version:1,packId:pack.id,locator:pack.locator,candidates:[],facts:[],unresolved:[]}
      const visit=async(part,depth=0)=>{
        signal.throwIfAborted()
        let result
        try{result=await extractPart(pack,part)}catch(error){
          if(error.split&&depth<10&&part.text.length>100){const [left,right]=splitSourceText(part.text);await visit({...part,text:left,nodes:[],edges:[]},depth+1);await visit({...part,text:right,nodes:[],edges:[]},depth+1);return}
          throw error
        }
        combined.candidates.push(...result.candidates)
        combined.facts.push(...result.facts)
        combined.unresolved.push(...result.unresolved)
      }
      await visit(pack)
      return combined
    }
    const alignCandidates=async(items,existing)=>{
      if(!items.length||!existing.length)return {aliases:[],conflicts:[],unresolved:[]}
      try{
        const result=await this.ask(spec.prompts.align,{items,registry:existing},signal,model,spec.config,{thinking:{type:'disabled'}})
        if(!Array.isArray(result.aliases)||!Array.isArray(result.conflicts??[])||!Array.isArray(result.unresolved??[]))throw new CaseError('概念对齐结果格式无效',502)
        return {aliases:result.aliases,conflicts:result.conflicts??[],unresolved:result.unresolved??[]}
      }catch(error){
        if(error.split&&items.length>1){
          const middle=Math.ceil(items.length/2)
          const left=await alignCandidates(items.slice(0,middle),existing),right=await alignCandidates(items.slice(middle),existing)
          return {aliases:[...left.aliases,...right.aliases],conflicts:[...left.conflicts,...right.conflicts],unresolved:[...left.unresolved,...right.unresolved]}
        }
        throw error
      }
    }
    const mergePack=async(pack,staged)=>{
      const before=structuredClone(state)
      try{
        state.unresolved.push(...staged.unresolved.map(text=>({pack:pack.id,text})))
        if(request.mode==='ontology'){
          const candidates=staged.candidates
          const existing=relevant(state.items,pack)
          const result=await alignCandidates(candidates,existing)
          for(const pair of result.aliases){const from=candidates.find(i=>i.id===canonicalId(pair.from)),to=state.items.find(i=>i.id===canonicalId(pair.to));if(!from||!to||from.kind!==to.kind)throw new CaseError('概念对齐引用或类型无效',502)}
          state.conflicts.push(...result.conflicts.map(text=>({pack:pack.id,text:String(text).slice(0,2000)})))
          state.unresolved.push(...result.unresolved.map(text=>({pack:pack.id,text:String(text).slice(0,2000)})))
          const mapping=new Map(result.aliases.map(pair=>[canonicalId(pair.from),canonicalId(pair.to)]))
          for(const item of candidates){
            for(const key of ['id','parent','domain','range'])if(mapping.has(item[key]))item[key]=mapping.get(item[key])
            const old=state.items.find(i=>i.id===item.id)??(item.kind==='relation'&&state.items.find(i=>i.kind==='relation'&&i.domain===item.domain&&i.range===item.range&&i.relationType===item.relationType))
            if(old){
              if(old.kind!==item.kind){state.conflicts.push({pack:pack.id,text:`${item.id} was extracted as ${item.kind}, but the existing concept is ${old.kind}; conflicting item skipped`});continue}
              old.evidence=[...new Set([...old.evidence,pack.id])]
              for(const key of ['definition','parent','domain','range','relationType'])if(item[key]&&old[key]&&item[key]!==old[key])state.conflicts.push({pack:pack.id,text:`${item.label} ${key} differs; existing definition retained for review`})
            }else state.items.push(item)
          }
        }else{
          for(const fact of staged.facts){const old=state.facts.find(f=>JSON.stringify(f.row)===JSON.stringify(fact.row));if(old)old.evidence=[...new Set([...old.evidence,pack.id])];else state.facts.push({...fact,schemaBound:true,conflict:false})}
        }
        state.completed[pack.id]=true
        record()
      }catch(error){Object.assign(state,before);throw error}
    }
    const stageDirectory=join(spec.root,'staging',digest(checkpoint))
    mkdirSync(stageDirectory,{recursive:true})
    const stagePath=pack=>join(stageDirectory,`${digest(pack.id)}.json`)
    const concurrency=Math.max(1,Math.min(4,Number(spec.config.concurrency??2)))
    const producers=new Map()
    let producerCursor=0
    const startProducer=index=>{
      const pack=spec.packs[index]
      if(!pack||state.completed[pack.id]||existsSync(stagePath(pack))||producers.has(pack.id))return
      const pending=extractPack(pack).then(value=>{save(stagePath(pack),value);return {value}},error=>({error}))
      producers.set(pack.id,pending)
    }
    const fillProducers=()=>{
      while(producerCursor<spec.packs.length&&producers.size<concurrency){startProducer(producerCursor);producerCursor++}
    }
    fillProducers()
    for(let index=0;index<spec.packs.length;index++){
      signal.throwIfAborted();const pack=spec.packs[index]
      if(state.completed[pack.id]){notify(index+1,'复用已完成批次');continue}
      fillProducers()
      let staged
      if(existsSync(stagePath(pack)))staged=JSON.parse(readFileSync(stagePath(pack),'utf8'))
      else{
        if(!producers.has(pack.id))startProducer(index)
        const result=await producers.get(pack.id)
        producers.delete(pack.id)
        if(result.error)throw result.error
        staged=result.value
      }
      notify(index,`正在合并 ${pack.locator}`)
      await mergePack(pack,staged)
      producers.delete(pack.id)
      fillProducers()
      notify(index+1,'批次已保存')
    }
    signal.throwIfAborted()
    if(request.mode==='ontology'){
      const documentMerge=mergeDocumentCandidates(state.items,spec.documentCandidates??[])
      state.items=documentMerge.items
      state.conflicts.push(...documentMerge.conflicts.map(text=>({pack:'document-candidates',text})))
      const classes=new Set(state.items.filter(item=>item.kind==='class').map(item=>item.id))
      inferFieldDomains(state.items)
      for(const item of state.items){
        for(const key of ['parent','domain']){
          if(item[key]&&!classes.has(item[key])){state.unresolved.push({pack:item.evidence?.[0]??'schema',text:`${item.id} ${key} referenced undefined class ${item[key]}; reference removed`});delete item[key]}
        }
        if(item.range&&item.kind==='relation'&&!classes.has(item.range)){state.unresolved.push({pack:item.evidence?.[0]??'schema',text:`${item.id} range referenced undefined class ${item.range}; reference removed`});delete item.range}
        if(item.range&&item.kind==='field'&&!classes.has(item.range)&&!item.range.startsWith(xsd)){state.unresolved.push({pack:item.evidence?.[0]??'schema',text:`${item.id} range referenced unsupported type ${item.range}; reference removed`});delete item.range}
      }
    }
    if(request.mode==='ontology'&&!state.items.length)throw new CaseError('全部批次未发现有证据支持的 Schema，不能生成空本体',422)
    const result=await this.prepare({mode:request.mode==='ontology'?'render-schema':'render-facts',items:state.items,facts:state.facts,anchors},signal)
    if(request.mode==='facts')for(const fact of result.facts)fact.conflict=result.facts.some(other=>other!==fact&&other.row[0]===fact.row[0]&&other.row[1]===fact.row[1]&&other.row[2]!==fact.row[2]&&fact.row[1]!==`<${rdfType}>`)
    if(request.mode==='ontology')writeFileSync(join(spec.root,'schema.ttl'),result.ttl)
    progress?.({id:`code-${request.mode}`,title:request.mode==='ontology'?'代码本体已生成':'代码实例已抽取',status:'succeeded',completed:spec.packs.length,total:spec.packs.length})
    return {...result,codeStats:spec.stats,unresolved:state.unresolved,conflicts:state.conflicts,artifact:request.mode==='ontology'?'schema.ttl':undefined}
  }
  async close(){for(const c of this.controllers.values())c.abort();await Promise.allSettled([...this.jobs.values()]);this.unregister()}
}
