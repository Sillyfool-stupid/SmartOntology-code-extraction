import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CodeOntology, codeWorker, locateSourceQuote, splitSourceText } from '../plugins/code-extraction/ontology.js'

function fixture(t,ask,packs=[{id:'material:1',materialId:'material',text:'struct Order { int paid; };',locator:'order.c，第 1 行',file:'order.c',nodes:[],edges:[]}],config={},extra={}) {
  const root=mkdtempSync(join(tmpdir(),'code-ontology-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const prompts={schema:'schema',align:'align',facts:'facts'}
  writeFileSync(join(root,'execution.json'),JSON.stringify({root,session:'code-session',prompts,background:'Order business',config:{contextTokens:32768,inputBudget:16000,outputTokens:4096,concurrency:2,...config},packs,stats:{packs:packs.length},...extra}))
  writeFileSync(join(root,'spec.json'),JSON.stringify({execution:join(root,'execution.json')}))
  const ontology=new CodeOntology({list:()=>[]},{runs:{register:()=>()=>{}}},{ask,prepare:codeWorker})
  return {ontology,root,request:{mode:'ontology',questions:'关注订单',materials:[{type:'application/x-smart-ontology-execution',path:join(root,'spec.json')}]},model:{url:'http://fixture',model:'fixture',key:''}}
}
const answer=data=>({items:[{id:'Order',kind:'class',label:'订单',definition:'代码中的订单',evidence:[data.evidence.id],quote:'Order'}],unresolved:[]})

test('code ontology validates evidence, writes one TTL, and resumes completed batches without duplicate model requests',async t=>{
  let calls=0
  const f=fixture(t,async(_system,data)=>{calls++;return answer(data)})
  const first=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.match(first.ttl,/rdfs:label "order"/);assert.equal(first.elements.length,1)
  assert.equal(readFileSync(join(f.root,'schema.ttl'),'utf8'),first.ttl)
  await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.equal(calls,1)
  const invalid=fixture(t,async(_system,data)=>({...answer(data),items:[{...answer(data).items[0],evidence:['invented']}]}))
  await assert.rejects(invalid.ontology.run(invalid.request,new AbortController().signal,invalid.model),/证据/)
})

test('later batch failure preserves earlier checkpoints and retries only the failed work',async t=>{
  let fail=true,firstCalls=0
  const packs=[1,2].map(i=>({id:`material:${i}`,materialId:'material',text:`Order ${i}`,locator:`order.c，第 ${i} 行`,file:'order.c',nodes:[],edges:[]}))
  const f=fixture(t,async(system,data)=>{
    if(system==='align')return {aliases:[],conflicts:[]}
    if(data.evidence.id==='material:1')firstCalls++
    if(fail&&data.evidence.id==='material:2')throw new Error('model unavailable')
    return answer(data)
  },packs)
  await assert.rejects(f.ontology.run(f.request,new AbortController().signal,f.model),/unavailable/)
  fail=false
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.equal(firstCalls,1);assert.deepEqual(result.elements[0].evidence,['material:1','material:2'])
})

test('truncated code tasks split to recover and cancellation prevents model calls',async t=>{
  let calls=0
  const f=fixture(t,async(_system,data)=>{calls++;if(data.evidence.text.length>120)throw Object.assign(new Error('length'),{split:true});return {items:[],unresolved:[]}},[{id:'m:1',materialId:'m',text:'x'.repeat(300),locator:'x.c，第 1 行',file:'x.c',nodes:[],edges:[]}])
  await assert.rejects(f.ontology.run(f.request,new AbortController().signal,f.model),/未发现/)
  assert.ok(calls>1)
  const controller=new AbortController();controller.abort();const before=calls
  await assert.rejects(f.ontology.run(f.request,controller.signal,f.model));assert.equal(calls,before)
})

test('model budget rejects an oversized request before any network call',async t=>{
  const f=fixture(t,async()=>{})
  await assert.rejects(f.ontology.request('s'.repeat(2000),{},new AbortController().signal,f.model,{inputBudget:1000,outputTokens:1000}),/预算/)
})

test('ontology model timeout is configurable and reports the actual limit',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original})
  globalThis.fetch=async(_url,options)=>new Promise((_resolve,reject)=>{
    options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true})
  })
  const f=fixture(t,async()=>{})
  await assert.rejects(
    f.ontology.request('system',{},new AbortController().signal,f.model,{inputBudget:16000,outputTokens:1024,timeoutMs:20}),
    /20 毫秒/,
  )
})

