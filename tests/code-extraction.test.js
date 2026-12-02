import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ExtractionService, mergeDocumentFacts, renderDocumentPrompt } from '../plugins/code-extraction/service.js'
import { buildDocumentCandidates, mergeDocumentCandidates, renderCandidateTurtle } from '../plugins/code-extraction/candidates.js'
import { validateRepository, scanRepository } from '../plugins/code-extraction/repository.js'
import { CaseStore } from '../plugins/workbench/store.js'
import { assertWorkspaceSession } from '../plugins/workbench/workspace-links.js'

function fixture(t, options={}) {
  const root=mkdtempSync(join(tmpdir(),'code-extraction-')), repo=join(root,'repo')
  mkdirSync(repo)
  let calls=0
  const models={resolve:async()=>({source:'environment',model:'fixture',url:'http://fixture',key:''})}
  const service=new ExtractionService(join(root,'data'),models,{ask:async(_system,data)=>{calls++;return factAnswer(data)},...options})
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true})})
  const task=service.create('session-1',{title:'订单服务',description:'Focus on order module'})
  return {service,repo,root,id:task.id,calls:()=>calls}
}
const factAnswer=(data,statement='Repository module identified from supplied documentation')=>({facts:[{type:'module',subject:'Repository',predicate:'contains',object:'Module',statement,tags:['repository','module'],evidence:[data.records[0].id],confidence:'high'}],unresolved:[]})
async function waitFor(service,id,predicate) {
  const end=Date.now()+5000
  while(Date.now()<end) {const task=service.require(id);if(predicate(task))return task;await new Promise(r=>setTimeout(r,10))}
  throw new Error('Timed out waiting for extraction')
}
async function saved(f,scanEnabled=false) {const task=f.service.require(f.id);return f.service.update(f.id,{version:task.version,path:f.repo,scanEnabled})}

test('code extraction creates independently, validates paths and skips empty input without model calls',async t=>{
  const f=fixture(t)
  assert.equal(f.service.create('session-1',{title:'重复提交'}).id,f.id)
  await assert.rejects(f.service.update(f.id,{version:1,path:'relative/path'}),/绝对/)
  let task=await saved(f)
  task=await f.service.confirm(f.id,{version:task.version})
  assert.equal(task.stage,'documents');assert.equal(task.runs.length,0)
  task=f.service.skip(f.id)
  assert.equal(task.result.status,'readyWithoutDocuments');assert.equal(f.calls(),0)
  assert.equal(f.service.fromSession('session-1').id,f.id)
})

test('uploaded source files replace the repository path and remain available for extraction',async t=>{
  const f=fixture(t)
  let task=f.service.require(f.id)
  task=await f.service.uploadSource(f.id,{
    version:task.version,title:'上传源码任务',description:'Focus on uploaded source',
    files:[
      {name:'main.c',bytes:Buffer.from('int main(void) { return 0; }\n')},
      {name:'service.h',bytes:Buffer.from('#pragma once\nvoid run(void);\n')},
      {name:'README.md',bytes:Buffer.from('ignored')},
    ],
    paths:['fixture/src/main.c','fixture/include/service.h','fixture/README.md'],
  })
  assert.equal(task.sourceType,'upload')
  assert.equal(task.repository.source,'upload')
  assert.equal(task.repository.name,'fixture')
  assert.equal(task.repository.fileCount,2)
  assert.equal(task.repository.skippedCount,1)
  assert.ok(task.repository.path.startsWith(join(f.root,'data','sources',f.id)))
  assert.equal(f.service.list().find(item=>item.id===f.id).sourceType,'upload')
  task=await f.service.confirm(f.id,{version:task.version})
  assert.equal(task.stage,'documents')
  assert.equal(task.runs.length,0)
  task=f.service.skip(f.id)
  assert.equal(task.result.status,'readyWithoutDocuments')
  assert.equal(f.calls(),0)
})

