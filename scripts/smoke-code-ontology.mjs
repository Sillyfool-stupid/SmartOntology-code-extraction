import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const exec=promisify(execFile)
const {chromium}=await import(process.env.SMART_ONTOLOGY_PLAYWRIGHT?pathToFileURL(process.env.SMART_ONTOLOGY_PLAYWRIGHT).href:'playwright')
const temp=mkdtempSync(join(tmpdir(),'code-ontology-browser-'))
const container=`so-code-verify-${Date.now()}`
const engines=process.env.SMART_ONTOLOGY_CODE_ENGINES_PATH??'D:/tools/joern-linux'
writeFileSync(join(temp,'order.c'),'struct Order { int order_id; int paid; };\nvoid pay_order(struct Order *order) { order->paid = 1; }\n'+Array.from({length:200},(_,i)=>`// Order module evidence ${i}: static structure only\n`).join(''))
let calls=0,activeCalls=0,maxActiveCalls=0,browser,page,output=''
const model=createServer(async(req,res)=>{
  activeCalls++;maxActiveCalls=Math.max(maxActiveCalls,activeCalls)
  try{
    let raw='';for await(const b of req)raw+=b
    const body=JSON.parse(raw);calls++
    await new Promise(resolve=>setTimeout(resolve,50))
    assert.ok(Buffer.byteLength(JSON.stringify(body.messages))<=65536,'request input budget exceeded')
    assert.equal(body.max_tokens,16384)
    const system=body.messages[0].content,data=JSON.parse(body.messages[1].content)
    let answer
    if(system.includes('concept-alignment assistant'))answer={aliases:[],conflicts:[],unresolved:[]}
    else if(system.includes('business-instance extraction assistant'))answer={facts:[{subject:'order_static',predicate:'rdf:type',object:'urn:code-ontology:concept:Order',evidence:[data.evidence.id],quote:'Order',literal:false}],unresolved:[]}
    else answer={items:[{id:'Order',kind:'class',label:'Order',definition:'Order structure from source code',module:'domain',sourceName:'Order',evidence:[data.evidence.id],quote:'Order'}],unresolved:[]}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(answer)}}]}))
  }catch(error){res.writeHead(500).end(String(error))}
  finally{activeCalls--}
})
model.listen(0,'0.0.0.0');await once(model,'listening')
try{
  const docker=spawn('docker',['run','--rm','--name',container,'-p','127.0.0.1:3093:3081','--mount',`type=bind,source=${engines},target=/opt/code-engines,readonly`,'--mount',`type=bind,source=${temp},target=/source,readonly`,'-e','SMART_ONTOLOGY_PUBLIC_URL=http://127.0.0.1:3093/','-e','JOERN_HOME=/opt/code-engines/joern-cli','-e','JAVA_HOME=/opt/code-engines/jdk','-e',`SMART_ONTOLOGY_MODEL_URL=http://host.docker.internal:${model.address().port}/v1`,'-e','SMART_ONTOLOGY_MODEL_NAME=fixture','-e','SMART_ONTOLOGY_MODEL_KEY=','-e','SMART_ONTOLOGY_MINERU_URL=','smart-ontology:0.1.0-linux-amd64'],{stdio:['ignore','pipe','pipe']})
  docker.stdout.on('data',b=>output+=b);docker.stderr.on('data',b=>output+=b)
  await new Promise((resolve,reject)=>{const timer=setInterval(()=>{if(output.match(/dsh web: http[^\s]+/)){clearInterval(timer);resolve()}},250);setTimeout(()=>{clearInterval(timer);reject(new Error('isolated Docker startup timed out'))},60000).unref();docker.once('exit',()=>reject(new Error('isolated Docker exited')))})
  const port=(await exec('docker',['port',container,'3081'])).stdout.trim().split(':').at(-1)
  const url=new URL(output.match(/dsh web: (http[^\s]+)/)[1]);url.port=port
  browser=await chromium.launch({executablePath:process.env.SMART_ONTOLOGY_CHROME,headless:true})
  page=await browser.newPage({viewport:{width:1440,height:1100}});page.setDefaultTimeout(20000)
  const errors=[];page.on('pageerror',e=>errors.push(e.message))
  await page.goto(url.href)
  const welcome=page.getByRole('button',{name:/^(Continue|继续)$/})
  await welcome.waitFor({timeout:30000})
  for(let attempt=0;attempt<5;attempt++){
    if(!await welcome.isVisible())break
    await welcome.click({timeout:3000}).catch(async error=>{if(await welcome.isVisible()&&await welcome.isEnabled())throw error})
    await welcome.waitFor({state:'hidden',timeout:30000}).catch(()=>{})
  }
  await page.getByText('代码提取',{exact:true}).first().click()
  await page.getByRole('button',{name:'新建代码提取',exact:true}).click()
  await page.getByLabel('提取名称',{exact:true}).fill('代码本体验收')
  await page.getByRole('button',{name:'创建并继续',exact:true}).click()
  await page.getByLabel('代码仓路径',{exact:true}).fill('/source')
  await page.getByRole('button',{name:'校验路径并保存',exact:true}).click()
  await page.getByText('仓库路径已校验，材料设置已保存。',{exact:true}).waitFor()
  await page.getByRole('button',{name:'确认材料并继续',exact:true}).click()
  await page.getByRole('button',{name:'跳过文档，进入下一步',exact:true}).click()
  await page.getByRole('button',{name:'4 本体运行',exact:true}).click()
  const steps=page.getByRole('navigation',{name:'代码提取步骤'})
  assert.equal(await steps.getByRole('button').count(),7)
  assert.equal(await steps.getByRole('button',{name:'5 Schema 审阅',exact:true}).isDisabled(),true)
  assert.equal(await steps.getByRole('button',{name:'6 语义覆盖与质量',exact:true}).isDisabled(),true)
  assert.equal(await steps.getByRole('button',{name:'7 实例抽取',exact:true}).isDisabled(),true)
  await page.getByLabel('抽取工具',{exact:true}).selectOption('cpg')
  assert.deepEqual(await page.getByLabel('抽取工具',{exact:true}).locator('option').allTextContents(),['joern-ast','joern-cfg','joern-cpg'])
  await page.getByRole('button',{name:'开始本体抽取',exact:true}).click()
  await page.waitForFunction(()=>!document.querySelector('nav[aria-label="代码提取步骤"] button:nth-child(5)')?.disabled,{},{timeout:180000})
  await page.getByRole('timer').filter({hasText:'处理耗时'}).waitFor()
  const state=await page.evaluate(async()=>{const list=await(await fetch('/api/smart-ontology/code-extractions')).json();return (await(await fetch('/api/smart-ontology/code-extractions?session='+list.tasks[0].session)).json()).task})
  assert.ok(state.ontology.stats.packs>1,'fixture must span multiple evidence packs')
  assert.ok(maxActiveCalls>=2,'default concurrency must allow overlapping model calls')
  const artifact=await page.request.get(new URL('/api/smart-ontology/code-extractions/schema.ttl?session='+state.session,url).href)
  assert.equal(artifact.status(),200);assert.match(await artifact.text(),/rdfs:label "Order"/)
  const cases=await page.evaluate(async()=>(await(await fetch('/api/smart-ontology')).json()).cases)
  assert.equal(cases.length,0,'internal code state must not appear as an ordinary case')
  await page.getByRole('button',{name:'5 Schema 审阅',exact:true}).click()
  await page.getByRole('heading',{name:'代码本体审阅',exact:true}).waitFor()
  await page.getByRole('heading',{name:'Schema 审阅',exact:true}).waitFor()
  await page.getByText('正在排布图谱…',{exact:true}).waitFor({state:'hidden',timeout:30000})
  if(process.env.SMART_ONTOLOGY_SCREENSHOT)await page.screenshot({path:process.env.SMART_ONTOLOGY_SCREENSHOT,fullPage:true})
  assert.equal(await page.getByRole('tablist',{name:'本体构建流程'}).getByRole('tab').count(),7)
  await page.getByRole('tab',{name:'4 本体运行',exact:true}).click()
  await page.getByRole('heading',{name:'本体运行',exact:true}).waitFor()
  await page.getByRole('button',{name:'6 语义覆盖与质量',exact:true}).click()
  await page.getByRole('tab',{name:'6 语义覆盖与质量',exact:true}).waitFor()
  await page.getByRole('button',{name:/运行质量评估|重新评估|^质量评估$/}).first().click()
  await page.getByRole('region',{name:'Schema 质量报告'}).waitFor()
  await page.waitForFunction(async session=>!!(await(await fetch('/api/smart-ontology?review=1&session='+session)).json()).case.schemaQuality,state.ontology.session)
  await page.getByRole('tab',{name:'5 Schema 审阅',exact:true}).click()
  await page.getByRole('button',{name:'定稿 Schema',exact:true}).click()
  await page.getByRole('tab',{name:'7 实例抽取',exact:true}).click()
  await page.getByRole('button',{name:'抽取实例',exact:true}).click()
  let review
  const deadline=Date.now()+60000
  while(Date.now()<deadline){
    review=await page.evaluate(async session=>(await(await fetch('/api/smart-ontology?review=1&session='+session,{cache:'no-store'})).json()).case,state.ontology.session)
    const run=review.runs.findLast(r=>r.mode==='facts')
    if(run?.status==='failed')throw new Error(run.error)
    if(run?.status==='succeeded'&&run.result)break
    await new Promise(resolve=>setTimeout(resolve,300))
  }
  const factsRun=review.runs.findLast(r=>r.mode==='facts'&&r.status==='succeeded')
  assert.ok(factsRun?.result?.facts?.length>0,JSON.stringify(review.runs))
  assert.equal(factsRun.schemaId,review.schemas.at(-1).id)
  assert.ok(review.schemaQuality)
  await page.getByRole('button',{name:'返回代码提取',exact:true}).click()
  await page.getByRole('button',{name:'7 实例抽取',exact:true}).click()
  await page.getByRole('tab',{name:'7 实例抽取',exact:true}).waitFor()
  assert.equal(errors.length,0,errors.join('\n'))
  console.log(`Verified real Joern, ${state.ontology.stats.packs} bounded source packs, TTL, reused Schema review/quality and frozen-schema instance extraction; ${calls} mock model calls. No production models or volumes used.`)
}catch(error){console.error(output.replace(/token=[^\s]+/g,'token=[REDACTED]'));if(page){console.error((await page.locator('body').innerText()).slice(-5000));if(process.env.SMART_ONTOLOGY_SCREENSHOT)await page.screenshot({path:process.env.SMART_ONTOLOGY_SCREENSHOT,fullPage:true})}throw error}
finally{await browser?.close();await exec('docker',['rm','-f',container]).catch(()=>{});model.close();rmSync(temp,{recursive:true,force:true})}
