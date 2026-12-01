import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { textPdf, textDocx } from './fixtures/code-documents.js'
const { chromium } = await import(process.env.SMART_ONTOLOGY_PLAYWRIGHT ? pathToFileURL(process.env.SMART_ONTOLOGY_PLAYWRIGHT).href : 'playwright')

const temp=mkdtempSync(join(tmpdir(),'smoke-code-extraction-'))
const repo=process.cwd().replaceAll('\\','/')
const source=join(temp,'repository'),empty=join(temp,'empty')
mkdirSync(source);mkdirSync(empty)
writeFileSync(join(source,'README.md'),'# Order Service\n订单模块负责创建订单。\n支付模块负责支付。')
const patch=join(temp,'patch.yml')
writeFileSync(patch,readFileSync('cordis.patch.yml','utf8').replaceAll('name: ./plugins/',`name: ${repo}/plugins/`)+'\n'+readFileSync('deploy/linux-amd64/cordis.patch.yml','utf8').replace("!!js dshHomePath('workspace')",JSON.stringify(temp)))
let calls=0
const model=createServer(async(req,res)=>{
  let body='';for await(const b of req)body+=b
  const data=JSON.parse(body);calls++
  const payload=JSON.parse(data.messages.at(-1).content)
  const evidence=payload.records?.[0]?.id
  const answer={facts:[{type:'module',subject:'Order',predicate:'contains',object:'Payment',statement:'Order and payment modules handle order creation and payment.',tags:['order','payment'],evidence:[evidence],confidence:'high'}],unresolved:['Verify payment callback behavior in code.']}
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}))
})
model.listen(0,'127.0.0.1');await once(model,'listening')
const server=spawn(process.execPath,['node_modules/@deepseek-ai/dsh/lib/bin.js','web','--patch',patch,'--host','127.0.0.1','--port','0','--no-open'],{env:{...process.env,DSH_HOME:join(temp,'dsh'),DSH_TELEMETRY_DISABLED:'1',SMART_ONTOLOGY_DATA:join(temp,'data'),SMART_ONTOLOGY_MINERU_URL:'',SMART_ONTOLOGY_MODEL_URL:`http://127.0.0.1:${model.address().port}/v1`,SMART_ONTOLOGY_MODEL_NAME:'fixture',SMART_ONTOLOGY_MODEL_KEY:''}})
server.stdin.end()
let output='',browser,page
server.stdout.on('data',b=>output+=b);server.stderr.on('data',b=>output+=b)
try {
  const url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(`Startup timeout: ${output}`)),60000)
    server.once('error',reject)
    server.stdout.on('data',()=>{const match=output.match(/dsh web: (https?:\/\/[^\s]+)/);if(match){clearTimeout(timer);resolve(match[1])}})
    server.once('exit',code=>{clearTimeout(timer);reject(new Error(`DSH exited ${code}: ${output}`))})
  })
  browser=await chromium.launch({executablePath:process.env.SMART_ONTOLOGY_CHROME,headless:true})
  page=await browser.newPage({viewport:{width:1440,height:1000}})
  page.setDefaultTimeout(15000)
  const errors=[];page.on('pageerror',e=>errors.push(e.message))
  assert.equal((await fetch(`${new URL(url).origin}/api/smart-ontology/code-extractions`)).status,401)
  assert.equal((await fetch(`${new URL(url).origin}/api/smart-ontology/code-extractions/directories`)).status,401)
  await page.goto(url)
  const css=await page.request.get(`${new URL(url).origin}/api/smart-ontology/code-extractions/style.css`)
  assert.equal(css.status(),200)
  assert.match(await css.text(),/ce-primary/)
  await page.getByRole('button',{name:/^(Continue|继续)$/}).click({timeout:5000}).catch(()=>{})
  // The sidebar label may be implemented as a button or another navigation element.
  await page.getByText('代码提取',{exact:true}).first().click()
  await page.getByRole('button',{name:'模型配置',exact:true}).click()
  const modelDialog=page.getByRole('dialog',{name:'代码提取模型配置'})
  await modelDialog.getByLabel('文档事实模型供应商').selectOption({label:'环境变量模型'})
  assert.equal(await modelDialog.getByLabel('文档事实模型 ID').inputValue(),'fixture')
  await modelDialog.getByRole('button',{name:'测试连接',exact:true}).first().click()
  await modelDialog.locator('.ce-model-role').first().getByText(/连接成功/).waitFor()
  await modelDialog.getByLabel('本体抽取模型供应商').selectOption({label:'环境变量模型'})
  await modelDialog.getByRole('button',{name:'测试连接',exact:true}).nth(1).click()
  await modelDialog.locator('.ce-model-role').nth(1).getByText(/连接成功/).waitFor()
  if(process.env.SMART_ONTOLOGY_SCREENSHOT)await page.screenshot({path:process.env.SMART_ONTOLOGY_SCREENSHOT.replace('.png','-models.png')})
  await modelDialog.getByRole('button',{name:'保存模型配置',exact:true}).click()
  const modelRouting=await page.evaluate(async()=> (await (await fetch('/api/smart-ontology/code-extractions/models')).json()).routing)
  assert.equal(modelRouting.document.source,'environment')
  assert.equal(modelRouting.ontology.source,'environment')
  await page.getByRole('button',{name:'新建代码提取',exact:true}).click()
  await page.getByLabel('提取名称',{exact:true}).fill('订单代码提取')
  await page.getByLabel('提取说明（可选）',{exact:true}).fill('梳理订单与支付的功能关系')
  await page.getByRole('button',{name:'创建并继续',exact:true}).click()
  await page.getByLabel('代码仓路径',{exact:true}).fill(source)
  await page.getByRole('button',{name:'浏览',exact:true}).click()
  const directoryDialog=page.getByRole('dialog',{name:'选择代码仓目录'})
  await directoryDialog.getByLabel('浏览目录路径').fill(dirname(source))
  await directoryDialog.getByRole('button',{name:'前往',exact:true}).click()
  await directoryDialog.getByRole('button',{name:'📁 repository',exact:true}).click()
  await page.waitForFunction(source=>document.querySelector('dialog input')?.value===source,source)
  if(process.env.SMART_ONTOLOGY_SCREENSHOT)await page.screenshot({path:process.env.SMART_ONTOLOGY_SCREENSHOT.replace('.png','-directory.png')})
  await directoryDialog.getByRole('button',{name:'选择此目录',exact:true}).click()
  assert.equal(await page.getByLabel('代码仓路径',{exact:true}).inputValue(),source)
  await page.getByRole('button',{name:'浏览',exact:true}).click()
  await page.getByRole('dialog').getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(await page.getByLabel('代码仓路径',{exact:true}).inputValue(),source)
  await page.getByRole('button',{name:'扫描目录中的文档：已关闭',exact:true}).click()
  await page.getByRole('button',{name:'校验路径并保存',exact:true}).click()
  await page.getByRole('button',{name:'校验路径并保存',exact:true}).locator('..').getByRole('status').getByText('仓库路径已校验，材料设置已保存。',{exact:true}).waitFor()
  await page.getByRole('button',{name:'开始扫描',exact:true}).click()
  await page.locator('.ce-documents').getByText('README.md',{exact:false}).waitFor()
  const chooser=page.waitForEvent('filechooser')
  await page.getByRole('button',{name:'上传补充文档',exact:true}).click()
  await (await chooser).setFiles([
    {name:'补充说明.markdown',mimeType:'text/plain',buffer:Buffer.from('支付模块向订单模块回传支付结果。')},
    ...(process.env.SMART_ONTOLOGY_TEST_DOCUMENT_PARSER==='1' ? [
      {name:'系统概览.pdf',mimeType:'application/pdf',buffer:textPdf()},
      {name:'支付说明.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:textDocx()},
    ] : []),
  ])
  await page.getByRole('button',{name:'确认上传',exact:true}).click()
  await page.getByText('文档已上传，请确认本轮输入。',{exact:true}).waitFor()
  const documents=page.locator('section').filter({has:page.getByRole('heading',{name:'本轮文档',exact:true})})
  await documents.getByRole('button',{name:'取消全选',exact:true}).click()
  await documents.getByRole('button',{name:'全选',exact:true}).waitFor()
  assert.equal(await documents.getByRole('checkbox').evaluateAll(inputs=>inputs.filter(i=>i.checked).length),0)
  await documents.getByRole('button',{name:'全选',exact:true}).click()
  await documents.getByRole('button',{name:'取消全选',exact:true}).waitFor()
  assert.equal(await documents.getByRole('checkbox').evaluateAll(inputs=>inputs.every(i=>i.checked)),true)
  await page.getByRole('button',{name:'确认材料并继续',exact:true}).click()
  await page.getByLabel('可编辑提示词',{exact:true}).waitFor()
  const prompt=page.getByLabel('可编辑提示词',{exact:true})
  assert.match(await prompt.inputValue(),/Order and payment modules/)
  await page.getByRole('timer').filter({hasText:'处理耗时'}).waitFor()
  await prompt.fill((await prompt.inputValue())+'\nManual note: prioritize payment callback verification.')
  await page.getByRole('button',{name:'保存草稿',exact:true}).click()
  await page.getByText('草稿已保存。',{exact:true}).waitFor()
  await page.getByRole('button',{name:'查看解析文本与出处',exact:true}).click()
  await page.getByRole('heading',{name:'解析文本与出处',exact:true}).waitFor()
  await page.getByRole('button',{name:'关闭预览',exact:true}).click()
  await page.getByRole('button',{name:'确认提示词并进入下一步',exact:true}).click()
  await page.getByRole('heading',{name:'文档准备已完成',exact:true}).waitFor()
  await page.getByRole('button',{name:'展开审阅',exact:true}).click()
  await page.getByRole('button',{name:'3 文档与提示词',exact:true}).click()
  await page.locator('.ce-review').getByRole('heading',{name:'文档准备已完成',exact:true}).waitFor()
  await page.waitForFunction(()=>document.querySelector('.ce-review textarea')?.getBoundingClientRect().width>900,{},{timeout:5000})
  const screenshot=process.env.SMART_ONTOLOGY_SCREENSHOT
  if(screenshot)await page.screenshot({path:screenshot,fullPage:true})
  const list=await page.evaluate(async()=> (await (await fetch('/api/smart-ontology/code-extractions')).json()).tasks)
  const session=list[0].session
  await page.reload()
  const restored=await page.evaluate(async session=>(await (await fetch('/api/smart-ontology/code-extractions?session='+session)).json()).task,session)
  assert.equal(restored.stage,'prepared');assert.match(restored.prompts.at(-1).text,/Manual note/)
  assert.ok(restored.prompts.at(-1).factCount>0)
  assert.ok(restored.prompts.at(-1).candidateCount>0)
  const before=calls
  const post=(action,fields={})=>page.evaluate(async body=>{const res=await fetch('/api/smart-ontology/code-extractions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:res.status,body:await res.json()}},{session,action,...fields})
  const saved=await post('save-materials',{version:restored.version,path:empty,scanEnabled:false})
  assert.equal(saved.status,200)
  const selected=await post('select-documents',{version:saved.body.task.version,ids:[]})
  const confirmed=await post('confirm-input',{version:selected.body.task.version})
  assert.equal(confirmed.status,200)
  const skipped=await post('skip')
  assert.equal(skipped.body.task.result.status,'readyWithoutDocuments');assert.equal(calls,before)
  // Existing case API continues to create and read cases through the same DSH session system.
  await page.getByText('案例',{exact:true}).first().click()
  await page.getByRole('button',{name:'新建案例',exact:true}).click()
  await page.getByLabel('案例名称',{exact:true}).fill('兼容性案例')
  await page.getByRole('button',{name:'建立案例',exact:true}).click()
  await page.getByRole('heading',{name:'兼容性案例',exact:true}).waitFor()
  assert.equal(errors.length,0,errors.join('\n'))
  console.log(`Verified authenticated plugin startup, model routing and connectivity checks, separate entry and case compatibility, repository scan, document upload${process.env.SMART_ONTOLOGY_TEST_DOCUMENT_PARSER==='1'?' including real PDF/DOCX parsing':''}, generation, editing, confirmation, full-width review, refresh persistence and no-document skip without model calls.`)
} catch(error) {console.error(output.replace(/\?token=\S+/g,'?token=[test-token]'));if(page){console.error((await page.locator('body').innerText()).slice(-7000));if(process.env.SMART_ONTOLOGY_SCREENSHOT)await page.screenshot({path:process.env.SMART_ONTOLOGY_SCREENSHOT,fullPage:true})}throw error}
finally {await browser?.close();server.kill();await new Promise(resolve=>{if(server.exitCode!==null)resolve();else{server.once('exit',resolve);setTimeout(resolve,5000).unref()}});model.close();rmSync(temp,{recursive:true,force:true})}