test('source uploads reject traversal, duplicate paths, unsupported content and invalid UTF-8 atomically',async t=>{
  const f=fixture(t)
  const version=()=>f.service.require(f.id).version
  await assert.rejects(f.service.uploadSource(f.id,{version:version(),files:[{bytes:Buffer.from('int x;')}],paths:['../escape.c']}),/上级目录/)
  await assert.rejects(f.service.uploadSource(f.id,{version:version(),files:[{bytes:Buffer.from('int x;')},{bytes:Buffer.from('int y;')}],paths:['src/a.c','src/a.c']}),/重复/)
  await assert.rejects(f.service.uploadSource(f.id,{version:version(),files:[{bytes:Buffer.from('not source')}],paths:['notes.txt']}),/没有可上传/)
  await assert.rejects(f.service.uploadSource(f.id,{version:version(),files:[{bytes:Buffer.from([0xff,0xfe])}],paths:['src/bad.c']}),/UTF-8/)
  assert.equal(f.service.require(f.id).repository,null)
})

test('repository scan applies Git ignores, excludes dependencies, freezes document bytes and deduplicates uploads',async t=>{
  const f=fixture(t)
  execFileSync('git',['init',f.repo],{windowsHide:true,stdio:'ignore'})
  execFileSync('git',['-C',f.repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture'],{windowsHide:true,stdio:'ignore'})
  writeFileSync(join(f.repo,'.gitignore'),'ignored/\n')
  for(const dir of ['ignored','node_modules','docs'])mkdirSync(join(f.repo,dir))
  writeFileSync(join(f.repo,'ignored','secret.md'),'ignored')
  writeFileSync(join(f.repo,'node_modules','readme.md'),'dependency')
  writeFileSync(join(f.repo,'README.md'),'订单模块负责订单创建。')
  writeFileSync(join(f.repo,'docs','guide.markdown'),'订单关系说明。')
  const scan=await scanRepository(await validateRepository(f.repo))
  assert.deepEqual(scan.files.map(f=>f.name),['README.md','docs/guide.markdown'])
  assert.equal(scan.complete,true)
  await saved(f,true)
  f.service.startScan(f.id)
  let task=await waitFor(f.service,f.id,t=>t.scan.status==='success')
  task=f.service.addUploads(f.id,[{name:'README-upload.md',bytes:Buffer.from('订单模块负责订单创建。')}],task.version)
  task=await f.service.confirm(f.id,{version:task.version})
  const snapshot=task.snapshots.at(-1)
  assert.equal(snapshot.documents.length,2)
  assert.equal(snapshot.documents.find(d=>d.origins.length===2).origins.length,2)
  writeFileSync(join(f.repo,'README.md'),'修改后不应污染快照')
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='draft_ready')
  assert.equal(task.runs.at(-1).parsed.some(d=>d.records.some(r=>r.quote.includes('订单模块负责'))),true)
  assert.equal(task.runs.at(-1).parsed.some(d=>d.records.some(r=>r.quote.includes('修改后'))),false)
  assert.ok(f.calls()>0)
  const prompt=task.prompts.at(-1)
  task=f.service.prompt(f.id,{promptId:prompt.id,promptVersion:prompt.version,text:'用户审阅后的功能结构提示词'},true)
  assert.equal(task.result.promptId,prompt.id)
  assert.throws(()=>f.service.prompt(f.id,{promptId:prompt.id,promptVersion:prompt.version,text:'覆盖确认版本'}),/版本/)
  task=await f.service.update(f.id,{version:task.version,path:f.repo,description:'改变范围',scanEnabled:false})
  assert.equal(task.input,null);assert.equal(task.result,null);assert.equal(task.prompts.length,1)
})

test('changed repository files require rescan and scans must be current before confirmation',async t=>{
  const f=fixture(t)
  writeFileSync(join(f.repo,'README.md'),'first')
  let task=await saved(f,true)
  await assert.rejects(f.service.confirm(f.id,{version:task.version}),/扫描/)
  f.service.startScan(f.id)
  task=await waitFor(f.service,f.id,t=>t.scan.status==='success')
  writeFileSync(join(f.repo,'README.md'),'second version with different size')
  await assert.rejects(f.service.confirm(f.id,{version:task.version}),/变化/)
  assert.equal(f.service.require(f.id).snapshots.length,0)
})

test('partial parsing pauses for a choice and allows generating from successful documents',async t=>{
  const f=fixture(t,{parse:async()=>{throw new Error('OCR unavailable')}})
  let task=await saved(f)
  task=f.service.addUploads(f.id,[{name:'good.txt',bytes:Buffer.from('订单功能说明')},{name:'bad.pdf',bytes:Buffer.from('%PDF- invalid fixture')}],task.version)
  await f.service.confirm(f.id,{version:task.version})
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='needs_attention')
  assert.equal(f.calls(),0);assert.equal(task.runs.at(-1).parsed.filter(d=>d.status==='failed').length,1)
  assert.ok(task.runs.at(-1).finishedAt)
  f.service.startRun(f.id,true)
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='draft_ready')
  assert.equal(task.runs.at(-1).partial,true)
  const compact=f.service.view(task)
  assert.equal(compact.runs.at(-1).parsed[0].records,undefined)
  assert.ok(compact.runs.at(-1).parsed[0].recordCount>0)
})

