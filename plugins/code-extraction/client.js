window.__ModuleLoader__.load({
  id: '@smart-ontology/code-extraction',
  factory(require) {
    const { createElement: h, cloneElement, useState, useEffect, useRef, useSyncExternalStore } = require('react')
    const api = 'api/smart-ontology/code-extractions'
    const kind = 'smart-ontology.code-extraction'
    const tabId = '@smart-ontology/code-extraction/task'
    const panel = 'smart-ontology.code-extractions'
    const review = 'smart-ontology.code-extraction-review'
    let opening = null
    const stepSelections = new Map(), stepListeners = new Set()
    const subscribeSteps = listener => { stepListeners.add(listener); return () => stepListeners.delete(listener) }
    const chooseStep = (session, step) => { stepSelections.set(session, step); for (const listener of stepListeners) listener() }
    const steps = [[1,'新建任务'],[2,'提供材料'],[3,'文档与提示词'],[4,'本体运行'],[5,'Schema 审阅'],[6,'语义覆盖与质量'],[7,'实例抽取']]
    const openCodeReview = (task, stage) => { if (task.ontology?.schemaReady) window.dispatchEvent(new CustomEvent('smart-ontology:code-review',{detail:{session:task.ontology.session,stage}})) }
    const btn = (label,onClick,options={}) => h('button',{type:'button',onClick,...options},label)
    const busyJob = job => job && ['queued','scanning','parsing','generating'].includes(job.status)
    const statusNames = { queued:'等待处理',scanning:'正在扫描',parsing:'正在解析',generating:'正在生成提示词',needs_attention:'有文档需要处理',draft_ready:'提示词待确认',confirmed:'提示词已确认',failed:'处理失败',cancelled:'已取消',success:'已完成' }
    const stageNames = { materials:'提供材料',documents:'文档与提示词',prepared:'文档准备已完成' }
    const sourceExtensions = ['.c','.h','.cc','.cpp','.cxx','.hpp','.hxx','.java','.js','.jsx','.ts','.tsx','.mjs','.cjs','.py']
    const sourceAccept = sourceExtensions.join(',')
    const sourceExcluded = new Set(['.git','node_modules','.venv','venv','dist','build','coverage','__pycache__','.cache','.dsh'])
    const sourcePathOf = file => (file.webkitRelativePath || file.name).replaceAll('\\','/')
    const sourceAllowed = path => {
      const parts = path.split('/')
      return !parts.some(part => sourceExcluded.has(part.toLowerCase())) &&
        !/^\.env(?:\.|$)/i.test(parts.at(-1) ?? '') &&
        sourceExtensions.some(extension => path.toLowerCase().endsWith(extension))
    }
    const formatBytes = bytes => bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`
    async function read(response) {
      if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('无法读取代码提取服务，请检查登录状态')
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || '操作失败')
      return data
    }
    const request = async (query='',body,signal,method) => read(await fetch(`${api}${query}`,{
      cache:'no-store',signal,method:method??(body?'POST':'GET'),
      ...(body && {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),
    }))
    function open(ctx,session) { opening=session; ctx.uiWorkspace.openSession(session) }
    const elapsedText = milliseconds => {
      const total=Math.max(0,Math.floor(milliseconds/1000))
      const hours=Math.floor(total/3600),minutes=Math.floor(total%3600/60),seconds=total%60
      return hours?`${hours}小时${minutes}分${seconds}秒`:minutes?`${minutes}分${seconds}秒`:`${seconds}秒`
    }
    function ElapsedTime({start,end,active=false,label='处理耗时'}) {
      const [now,setNow]=useState(Date.now())
      useEffect(()=>{
        setNow(Date.now())
        if(!active||end)return
        const timer=setInterval(()=>setNow(Date.now()),1000)
        return()=>clearInterval(timer)
      },[active,end,start])
      const from=Date.parse(start??'')
      if(!Number.isFinite(from))return null
      const to=end?Date.parse(end):active?now:null
      if(!Number.isFinite(to))return h('span',{role:'timer',className:'ce-muted'},`${label}：—`)
      return h('span',{role:'timer',className:'ce-muted',title:`开始：${new Date(from).toLocaleString()}${end?`；结束：${new Date(to).toLocaleString()}`:''}`},`${active&&!end?'已处理':'处理耗时'}：${elapsedText(to-from)}`)
    }

    function Entry({ctx,session}) {
      const mounted = useSyncExternalStore(ctx.sidebarRight.mounted.subscribe,ctx.sidebarRight.mounted.getSnapshot)
      useEffect(()=>{ if(session && mounted===session && opening===session) {opening=null;ctx.sidebarRight.openTab(kind)} },[mounted,session,ctx])
      return btn('代码提取',()=>ctx.sidebarRight.openTab(kind),{disabled:!session || mounted!==session})
    }

    function Tasks({ctx}) {
      const [tasks,setTasks]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[modelsOpen,setModelsOpen]=useState(false)
      useEffect(()=>{ctx.layout.closeRightbar()},[ctx])
      useEffect(()=>{const abort=new AbortController();request('',undefined,abort.signal).then(d=>setTasks(d.tasks)).catch(e=>{if(!abort.signal.aborted)setError(e.message)});return()=>abort.abort()},[])
      async function create() {setBusy(true);try{open(ctx,await ctx.sessions.create())}catch(e){setError(e.message)}finally{setBusy(false)}}
      return h('main',{className:'ce-page'},h('header',null,h('div',null,h('h1',null,'代码提取'),h('p',{className:'ce-muted'},'以代码仓或上传源码为输入，结合文档整理功能结构，为 Schema 生成准备参考。')),h('div',{className:'ce-actions'},btn('模型配置',()=>setModelsOpen(true)),btn('新建代码提取',create,{className:'ce-primary',disabled:busy}))),
        error&&h('p',{role:'alert',className:'ce-error'},error),
        tasks?.length ? h('ul',{className:'ce-task-list'},tasks.map(t=>h('li',{key:t.id},h('div',null,h('strong',null,t.title),h('p',{className:'ce-path'},t.sourceName||t.repository||'尚未提供代码来源'),h('small',null,`${t.sourceType==='upload'?'上传源码':'代码仓库'} · ${stageNames[t.stage]} · ${new Date(t.updatedAt).toLocaleString()}`)),btn('继续',()=>open(ctx,t.session))))) : h('p',{className:'ce-muted'},tasks?'还没有代码提取任务，点击「新建代码提取」开始。':'正在读取任务…'),
        modelsOpen&&h(ModelSettings,{onClose:()=>setModelsOpen(false)}))
    }

    function DirectoryPicker({initial,onSelect,onClose}) {
      const dialog=useRef(null),pending=useRef(null)
      const [listing,setListing]=useState(null),[location,setLocation]=useState(initial),[error,setError]=useState(''),[loading,setLoading]=useState(false)
      async function navigate(path) {
        pending.current?.abort();const abort=new AbortController();pending.current=abort
        setLoading(true);setError('')
        try {const result=await request(`/directories?${new URLSearchParams({path})}`,undefined,abort.signal);if(!abort.signal.aborted){setListing(result);setLocation(result.path)}}
        catch(e){if(!abort.signal.aborted)setError(e.message)}finally{if(!abort.signal.aborted)setLoading(false)}
      }
      useEffect(()=>{dialog.current.showModal();void navigate(initial);return()=>pending.current?.abort()},[])
      return h('dialog',{ref:dialog,className:'ce-directory-dialog','aria-labelledby':'ce-directory-title',onCancel:e=>{e.preventDefault();onClose()}},
        h('div',{className:'ce-panel'},h('header',null,h('h2',{id:'ce-directory-title'},'选择代码仓目录'),btn('关闭',onClose)),
          h('p',{className:'ce-muted'},'选择主机已挂载的代码仓目录。'),
          h('form',{className:'ce-path-row',onSubmit:e=>{e.preventDefault();void navigate(location)}},h('input',{'aria-label':'浏览目录路径',value:location,onChange:e=>setLocation(e.target.value),placeholder:'输入绝对目录路径'}),h('button',{type:'submit',disabled:loading},'前往')),
          h('div',{className:'ce-actions'},btn('根目录',()=>navigate(''),{disabled:loading}),btn('上一级',()=>navigate(listing.parent),{disabled:loading||listing?.parent==null})),
          error&&h('p',{role:'alert',className:'ce-error'},error),
          h('p',{className:'ce-path'},listing?.path||'请选择磁盘或目录'),
          h('ul',{className:'ce-directory-list','aria-label':'可选目录','aria-busy':loading},loading?h('li',{role:'status'},'正在读取目录…'):listing?.directories.length?listing.directories.map(d=>h('li',{key:d.path},btn(`📁 ${d.name}`,()=>navigate(d.path)))):h('li',null,'此目录下没有子目录')),
          listing?.truncated&&h('p',{className:'ce-muted'},'仅显示前 500 个目录，可输入完整路径定位。'),
          h('div',{className:'ce-actions'},btn('取消',onClose),btn('选择此目录',()=>onSelect(listing.path),{className:'ce-primary',disabled:loading||!!error||!listing?.path}))))
    }

    function ModelSettings({onClose,onSaved}) {
      const dialog=useRef(null)
      const [catalog,setCatalog]=useState(null),[draft,setDraft]=useState({document:null,ontology:null})
      const [testing,setTesting]=useState({}),[results,setResults]=useState({}),[error,setError]=useState(''),[busy,setBusy]=useState(false)
      useEffect(()=>{
        if(dialog.current&&!dialog.current.open)dialog.current.showModal()
        const abort=new AbortController()
        request('/models',undefined,abort.signal).then(value=>{
          if(abort.signal.aborted)return
          setCatalog(value)
          setDraft({document:value.routing?.document??null,ontology:value.routing?.ontology??null})
        }).catch(reason=>{if(!abort.signal.aborted)setError(reason.message)})
        return()=>abort.abort()
      },[])
      const providers=catalog?.providers??[]
      const providerFor=selection=>providers.find(item=>item.source===(selection?.source??'dsh')&&item.provider===selection?.provider)
      const providerValue=selection=>!selection?'__default__':selection.source==='environment'?'environment':selection.provider
      const changeProvider=(role,value)=>{
        if(value==='__default__'){setDraft(previous=>({...previous,[role]:null}));return}
        const provider=providers.find(item=>item.provider===value)
        if(!provider)return
        setDraft(previous=>({...previous,[role]:{
          source:provider.source??'dsh',provider:provider.provider,
          model:provider.models?.[0]?.id??'',
        }}))
      }
      const changeModel=(role,value)=>setDraft(previous=>previous[role]?{...previous,[role]:{...previous[role],model:value}}:previous)
      async function test(role) {
        setTesting(previous=>({...previous,[role]:true}));setResults(previous=>({...previous,[role]:null}))
        try {
          const result=await request('/model-test',{target:role,selection:draft[role]},undefined,'POST')
          setResults(previous=>({...previous,[role]:result}))
        } catch(reason) {
          setResults(previous=>({...previous,[role]:{ok:false,message:reason.message}}))
        } finally {setTesting(previous=>({...previous,[role]:false}))}
      }
      async function save() {
        setBusy(true);setError('')
        try {
          const result=await request('/model-config',{document:draft.document,ontology:draft.ontology},undefined,'PUT')
          onSaved?.(result.routing)
          onClose()
        } catch(reason){setError(reason.message)}finally{setBusy(false)}
      }
      const role=key=>{
        const selection=draft[key],provider=providerFor(selection),result=results[key]
        const providerOptions=providers.filter(item=>item.compatible!==false)
        if(selection&&!providerOptions.some(item=>item.source===(selection.source??'dsh')&&item.provider===selection.provider)){
          providerOptions.push({source:selection.source??'dsh',provider:selection.provider,label:selection.provider,models:[{id:selection.model,label:selection.model}]})
        }
        return h('div',{className:'ce-model-role'},h('h3',null,key==='document'?'文档事实模型':'本体抽取模型'),
          h('div',{className:'ce-model-row'},
            h('label',null,'模型供应商',h('select',{'aria-label':`${key==='document'?'文档事实':'本体抽取'}模型供应商`,value:providerValue(selection),onChange:event=>changeProvider(key,event.target.value),disabled:busy},[
              h('option',{key:'__default__',value:'__default__'},'使用 DSH 默认模型'),
              ...providerOptions.map(item=>h('option',{key:`${item.source??'dsh'}:${item.provider}`,value:item.provider},item.label??item.provider)),
            ])),
            h('label',null,'模型 ID',h('input',{
              'aria-label':`${key==='document'?'文档事实':'本体抽取'}模型 ID`,
              value:selection?.model??'',list:`ce-model-options-${key}`,
              disabled:busy||!selection||selection.source==='environment',
              placeholder:selection?'选择或输入模型 ID':'跟随 DSH 默认模型',
              onChange:event=>changeModel(key,event.target.value),
            })),
            h('datalist',{id:`ce-model-options-${key}`},(provider?.models??[]).map(item=>h('option',{key:item.id,value:item.id},item.label??item.id))),
            h('div',{className:'ce-model-test'},btn(testing[key]?'测试中…':'测试连接',()=>test(key),{disabled:busy||testing[key]}),result&&h('small',{className:result.ok?'ce-muted':'ce-error'},result.ok?`${result.message}（${result.latencyMs}ms）`:result.message)),
          ))
      }
      return h('dialog',{ref:dialog,className:'ce-directory-dialog ce-model-dialog','aria-labelledby':'ce-model-title',onCancel:event=>{event.preventDefault();onClose()}},
        h('div',{className:'ce-panel'},h('header',null,h('h2',{id:'ce-model-title'},'代码提取模型配置'),btn('关闭',onClose)),
          h('p',{className:'ce-muted'},'供应商、Base URL 和凭据沿用 DSH「设置 → 模型」。这里只保存代码提取使用的模型选择。'),
          !catalog&&!error&&h('p',{role:'status'},'正在读取模型目录…'),
          error&&h('p',{role:'alert',className:'ce-error'},error),
          catalog&&h('div',null,role('document'),role('ontology')),
          h('div',{className:'ce-actions'},btn('取消',onClose),btn('保存模型配置',save,{className:'ce-primary',disabled:busy||!catalog}))))
    }

    function OntologyRun({task,act,busy,ctx}) {
      const [engine,setEngine]=useState(null),[error,setError]=useState('')
      const [view,setView]=useState(task.ontology?.config.view??'cpg'),[language,setLanguage]=useState(task.ontology?.config.language??'c')
      const [contextTokens,setContextTokens]=useState(task.ontology?.config.contextTokens??131072),[inputBudget,setInputBudget]=useState(task.ontology?.config.inputBudget??65536),[outputTokens,setOutputTokens]=useState(task.ontology?.config.outputTokens??16384),[concurrency,setConcurrency]=useState(task.ontology?.config.concurrency??2)
      const refresh=()=>request('/engine').then(setEngine).catch(e=>setError(e.message))
      useEffect(()=>{void refresh()},[])
      const run=task.ontology,working=['preparing','queued','running'].includes(run?.status)
      const open=stage=>openCodeReview(task,stage)
      return h('section',{'aria-label':'代码本体运行'},h('h3',null,'本体运行'),
        h('p',{className:'ce-muted'},engine?.ready?`Joern ${engine.version} · ${engine.java}`:engine?.error??'正在检测 Joern 环境…'),error&&h('p',{role:'alert',className:'ce-error'},error),
        btn('重新检测环境',refresh,{disabled:busy||working}),
        h('label',null,'代码语言',h('select',{'aria-label':'代码语言',value:language,onChange:e=>setLanguage(e.target.value),disabled:working},[['c','C / C++'],['java','Java'],['javascript','JavaScript / TypeScript'],['python','Python']].map(([id,label])=>h('option',{key:id,value:id},label)))),
        h('label',null,'抽取工具',h('select',{'aria-label':'抽取工具',value:view,onChange:e=>setView(e.target.value),disabled:working},[['ast','joern-ast'],['cfg','joern-cfg'],['cpg','joern-cpg']].map(([id,label])=>h('option',{key:id,value:id},label)))),
        h('p',{className:'ce-muted'},'使用已确认的文档背景与固定代码抽取提示词，按源码证据包分批抽取、对齐后生成一个 schema.ttl。未安装匹配前端的语言会显示运行错误。'),
        h('details',null,h('summary',null,'模型预算与并发（按实际服务容量设置）'),[['模型上下文窗口',contextTokens,setContextTokens,1024,1000000],['单次输入预算',inputBudget,setInputBudget,1024,1000000],['单次输出预算',outputTokens,setOutputTokens,1024,1000000],['并发请求数',concurrency,setConcurrency,1,4]].map(([label,value,setter,min,max])=>h('label',{key:label},label,h('input',{'aria-label':label,type:'number',min,max,value,disabled:working,onChange:e=>setter(Number(e.target.value))}))),h('p',{className:'ce-muted'},'默认每次请求输入 65536、输出 16384、并发 2。LLM 结果先写入 staging JSON，再由单一合并器按证据包顺序提交；超限自动拆分并保留成功批次。')),
        h('div',{className:'ce-actions'},btn(run?.status==='failed'?'重试本体抽取':'开始本体抽取',()=>act('start-ontology',{view,language,contextTokens,inputBudget,outputTokens,concurrency}),{className:'ce-primary',disabled:busy||working||!engine?.ready}),working&&btn('取消本体运行',()=>act('cancel-ontology'),{disabled:busy})),
        run&&h('div',{role:'status'},h('p',null,`状态：${({preparing:'正在准备源码及结构图',queued:'排队中',running:'抽取中',succeeded:'抽取完成',failed:'运行失败'})[run.status]??run.status}`,' ',h(ElapsedTime,{start:run.startedAt??run.createdAt,end:run.finishedAt,active:working})),run.error&&h('p',{className:'ce-error'},run.error),run.stats&&h('p',null,`${run.stats.files} 个文件 · ${run.stats.packs} 个证据包 · ${run.stats.nodes} 个结构节点`),run.progress&&h('p',null,`${run.progress.title} · ${run.progress.completed??0} / ${run.progress.total??'…'}`)),
        h('p',{className:'ce-muted'},run?.schemaReady?'本体已生成，可进入 Schema 审阅，检查语义覆盖与质量，定稿后抽取实例。':'本体生成后，进入第 5 步 Schema 审阅，再检查语义覆盖与质量，并基于定稿 Schema 抽取实例。'),
        h('div',{className:'ce-actions'},btn('下一步 · Schema 审阅',()=>open('schema'),{className:'ce-primary',disabled:!run?.schemaReady}),run?.schemaReady&&btn('重渲染修复文本',()=>act('repair-ontology'),{disabled:busy||working}),run?.schemaReady&&h('a',{href:`${api}/schema.ttl?${new URLSearchParams({session:task.session})}`},'下载 schema.ttl')))
    }

    function Task({ctx,session,wide=false}) {
      const [data,setData]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[modelsOpen,setModelsOpen]=useState(false)
      const [title,setTitle]=useState(''),[description,setDescription]=useState(''),[path,setPath]=useState(''),[scanEnabled,setScanEnabled]=useState(false),[sourceType,setSourceType]=useState('repository')
      const step=useSyncExternalStore(subscribeSteps,()=>stepSelections.get(session))
      const setStep=value=>chooseStep(session,value)
      const [files,setFiles]=useState([]),[promptText,setPromptText]=useState(null),[details,setDetails]=useState(null)
      const [sourceFiles,setSourceFiles]=useState([]),[sourceFeedback,setSourceFeedback]=useState('')
      const [dirty,setDirty]=useState(false)
      const [browsing,setBrowsing]=useState(false)
      const [materialFeedback,setMaterialFeedback]=useState(null)
      const picker=useRef(null),sourcePicker=useRef(null),sourceDirectoryPicker=useRef(null),initialized=useRef(false),lastPrompt=useRef(null),dirtyRef=useRef(false)
      const query=`?${new URLSearchParams({session})}`
      const task=data?.task
      const run=task?.runs.findLast(r=>r.input===task.input)
      const prompt=task?.prompts.findLast(p=>p.input===task.input)
      const processing=busyJob(run),scanning=busyJob(task?.scan)
      const frozen=busy||scanning
      const selectableDocuments=task?.documents.filter(d=>d.source==='upload'||task.scanEnabled)??[]
      const allSelected=selectableDocuments.length>0&&selectableDocuments.every(d=>d.selected)
      const currentStep=task?(step??(task.stage==='materials'?2:task.stage==='prepared'?4:3)):1
      useEffect(()=>{
        const abort=new AbortController()
        async function refresh() {
          try {
            const d=await request(query,undefined,abort.signal);if(abort.signal.aborted)return;setData(d)
            if(d.task&&(!initialized.current||!dirtyRef.current)){
              setTitle(d.task.title);setDescription(d.task.description)
              setSourceType(d.task.sourceType??(d.task.repository?.source==='upload'?'upload':'repository'))
              setPath(d.task.repository?.source==='upload'?'':d.task.repository?.path??'')
              setScanEnabled(d.task.scanEnabled);initialized.current=true
            }
          } catch(e){if(!abort.signal.aborted)setError(e.message)}
        }
        void refresh();const timer=setInterval(refresh,2200);return()=>{abort.abort();clearInterval(timer)}
      },[session])
      useEffect(()=>{if(prompt?.id!==lastPrompt.current){lastPrompt.current=prompt?.id;setPromptText(null)}},[prompt?.id])
      async function act(action,fields={}) {
        setBusy(true);setError('');setNotice('');setMaterialFeedback(null)
        try {const d=await request('',{action,session,version:task?.version,...fields});setData(prev=>({...prev,...d}));return d.task}
        catch(e){if(action==='save-materials')setMaterialFeedback({error:true,text:e.message});else setError(e.message);return null}finally{setBusy(false)}
      }
      async function saveMaterials(){
        const saved=await act('save-materials',{title,description,path,scanEnabled,sourceType})
        if(saved){
          setSourceType(saved.sourceType??sourceType)
          setPath(saved.repository?.source==='upload'?'':saved.repository?.path??'')
          setDirty(false);dirtyRef.current=false
          setMaterialFeedback({text:saved.sourceType==='upload'?'源码任务设置已保存。':'仓库路径已校验，材料设置已保存。'})
        }
        return saved
      }
      async function next(){if(dirty){setError('请先校验并保存材料设置，再确认本轮输入。');return}if(task.scanEnabled&&task.scan?.status!=='success'){if(await act('scan'))setNotice('正在扫描，请核对扫描结果后再次确认材料。');return}const result=await act('confirm-input');if(result){setStep(3);setDetails(null)}}
      async function upload(){setBusy(true);setError('');try{const form=new FormData();for(const f of files)form.append('files',f);const result=await read(await fetch(`${api}/documents${query}&version=${task.version}`,{method:'POST',body:form}));setData(prev=>({...prev,...result}));setFiles([]);setNotice('文档已上传，请确认本轮输入。')}catch(e){setError(e.message)}finally{setBusy(false)}}
      function chooseSourceFiles(event) {
        const accepted=[],skipped=[]
        for(const file of [...event.target.files]){
          const relativePath=sourcePathOf(file)
          if(!sourceAllowed(relativePath)||file.size>4*1024**2)skipped.push(relativePath)
          else accepted.push({file,path:relativePath})
        }
        setSourceFiles(previous=>{
          const rows=new Map(previous.map(row=>[row.path,row]))
          for(const row of accepted)rows.set(row.path,row)
          return [...rows.values()]
        })
        setSourceFeedback(skipped.length?`已忽略 ${skipped.length} 个不支持或超过 4 MiB 的文件。`:`已选择 ${accepted.length} 个源码文件。`)
        event.target.value=''
      }
      async function uploadSource(){
        setBusy(true);setError('');setNotice('')
        try{
          const form=new FormData()
          for(const row of sourceFiles)form.append('files',row.file,row.file.name)
          form.append('paths',JSON.stringify(sourceFiles.map(row=>row.path)))
          form.append('title',title)
          form.append('description',description)
          const result=await read(await fetch(`${api}/source-files${query}&version=${task.version}`,{method:'POST',body:form}))
          setData(previous=>({...previous,...result}))
          setSourceType('upload');setPath('');setScanEnabled(false);setSourceFiles([])
          setDirty(false);dirtyRef.current=false;setSourceFeedback('')
          setNotice('源码已上传并保存，可以确认本轮输入。')
        }catch(e){setError(e.message)}finally{setBusy(false)}
      }
      function edit(setter,value){setMaterialFeedback(null);setter(value);setDirty(true);dirtyRef.current=true}
      function changeSourceType(value){if(value===sourceType)return;edit(setSourceType,value);if(value==='upload')edit(setScanEnabled,false);setSourceFeedback('')}
      async function switchView(){if(dirty&&!await saveMaterials())return;if(prompt&&!prompt.confirmedAt&&promptText!==null&&promptText!==prompt.text){if(!await act('save-prompt',{promptId:prompt.id,promptVersion:prompt.version,text:promptText}))return;setPromptText(null)}if(wide){ctx.layout.selectPanel(null);ctx.sidebarRight.openTab(kind)}else{ctx.layout.closeRightbar();ctx.layout.selectPanel(review)}}
      const noDocuments=task?.snapshots.find(s=>s.id===task.input)?.documentCount===0
      const uploadedSource=task?.sourceType==='upload'&&task.repository?.source==='upload'
      const sourceReady=sourceType==='repository'?!!task?.repository&&task.repository.source!=='upload':uploadedSource
      async function preview(){setBusy(true);setError('');try{const result=await request(`${query}&detail=1`);setDetails(result.task)}catch(e){setError(e.message)}finally{setBusy(false)}}
      const input=(label,element)=>h('label',null,label,cloneElement(element,{'aria-label':label}))
      return h(wide?'main':'div',{className:wide?'ce-page ce-review':'ce-panel'},
        h('header',null,h('h2',null,task?.title??'新建代码提取'),h('div',{className:'ce-actions'},btn('模型配置',()=>setModelsOpen(true)),wide?btn('返回对话',switchView,{disabled:busy}) : task&&btn('展开审阅',switchView,{disabled:busy}))),
        modelsOpen&&h(ModelSettings,{onClose:()=>setModelsOpen(false)}),
        h('p',{className:'ce-muted'},'一个任务使用一个代码仓或一组上传源码，文档可选。'),
        h('nav',{'aria-label':'代码提取步骤'},steps.map(([n,label])=>btn(`${n} ${label}`,()=>n>=5?openCodeReview(task,{5:'schema',6:'quality',7:'facts'}[n]):setStep(n),{'aria-current':currentStep===n?'step':undefined,disabled:n>1&&!task||n===3&&!task?.input||n===4&&task?.stage!=='prepared'||n>=5&&!task?.ontology?.schemaReady,key:n}))),
        error&&h('p',{className:'ce-error',role:'alert'},error),notice&&h('p',{role:'status',className:'ce-notice'},notice),
        !data?h('p',{role:'status'},'正在读取代码提取…'):
        currentStep===1?h('form',{onSubmit:async e=>{e.preventDefault();if(task){setStep(2);return}const result=await act('create',{title,description});if(result){initialized.current=true;setStep(2)}}},
          h('p',null,'填写代码提取任务的名称与说明。说明可包含仓库用途、关注模块和提取范围。'),
          input('提取名称',h('input',{value:title,required:true,maxLength:140,disabled:!!task,onChange:e=>setTitle(e.target.value),placeholder:'例如：订单服务代码提取'})),
          input('提取说明（可选）',h('textarea',{value:description,maxLength:4000,rows:5,disabled:!!task,onChange:e=>setDescription(e.target.value)})),
          h('button',{type:'submit',className:'ce-primary',disabled:busy||!title.trim()},task?'继续提供材料':'创建并继续')):
        currentStep===2?h('div',null,
          h('section',null,h('h3',null,'代码来源'),
            input('提取名称',h('input',{value:title,maxLength:140,onChange:e=>edit(setTitle,e.target.value),disabled:frozen})),
            input('提取说明',h('textarea',{value:description,rows:3,maxLength:4000,onChange:e=>edit(setDescription,e.target.value),disabled:frozen})),
            h('div',{className:'ce-source-mode',role:'group','aria-label':'代码来源类型'},
              btn('代码仓库',()=>changeSourceType('repository'),{'aria-pressed':sourceType==='repository',disabled:frozen}),
              btn('上传源码',()=>changeSourceType('upload'),{'aria-pressed':sourceType==='upload',disabled:frozen})),
            sourceType==='repository'?h('div',null,
              h('div',{className:'ce-path-field'},h('label',{htmlFor:`ce-repository-${session}`},'代码仓路径'),h('div',{className:'ce-path-row'},h('input',{id:`ce-repository-${session}`,value:path,onChange:e=>edit(setPath,e.target.value),placeholder:'选择目录或输入代码仓绝对路径',disabled:frozen}),btn('浏览',()=>setBrowsing(true),{disabled:frozen,'aria-haspopup':'dialog'}))),
              browsing&&h(DirectoryPicker,{initial:path,onClose:()=>setBrowsing(false),onSelect:value=>{edit(setPath,value);setBrowsing(false)}}),
              h('p',{className:'ce-muted'},'支持已挂载的主机路径，也可点击「浏览」选择目录。Docker 需先挂载代码仓所在目录。'),
              btn(scanEnabled?'扫描目录中的文档：已开启':'扫描目录中的文档：已关闭',()=>edit(setScanEnabled,!scanEnabled),{'aria-pressed':scanEnabled,disabled:frozen}),
              h('div',{className:'ce-actions'},btn('校验路径并保存',saveMaterials,{className:'ce-primary',disabled:frozen||!path.trim()||!title.trim()}),materialFeedback&&h('span',{role:materialFeedback.error?'alert':'status',className:materialFeedback.error?'ce-error':'ce-muted'},materialFeedback.text),scanEnabled&&btn('开始扫描',async()=>{if(dirty){setError('请先保存材料设置。');return}await act('scan')},{disabled:frozen||dirty||!task.repository})),
              task.repository&&task.repository.source!=='upload'&&h('p',{className:'ce-muted'},task.repository.git?`${task.repository.git.branch} · ${task.repository.git.commit.slice(0,10)}${task.repository.git.dirty?' · 有未提交修改':''}`:'未检测到 Git 提交信息'),
              task.scan&&h('div',{role:'status'},h('p',null,`${statusNames[task.scan.status]} · 已检查 ${task.scan.entries??0} 项，发现 ${task.scan.found??0} 份文档`),task.scan.error&&h('p',{className:'ce-error'},task.scan.error),(task.scan.warnings??[]).map((w,i)=>h('p',{className:'ce-muted',key:i},w)),scanning&&btn('取消扫描',()=>act('cancel',{jobId:task.scan.id}),{disabled:busy})))
            :h('div',null,
              h('p',{className:'ce-muted'},'上传 UTF-8 源码文件或整个源码目录，不需要填写仓库路径。支持 C/C++、Java、JavaScript/TypeScript 和 Python；单文件不超过 4 MiB，每批最多 500 个文件、合计 64 MiB。'),
              h('input',{type:'file',multiple:true,accept:sourceAccept,hidden:true,ref:sourcePicker,onChange:chooseSourceFiles,disabled:frozen}),
              h('input',{type:'file',multiple:true,webkitdirectory:'',directory:'',hidden:true,ref:sourceDirectoryPicker,onChange:chooseSourceFiles,disabled:frozen}),
              h('div',{className:'ce-actions'},btn('选择源码文件',()=>sourcePicker.current?.click(),{disabled:frozen}),btn('选择源码目录',()=>sourceDirectoryPicker.current?.click(),{disabled:frozen}),sourceFiles.length>0&&btn('清空选择',()=>setSourceFiles([]),{disabled:frozen})),
              sourceFiles.length>0&&h('details',{className:'ce-source-files',open:sourceFiles.length<=20},h('summary',null,`已选择 ${sourceFiles.length} 个文件 · ${formatBytes(sourceFiles.reduce((sum,row)=>sum+row.file.size,0))}`),h('ul',null,sourceFiles.map(row=>h('li',{key:row.path},h('span',null,h('strong',null,row.path),h('small',null,formatBytes(row.file.size))),btn('移除',()=>setSourceFiles(sourceFiles.filter(item=>item.path!==row.path)),{disabled:frozen}))))),
              uploadedSource&&!sourceFiles.length&&h('p',{role:'status',className:'ce-muted'},`已保存 ${task.repository.fileCount} 个源码文件 · ${formatBytes(task.repository.bytes??0)}${task.repository.skippedCount?` · 忽略 ${task.repository.skippedCount} 个不支持文件`:''} · ${task.repository.name}`),
              sourceFeedback&&h('p',{className:'ce-muted',role:'status'},sourceFeedback),
              h('div',{className:'ce-actions'},sourceFiles.length>0&&btn('上传并保存源码',uploadSource,{className:'ce-primary',disabled:frozen||!title.trim()}),uploadedSource&&btn('保存标题和说明',saveMaterials,{disabled:frozen||!title.trim()}),materialFeedback&&h('span',{role:materialFeedback.error?'alert':'status',className:materialFeedback.error?'ce-error':'ce-muted'},materialFeedback.text)))),
          h('section',null,h('h3',null,'补充文档'),h('p',{className:'ce-muted'},'可单独上传 Markdown、TXT、PDF 或 DOCX。每批最多 20 份、合计 64 MiB，单份不超过 20 MiB。'),
            h('input',{type:'file',multiple:true,accept:'.md,.markdown,.txt,.pdf,.docx',hidden:true,ref:picker,onChange:e=>{setFiles([...e.target.files]);e.target.value=''},disabled:frozen}),
            btn('上传补充文档',()=>picker.current?.click(),{disabled:frozen}),files.length>0&&h('div',null,h('ul',null,files.map((f,i)=>h('li',{key:i},f.name,' ',btn('移除',()=>setFiles(files.filter((_,j)=>j!==i)),{disabled:busy})))),btn('确认上传',upload,{disabled:frozen}))),
          h('section',null,h('header',null,h('h3',null,'本轮文档'),btn(allSelected?'取消全选':'全选',()=>act('select-documents',{ids:task.documents.filter(d=>selectableDocuments.some(x=>x.id===d.id)?!allSelected:d.selected).map(d=>d.id)}),{disabled:frozen||!selectableDocuments.length})),h('p',{className:'ce-muted'},'勾选要使用的文档。确认后保存内容快照，再进行解析。关闭扫描后，仓库文档不参与本轮。'),
            task.documents.length?h('ul',{className:'ce-documents'},task.documents.map(d=>h('li',{key:d.id},h('label',null,h('input',{type:'checkbox',checked:d.selected,disabled:frozen||d.source==='repository'&&!task.scanEnabled,onChange:e=>act('select-documents',{ids:task.documents.filter(x=>x.id===d.id?e.target.checked:x.selected).map(x=>x.id)})}),h('span',null,d.name,h('small',null,`${d.source==='upload'?'上传':'仓库'} · ${(d.size/1024).toFixed(1)} KiB`))),d.source==='upload'&&btn('移除',()=>act('select-documents',{ids:task.documents.filter(x=>x.id!==d.id&&x.selected).map(x=>x.id),removeId:d.id}),{disabled:frozen})))):h('p',{className:'ce-muted'},'暂无文档，可以直接继续。')),
          dirty&&h('p',{className:'ce-muted'},'材料设置有未保存的修改。'),
          h('div',{className:'ce-actions'},btn('确认材料并继续',next,{className:'ce-primary',disabled:frozen||dirty||!sourceReady}),processing&&h('small',null,'上一轮仍在处理中，可在第三步查看或取消。'))):
        currentStep===4?h(OntologyRun,{task,act,busy,ctx}):h('div',null,
          task.stage==='prepared'&&h('section',{className:'ce-notice',role:'status'},h('h3',null,'文档准备已完成'),btn('进入本体运行',()=>setStep(4)),h('p',null,task.result?.status==='readyWithPrompt'?'已确认功能结构提示词，可供后续 Schema 生成参考。':'已记录跳过文档背景。'),h('p',{className:'ce-muted'},'下一步使用 Joern 结构图分批生成本体，再进行 Schema 审阅、质量检查和实例抽取。')),
          !task.input&&h('p',{className:'ce-muted'},'材料已变化，请返回第二步重新确认本轮输入。'),
          noDocuments&&h('section',null,h('h3',null,'本轮没有可用文档'),h('p',null,'未提供或未选用文档，可跳过文档背景，进入下一步。')),
          run&&h('section',null,h('h3',null,statusNames[run.status]??run.status,' ',h(ElapsedTime,{start:run.startedAt,end:run.finishedAt,active:processing})),run.error&&h('p',{role:'alert',className:'ce-error'},run.error),
            run.status==='generating'&&h('p',null,`已整理 ${run.completedChunks??0} / ${run.totalChunks??'…'} 个文本分块`),
            h('ul',{className:'ce-documents'},run.parsed.map(d=>h('li',{key:d.documentId},h('div',null,h('strong',null,d.name),h('small',null,d.status==='failed'?d.error:`解析成功 · ${d.recordCount} 条文本${d.gaps?.length?` · ${d.gaps.length} 项待核对`:''}`)),h('a',{href:`${api}/document${query}&document=${d.documentId}`,target:'_blank',rel:'noreferrer'},'下载原件')))),
            processing&&btn('取消处理',()=>act('cancel',{jobId:run.id}),{disabled:busy}),
            !processing&&btn('查看解析文本与出处',preview,{disabled:busy}),
            run.status==='needs_attention'&&h('div',{className:'ce-actions'},btn('重试文档处理',()=>act('generate'),{disabled:busy}),run.parsed.some(d=>d.recordCount>0)&&btn('使用已解析文本继续',()=>act('generate',{useSuccessful:true}),{disabled:busy})),
            ['failed','cancelled'].includes(run.status)&&btn('重试处理',()=>act('generate'),{disabled:busy})),
          details&&h('section',null,h('h3',null,'解析文本与出处'),btn('关闭预览',()=>setDetails(null)),details.runs.findLast(r=>r.input===task.input)?.parsed.map(d=>h('details',{key:d.documentId},h('summary',null,d.name),d.gaps?.map((g,i)=>h('p',{key:i,className:'ce-error'},`${g.locator}：${g.message}`)),d.records?.map(r=>h('div',{key:r.id,className:'ce-source'},h('strong',null,`[${r.id}] ${r.locator}`),h('pre',null,r.quote)))))),
          prompt&&h('section',null,h('h3',null,'功能结构参考提示词'),h('p',{className:'ce-muted'},'以下描述来自文档，尚需代码验证。确认后供后续 Schema 生成参考。'),
            input('可编辑提示词',h('textarea',{rows:wide?24:14,value:promptText??prompt.text,maxLength:40000,disabled:!!prompt.confirmedAt||processing,onChange:e=>setPromptText(e.target.value)})),
            !prompt.confirmedAt&&h('div',{className:'ce-actions'},btn('保存草稿',async()=>{if(await act('save-prompt',{promptId:prompt.id,promptVersion:prompt.version,text:promptText??prompt.text})){setPromptText(null);setNotice('草稿已保存。')}},{disabled:busy||processing}),btn('确认提示词并进入下一步',async()=>{if(await act('confirm-prompt',{promptId:prompt.id,promptVersion:prompt.version,text:promptText??prompt.text}))setPromptText(null)},{className:'ce-primary',disabled:busy||processing||!(promptText??prompt.text).trim()})),
            !processing&&btn('重新生成（保留当前版本）',async()=>{if(promptText!==null&&promptText!==prompt.text){if(!await act('save-prompt',{promptId:prompt.id,promptVersion:prompt.version,text:promptText}))return;setPromptText(null)}await act('generate')},{disabled:busy})),
          !data.model?.ready&&h('p',{className:'ce-muted'},data.model?.error),
          h('div',{className:'ce-actions'},btn('返回补充文档',()=>{setStep(2);setDetails(null)}),task.input&&!processing&&task.stage!=='prepared'&&btn(noDocuments?'跳过文档，进入下一步':'不使用文档继续',()=>act('skip'),{disabled:busy})),
          task.prompts.filter(p=>p.id!==prompt?.id).length>0&&h('details',null,h('summary',null,'历史提示词'),task.prompts.filter(p=>p.id!==prompt?.id).map(p=>h('details',{key:p.id},h('summary',null,`${new Date(p.createdAt).toLocaleString()} · ${p.input===task.input?'本轮历史版本':'输入已变化'}${p.confirmedAt?' · 已确认':''}`),h('pre',null,p.text))))))
    }

    return {
      inject:['slots','layout','sidebarRight','sidebarRightTabs','uiSession','uiWorkspace','sessions'],
      apply(ctx) {
        const current=ctx.uiSession.adapter.current
        const useSession=()=>useSyncExternalStore(current.subscribe,current.getSnapshot).key
        ctx.effect(()=>{const navigate=event=>{const step=event.detail?.step;if(![1,2,3,4].includes(step))return;chooseStep(current.getSnapshot().key,step);ctx.layout.closeRightbar();ctx.layout.selectPanel(review)};window.addEventListener('smart-ontology:code-step',navigate);return()=>window.removeEventListener('smart-ontology:code-step',navigate)})
        const register=(name,options,component)=>ctx.effect(()=>ctx.slots.inject(name,()=>ctx.slots.register({name,...options},component)))
        ctx.effect(()=>{const link=document.createElement('link');link.rel='stylesheet';link.href=`${api}/style.css`;document.head.append(link);return()=>link.remove()})
        ctx.effect(()=>ctx.sidebarRightTabs.register({id:tabId,kind,title:()=>'代码提取',keepMounted:true}))
        register('sidebar.right.pane.tab',{key:tabId,inject:session=>({session})},({session})=>h(Task,{key:session,session,ctx}))
        for(const slot of ['conversation.session.header.utilities','conversation.hero.options']) register(slot,{id:kind,order:21,inject:session=>({session})},({session})=>h(Entry,{ctx,session}))
        register('main',{key:panel},()=>h(Tasks,{ctx}))
        register('main',{key:review},()=>{const session=useSession();return h(Task,{key:session,session,ctx,wide:true})})
        register('sidebar.panellist',{id:panel,label:()=>'代码提取',order:11},()=>h('span',{'aria-hidden':true},'⌘'))
      }
    }
  }
})