test('field ranges distinguish C/XSD scalars, same-batch classes and unknown types',async t=>{
  const f=fixture(t,async(_system,data)=>({items:[
    {id:'Container',kind:'class',label:'容器',definition:'源码结构',evidence:[data.evidence.id],quote:'Order'},
    {id:'State',kind:'class',label:'状态',definition:'源码枚举',evidence:[data.evidence.id],quote:'Order'},
    {id:'Container_id',kind:'field',label:'标识',definition:'整数标识',parent:'Container',domain:'Container',range:'xsd:int',evidence:[data.evidence.id],quote:'Order'},
    {id:'Container_version',kind:'field',label:'版本',definition:'无符号版本',parent:'Container',domain:'Container',range:'xsd:unsignedInt',evidence:[data.evidence.id],quote:'Order'},
    {id:'Container_state',kind:'field',label:'状态',definition:'状态引用',parent:'Container',domain:'Container',range:'State',evidence:[data.evidence.id],quote:'Order'},
    {id:'Container_mystery',kind:'field',label:'未知值',definition:'未识别范围',parent:'Container',domain:'Container',range:'vendor:opaque',evidence:[data.evidence.id],quote:'Order'},
    {id:'Container_parentOnly',kind:'field',label:'父类归属',definition:'仅返回父类',parent:'Container',range:'xsd:int',evidence:[data.evidence.id],quote:'Order'},
    {id:'Container_inferred',kind:'field',label:'标识归属',definition:'从符号前缀推断归属',range:'xsd:string',evidence:[data.evidence.id],quote:'Order'},
  ],unresolved:[]}))
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.match(result.ttl,/rdfs:range xsd:int/)
  assert.match(result.ttl,/rdfs:range xsd:unsignedInt/)
  assert.match(result.ttl,/urn:code-ontology:concept:State/)
  assert.ok(result.unresolved.some(item=>/vendor:opaque/.test(item.text)))
  assert.doesNotMatch(result.ttl,/Container_id> a owl:DatatypeProperty[\\s\\S]*?rdfs:subClassOf/)
  assert.match(result.ttl,/Container_parentOnly> a owl:DatatypeProperty[\s\S]*?rdfs:domain <urn:code-ontology:concept:Container>/)
  assert.match(result.ttl,/Container_inferred> a owl:DatatypeProperty[\s\S]*?rdfs:domain <urn:code-ontology:concept:Container>/)
})

test('evidence quotes can span split boundaries and request splitting preserves complete lines',()=>{
  const source='if (record->load_port_id < 1 ||\n    record->load_port_id > 99999) {\n    return EQ_LIMIT;\n}'
  assert.equal(locateSourceQuote(source,'record->load_port_id < 1 || record->load_port_id > 99999'),'record->load_port_id < 1 ||\n    record->load_port_id > 99999')
  assert.equal(locateSourceQuote(source,'record->load_port_id > 99999'),'record->load_port_id > 99999')
  assert.equal(locateSourceQuote(source,'record->load_port_id ... 99999'),null)
  const wrapped='    TRY(gas_line_set_target_flow_sccm(&cell->gas, cell->recipe.gas_flow_sccm));'
  assert.equal(locateSourceQuote(wrapped,'gas_line_set_target_flow_sccm(&cell->gas, cell->recipe.gas_flow_sccm);'),wrapped.trim())
  const [left,right]=splitSourceText(`${'a'.repeat(60)}\n${'b'.repeat(60)}\n`)
  assert.ok(left.endsWith('\n'))
  assert.equal(left+right,`${'a'.repeat(60)}\n${'b'.repeat(60)}\n`)
})