test('invalid uploads are atomic; selection rejects foreign IDs and stale writes',async t=>{
  const f=fixture(t)
  let task=await saved(f)
  assert.throws(()=>f.service.addUploads(f.id,[{name:'okay.txt',bytes:Buffer.from('okay')},{name:'bad.exe',bytes:Buffer.from('bad')}],task.version),/支持/)
  assert.equal(f.service.require(f.id).documents.length,0)
  task=f.service.addUploads(f.id,[{name:'okay.txt',bytes:Buffer.from('okay')}],task.version)
  assert.throws(()=>f.service.select(f.id,{version:task.version,ids:['foreign']}),/属于/)
  assert.throws(()=>f.service.select(f.id,{version:task.version-1,ids:[]}),/更新/)
  task=f.service.select(f.id,{version:task.version,ids:[]})
  task=await f.service.confirm(f.id,{version:task.version})
  assert.equal(task.runs.length,0)
})

test('cancelling and changing input cannot let an old generation replace the current preparation',async t=>{
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const f=fixture(t,{ask:async(_system,data)=>{await gate;return factAnswer(data,'Delayed legacy fact in English')}})
  t.after(()=>release())
  let task=await saved(f)
  task=f.service.addUploads(f.id,[{name:'readme.md',bytes:Buffer.from('模块功能')}],task.version)
  await f.service.confirm(f.id,{version:task.version})
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='generating')
  const oldRun=task.runs.at(-1)
  task=f.service.select(f.id,{version:task.version,ids:[]})
  task=await f.service.confirm(f.id,{version:task.version})
  task=f.service.skip(f.id)
  assert.equal(task.result.status,'readyWithoutDocuments')
  release()
  task=await waitFor(f.service,f.id,t=>t.runs[0].status==='draft_ready')
  assert.equal(task.result.status,'readyWithoutDocuments')
  assert.notEqual(task.input,oldRun.input)
  assert.equal(task.prompts[0].input,oldRun.input)
})

test('model errors preserve parsed content and cancellation creates a retryable state',async t=>{
  const f=fixture(t,{ask:async()=>{throw new Error('model unavailable')}})
  let task=await saved(f)
  task=f.service.addUploads(f.id,[{name:'readme.md',bytes:Buffer.from('模块功能')}],task.version)
  await f.service.confirm(f.id,{version:task.version})
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='failed')
  assert.match(task.runs.at(-1).error,/model unavailable/)
  assert.ok(task.runs.at(-1).finishedAt)
  assert.ok(task.runs.at(-1).parsed[0].records.length)
  f.service.startRun(f.id)
  task=f.service.require(f.id)
  f.service.cancel(f.id,task.runs.at(-1).id)
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='cancelled')
  assert.equal(task.prompts.length,0)
  assert.ok(task.runs.at(-1).finishedAt)
})

