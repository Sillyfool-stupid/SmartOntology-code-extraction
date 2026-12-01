import assert from 'node:assert/strict'
import { test } from 'node:test'
import { modelFetch, modelJson } from '../plugins/workbench/models.js'

test('retry only resets before TLS; never replay uncertain model requests', async t => {
  const original=globalThis.fetch
  t.after(()=>{globalThis.fetch=original})
  let calls=0
  globalThis.fetch=async()=>{
    if(++calls===1)throw new TypeError('fetch failed',{cause:{code:'ECONNRESET',message:'Client network socket disconnected before secure TLS connection was established'}})
    return new Response('{}')
  }
  assert.equal((await modelFetch('https://fixture',{})).status,200)
  assert.equal(calls,2)
  calls=0
  globalThis.fetch=async()=>{calls++;throw new TypeError('fetch failed',{cause:{code:'ECONNRESET',message:'read ECONNRESET'}})}
  await assert.rejects(modelFetch('https://fixture',{}),/连接被重置.*ECONNRESET/)
  assert.equal(calls,1)
  const controller=new AbortController();controller.abort(new Error('user cancelled'))
  await assert.rejects(modelFetch('https://fixture',{signal:controller.signal}),/user cancelled/)
})

test('document generation accepts split SSE chunks and rejects truncated output',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original})
  let reason='stop'
  globalThis.fetch=async(_url,options)=>{
    const body=JSON.parse(options.body);assert.equal(body.stream,true);assert.equal(body.max_tokens,8192)
    const data='data: '+JSON.stringify({choices:[{delta:{content:'{"text":"已完成"}'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:reason}]})+'\n\ndata: [DONE]\n\n'
    const encoded=new TextEncoder().encode(data)
    return new Response(new ReadableStream({start(c){c.enqueue(encoded.slice(0,37));c.enqueue(encoded.slice(37));c.close()}}),{headers:{'Content-Type':'text/event-stream'}})
  }
  const model={url:'https://fixture',model:'test',key:'secret'}
  assert.deepEqual(await modelJson('system',{},undefined,model),{text:'已完成'})
  reason='length'
  await assert.rejects(modelJson('system',{},undefined,model),/长度上限/)
})

test('document generation honors a larger output budget and marks truncation for splitting',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original})
  globalThis.fetch=async(_url,options)=>{
    assert.equal(JSON.parse(options.body).max_tokens,16384)
    return new Response('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'length'}],usage:{completion_tokens:16384,completion_tokens_details:{reasoning_tokens:12000}}})+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}})
  }
  await assert.rejects(modelJson('system',{},undefined,{url:'https://fixture',model:'test',key:''},{maxTokens:16384}),error=>{
    assert.equal(error.split,true);assert.equal(error.finishReason,'length');assert.equal(error.usage.completion_tokens,16384);return true
  })
})

test('model probing can use a non-streaming JSON response',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original})
  globalThis.fetch=async(_url,options)=>{
    const body=JSON.parse(options.body)
    assert.equal(body.stream,false)
    return new Response(JSON.stringify({choices:[{message:{content:'{"ok":true}'},finish_reason:'stop'}]}),{headers:{'Content-Type':'application/json'}})
  }
  assert.deepEqual(await modelJson('system',{},undefined,{url:'https://fixture',model:'test',key:''},{stream:false}),{ok:true})
})

test('model requests honor a per-call timeout',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original})
  globalThis.fetch=async(_url,options)=>new Promise((_resolve,reject)=>{
    options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true})
  })
  await assert.rejects(modelJson('system',{},undefined,{url:'https://fixture',model:'test',key:''},{timeoutMs:20}),/20 毫秒/)
})