test('a single unlocatable quote is recorded and skipped without failing valid items',async t=>{
  const f=fixture(t,async(_system,data)=>({items:[
    {id:'Order',kind:'class',label:'订单',definition:'有效条目',evidence:[data.evidence.id],quote:'Order'},
    {id:'Invented',kind:'class',label:'虚构',definition:'无效引文',evidence:[data.evidence.id],quote:'not-present'},
  ],unresolved:[]}))
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.equal(result.elements.length,1)
  assert.ok(result.unresolved.some(item=>/Invented.*skipped/.test(item.text)))
})

test('producer pool stages independent packs and one ordered merger combines them',async t=>{
  const packs=[1,2,3,4].map(i=>({id:`material:${i}`,materialId:'material',text:`Order ${i}`,locator:`order.c，第 ${i} 行`,file:'order.c',nodes:[],edges:[]}))
  let active=0,maxActive=0
  const f=fixture(t,async(system,data)=>{
    if(system==='align')return {aliases:[],conflicts:[],unresolved:[]}
    active++;maxActive=Math.max(maxActive,active)
    await new Promise(resolve=>setTimeout(resolve,40))
    active--
    return answer(data)
  },packs,{concurrency:2})
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.ok(maxActive>=2)
  assert.equal(result.elements.length,1)
  const staging=join(f.root,'staging')
  const directories=readdirSync(staging)
  assert.equal(directories.length,1)
  assert.equal(readdirSync(join(staging,directories[0])).filter(name=>name.endsWith('.json')).length,4)
})

test('all candidates in a pack are sent to one alignment request',async t=>{
  const packs=[1,2].map(i=>({id:`material:${i}`,materialId:'material',text:'Order State',locator:`order.c，第 ${i} 行`,file:'order.c',nodes:[],edges:[]}))
  let alignCalls=0,alignItems=0
  const f=fixture(t,async(system,data)=>{
    if(system==='align'){alignCalls++;alignItems=data.items.length;return {aliases:[],conflicts:[],unresolved:[]}}
    return {items:[{id:'Order',kind:'class',label:'Order',definition:'Order record',module:'domain',evidence:[data.evidence.id],quote:'Order'},{id:`State${data.evidence.id.split(':').at(-1)}`,kind:'class',label:'State',definition:'State record',module:'domain',evidence:[data.evidence.id],quote:'State'}],unresolved:[]}
  },packs,{concurrency:1})
  await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.equal(alignCalls,1)
  assert.equal(alignItems,2)
})

test('alignment may map to an existing concept outside the per-pack registry subset',async t=>{
  const packs=[
    {id:'material:1',materialId:'material',text:'Temperature Unrelated',locator:'one.c，第 1 行',file:'one.c',nodes:[],edges:[]},
    {id:'material:2',materialId:'material',text:'Control Unrelated',locator:'two.c，第 1 行',file:'two.c',nodes:[],edges:[]},
  ]
  const f=fixture(t,async(system,data)=>{
    if(system==='align')return {aliases:[{from:'TemperatureControl',to:'urn:code-ontology:concept:Temperature',reason:'same component'}],conflicts:[],unresolved:[]}
    if(data.evidence.id==='material:1')return {items:[
      {id:'Temperature',kind:'class',label:'Temperature',definition:'Temperature component',module:'domain',evidence:[data.evidence.id],quote:'Temperature'},
      {id:'Unrelated',kind:'class',label:'Unrelated',definition:'Unrelated concept',module:'domain',evidence:[data.evidence.id],quote:'Unrelated'},
    ],unresolved:[]}
    return {items:[{id:'TemperatureControl',kind:'class',label:'Temperature Control',definition:'Temperature component',module:'domain',evidence:[data.evidence.id],quote:'Control'}],unresolved:[]}
  },packs,{concurrency:1})
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  const temperature=result.elements.find(item=>item.id.endsWith('Temperature'))
  assert.deepEqual(temperature.evidence,['material:1','material:2'])
  assert.equal(result.elements.some(item=>item.id.endsWith('TemperatureControl')),false)
})