test('document generation splits a length-limited batch and preserves every source',async t=>{
  let splitOnce=true,calls=0
  const f=fixture(t,{ask:async(_system,data)=>{
    calls++
    if(data.records?.length>1&&splitOnce){splitOnce=false;throw Object.assign(new Error('length'),{split:true})}
    return factAnswer(data,`Fact for ${data.records.map(r=>r.id).join(',')}`)
  }})
  let task=await saved(f)
  task=f.service.addUploads(f.id,[{name:'readme.md',bytes:Buffer.from('订单创建流程\n订单支付流程')}],task.version)
  await f.service.confirm(f.id,{version:task.version})
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='draft_ready')
  assert.ok(calls>2)
  assert.match(task.prompts.at(-1).text,/High-level design:/)
})

test('document fact extraction uses English instructions and deterministic prompt rendering',async t=>{
  const systems=[],options=[]
  const f=fixture(t,{ask:async(system,data,_signal,_model,requestOptions)=>{systems.push(system);options.push(requestOptions);return factAnswer(data)}})
  let task=await saved(f)
  task=f.service.addUploads(f.id,[{name:'readme.md',bytes:Buffer.from('Order workflow')}],task.version)
  await f.service.confirm(f.id,{version:task.version})
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='draft_ready')
  assert.ok(systems.length>=1)
  assert.ok(systems.every(system=>/document-fact extraction assistant/.test(system)))
  assert.ok(options.every(option=>option.maxTokens===16384))
  assert.ok(options.every(option=>option.timeoutMs===600000))
  assert.match(task.prompts.at(-1).text,/Document-derived background/)
})

test('document facts deduplicate and rendered prompts remain bounded',async()=>{
  const facts=[
    {type:'module',subject:'Order',predicate:'contains',object:'Payment',statement:'Order contains payment.',tags:['order'],evidence:['doc:1'],confidence:'high'},
    {type:'module',subject:'Order',predicate:'contains',object:'Payment',statement:'Order contains payment.',tags:['payment'],evidence:['doc:2'],confidence:'medium'},
  ]
  const merged=mergeDocumentFacts(facts)
  assert.equal(merged.facts.length,1)
  assert.deepEqual(merged.facts[0].evidence,['doc:1','doc:2'])
  const prompt=renderDocumentPrompt({repository:'fixture',description:'',facts:merged.facts,maxChars:200})
  assert.ok(prompt.length<=200)
  assert.match(prompt,/Evidence: doc:1, doc:2/)
})

test('a non-English fact batch is retried once before generation continues',async t=>{
  let calls=0
  const f=fixture(t,{ask:async(_system,data)=>{
    calls++
    return calls===1?{facts:[{type:'module',subject:'Order',predicate:'contains',object:'Payment',statement:'中文事实',tags:['order'],evidence:[data.records[0].id],confidence:'high'}],unresolved:[]}:factAnswer(data,'English fact')
  }})
  let task=await saved(f)
  task=f.service.addUploads(f.id,[{name:'readme.md',bytes:Buffer.from('Order workflow')}],task.version)
  await f.service.confirm(f.id,{version:task.version})
  task=await waitFor(f.service,f.id,t=>t.runs.at(-1).status==='draft_ready')
  assert.equal(calls,2)
  assert.doesNotMatch(task.prompts.at(-1).text,/中文/)
})

test('high-relevance document facts become provisional TTL candidates and merge into code Schema',()=>{
  const facts=[
    {type:'entity',subject:'Order',predicate:'',object:'',statement:'Order is a business entity.',tags:['order'],evidence:['doc:1'],confidence:'high',ontologyRelevance:'high',ontologyRole:'class'},
    {type:'relation',subject:'Order',predicate:'contains',object:'Payment',statement:'Order contains Payment.',tags:['order','payment'],evidence:['doc:1'],confidence:'high',ontologyRelevance:'high',ontologyRole:'relation'},
  ]
  const candidates=buildDocumentCandidates(facts)
  assert.ok(candidates.some(item=>item.kind==='class'&&item.label==='Order'))
  assert.ok(candidates.some(item=>item.kind==='relation'&&item.relationType==='contains'))
  const ttl=renderCandidateTurtle(candidates)
  assert.match(ttl,/wb:verificationStatus "unverified"/)
  const merged=mergeDocumentCandidates([
    {id:'urn:code-ontology:concept:Order',kind:'class',label:'Order',definition:'Code order',module:'domain',evidence:['code:1']},
    {id:'urn:code-ontology:concept:Payment',kind:'class',label:'Payment',definition:'Code payment',module:'domain',evidence:['code:1']},
  ],candidates)
  assert.equal(merged.items.filter(item=>item.kind==='class').length,2)
  assert.ok(merged.items.some(item=>item.kind==='relation'&&item.domain.endsWith(':Order')&&item.range.endsWith(':Payment')))
  assert.ok(merged.items.find(item=>item.id.endsWith(':Order')).evidence.includes('doc:1'))
})

test('case and extraction sessions remain exclusive while unrelated cases work normally',async t=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-links-'))
  const cases=new CaseStore(root),extractions=new ExtractionService(join(root,'code-extractions'),{})
  t.after(async()=>{cases.close();await extractions.close();rmSync(root,{recursive:true,force:true})})
  extractions.create('extraction-session',{title:'代码任务'})
  cases.create('case-session',{title:'已有案例',questions:''})
  assert.throws(()=>assertWorkspaceSession(root,'extraction-session','case'),/代码提取/)
  assert.throws(()=>assertWorkspaceSession(root,'case-session','extraction'),/案例/)
  assert.doesNotThrow(()=>assertWorkspaceSession(root,'another-session','case'))
  assert.equal(cases.fromSession('case-session').title,'已有案例')
})

test('persisted interrupted work becomes retryable when the service restarts',async t=>{
  const root=mkdtempSync(join(tmpdir(),'extraction-restart-'))
  let service=new ExtractionService(root,{})
  const task=service.create('restart-session',{title:'恢复任务'})
  task.scan={id:'interrupted-scan',status:'scanning'}
  task.runs.push({id:'interrupted-run',status:'generating',parsed:[]})
  service.save(task);await service.close()
  service=new ExtractionService(root,{})
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true})})
  const restored=service.require(task.id)
  assert.equal(restored.scan.status,'failed');assert.match(restored.scan.error,/重启/)
  assert.equal(restored.runs[0].status,'failed')
})

test('code extraction persists independent document and ontology model routes',async t=>{
  const root=mkdtempSync(join(tmpdir(),'code-model-routing-'))
  const seen=[]
  const models={resolve:async selection=>{
    seen.push(selection)
    return {source:selection?.source??'environment',provider:selection?.provider??null,model:selection?.model??'default',url:'http://fixture',key:''}
  }}
  const service=new ExtractionService(join(root,'data'),models)
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true})})
  assert.deepEqual(service.modelRouting(),{version:1,document:null,ontology:null})
  const routing=service.setModelRouting({
    document:{source:'dsh',provider:'gateway',model:'doc-model'},
    ontology:{source:'dsh',provider:'gateway',model:'onto-model'},
  })
  assert.equal(routing.document.model,'doc-model')
  assert.equal(routing.ontology.model,'onto-model')
  await service.resolveModel('document')
  await service.resolveModel('ontology')
  assert.deepEqual(seen,[
    {source:'dsh',provider:'gateway',model:'doc-model'},
    {source:'dsh',provider:'gateway',model:'onto-model'},
  ])
  assert.throws(()=>service.setModelRouting({document:{provider:'',model:'bad'}}),/供应商/)
})