test('a later batch with a conflicting kind is skipped and recorded instead of failing the run',async t=>{
  const packs=[1,2].map(i=>({id:`material:${i}`,materialId:'material',text:'Order',locator:`order.c，第 ${i} 行`,file:'order.c',nodes:[],edges:[]}))
  const f=fixture(t,async(system,data)=>{
    if(system==='align')return {aliases:[],conflicts:[],unresolved:[]}
    return {items:[data.evidence.id==='material:1'
      ?{id:'Order',kind:'class',label:'Order',definition:'Order record',module:'domain',evidence:[data.evidence.id],quote:'Order'}
      :{id:'Order',kind:'field',label:'Order value',definition:'Conflicting field',module:'domain',evidence:[data.evidence.id],quote:'Order'}],unresolved:[]}
  },packs,{concurrency:1})
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.equal(result.elements.length,1)
  assert.ok(result.conflicts.some(item=>/existing concept is class/.test(item.text)))
})

test('undefined class references are removed before final Schema rendering',async t=>{
  const f=fixture(t,async(_system,data)=>({items:[
    {id:'Interlock',kind:'class',label:'Interlock',definition:'Interlock record',module:'domain',evidence:[data.evidence.id],quote:'Order'},
    {id:'InterlockReferencesGhost',kind:'relation',label:'references ghost',definition:'A relation with an undefined target',module:'domain',relationType:'references',domain:'Interlock',range:'InterlockId',evidence:[data.evidence.id],quote:'Order'},
  ],unresolved:[]}))
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.ok(result.unresolved.some(item=>/InterlockId.*removed/.test(item.text)))
  assert.doesNotMatch(result.ttl,/InterlockId/)
})

test('document candidates merge after code extraction without entering the code prompt',async t=>{
  let received
  const f=fixture(t,async(system,data)=>{
    if(system==='align')return {aliases:[],conflicts:[],unresolved:[]}
    received=data
    return answer(data)
  },undefined,{}, {documentCandidates:[{id:'urn:code-ontology:concept:Payment',kind:'class',label:'Payment',definition:'Payment candidate from documents',module:'domain',sourceType:'document',verificationStatus:'unverified',confidence:'high',evidence:['doc:1']}]})
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.equal(received.documentFacts,undefined)
  assert.equal(result.elements.some(item=>item.id.endsWith(':Payment')),true)
})

test('English schema normalization enforces controlled relation types',async t=>{
  const f=fixture(t,async(_system,data)=>({items:[
    {id:'SensorStore',kind:'class',label:'SensorStore',definition:'Sensor record store',module:'domain',evidence:[data.evidence.id],quote:'Order'},
    {id:'Sensor',kind:'class',label:'Sensor',definition:'Sensor record',module:'domain',evidence:[data.evidence.id],quote:'Order'},
    {id:'SensorStoreContainsSensor',kind:'relation',label:'包含传感器',definition:'传感器存储包含传感器',module:'领域',sourceName:'sensor_store_insert',relationType:'contains',domain:'SensorStore',range:'Sensor',evidence:[data.evidence.id],quote:'Order'},
  ],unresolved:[]}))
  const result=await f.ontology.run(f.request,new AbortController().signal,f.model)
  assert.match(result.ttl,/rdfs:label "contains sensor"/)
  assert.match(result.ttl,/ns1:module "domain"/)
  assert.match(result.ttl,/ns1:relationType "contains"/)
  assert.doesNotMatch(result.ttl,/包含传感器/)
})

test('code worker preserves UTF-8 characters across stdout chunk boundaries',async()=>{
  const items=Array.from({length:1200},(_,index)=>({id:`urn:code-ontology:concept:Sensor${index}`,kind:'class',label:'传感器',definition:`中文说明 ${index} ${'设备状态'.repeat(8)}`,module:'domain',evidence:['material:1'],quote:'struct'}))
  const result=await codeWorker({mode:'render-schema',items,facts:[],anchors:[]},new AbortController().signal)
  assert.equal(result.elements.length,1200)
  assert.match(result.ttl,/传感器/)
  assert.doesNotMatch(result.ttl,/\uFFFD/)
})
