window.__ModuleLoader__.load({
  id: '@smart-ontology/workbench',
  factory(require) {
    const { createElement: h, useEffect, useMemo, useRef, useState, useSyncExternalStore } = require('react')
    const kind = 'smart-ontology.case'
    const tabId = '@smart-ontology/workbench/case'
    const casePanel = 'smart-ontology.cases'
    const reviewPanel = 'smart-ontology.review'
    const api = 'api/smart-ontology'
    const reviewSelections = new Map()
    const graphLayouts = new Map()
    const graphModes = new Map()
    let openingCase = null

    async function request(query = '', body, signal) {
      const response = await fetch(`${api}${query}`, {
        cache: 'no-store', signal,
        ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      })
      return readJson(response)
    }

    async function readJson(response) {
      if (!response.headers.get('content-type')?.includes('application/json')) {
        throw new Error(response.status === 401 || response.status === 403 ? '请从 DSH 启动链接登录后打开案例。' : '无法读取案例服务。')
      }
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || '案例操作失败。')
      return data
    }

    const button = (label, onClick, options = {}) => h('button', { type: 'button', onClick, ...options }, label)

    function openCaseConversation(ctx, session) {
      openingCase = session
      ctx.uiWorkspace.openSession(session)
    }

    function CaseEntry({ ctx, session }) {
      const mounted = useSyncExternalStore(ctx.sidebarRight.mounted.subscribe, ctx.sidebarRight.mounted.getSnapshot)
      useEffect(() => {
        if (session && mounted === session && openingCase === session) {
          openingCase = null
          ctx.sidebarRight.openTab(kind)
        }
      }, [ctx, mounted, session])
      return button('案例', () => {
        if (session && ctx.sidebarRight.mounted.getSnapshot() === session) ctx.sidebarRight.openTab(kind)
      }, { className: 'so-header-button', title: '打开当前对话的案例面板', disabled: !session })
    }
    const materialHref = (caseId, material) => `${api}/material?${new URLSearchParams({ case: caseId, material: material.id })}`
    const usesArchivedMaterials = (c, ids) => c.materials.some(material => material.archived && ids?.includes(material.id))
    const flowAvailable = (c, flow) => !usesArchivedMaterials(c, flow.sources?.length ? flow.sources.map(source => source.materialId) : [flow.material])
    const availableFlows = c => (c.flows ?? []).filter(flow => flowAvailable(c, flow))
    const number = value => Number(value).toLocaleString()
    const modelLabel = ({ provider, model }) => provider ? `${provider} / ${model}` : model
    const schemaTypes = new Map([
      ['class', '类'], ['relation', '关系'], ['field', '属性'], ['constraint', '约束'],
    ])
    const schemaTypeLabel = kind => schemaTypes.get(kind) ?? '其他元素'
    const schemaElementKey = item => `${item.kind}:${item.id}`
    const needsTypingReview = item => ['domain', 'range'].some(side => item.field_states?.[side] === 'pending')
    const schemaValues = (item, side) => [...new Set([
      ...(item[`${side}_values`] ?? (item[side] ? [item[side]] : [])), ...(item[`${side}_includes`] ?? []),
    ])]
    const schemaFields = {
      class: [['parent', '父类']],
      relation: [['domain', '起点类'], ['range', '目标类']],
      field: [['domain', '适用类'], ['range', '值的数据类型']],
      constraint: [['domain', '适用类']],
    }
    const reviewFieldLabels = { domain: '起点/适用类', range: '目标/数据类型', parent: '父类' }
    const reviewSeverityLabels = { blocked: '阻断', review: '待确认' }
    const reviewAcceptable = item => item.suggestions?.length > 0 && !item.complex
    const reviewOperation = item => ({
      action: 'upsert', kind: item.kind, id: item.id, label: item.label,
      [item.field]: item.suggestions,
      [`${item.field}_state`]: '',
    })
    const xsd = 'http://www.w3.org/2001/XMLSchema#'
    const datatypeNames = ['string', 'integer', 'nonNegativeInteger', 'decimal', 'double', 'float', 'boolean', 'date', 'dateTime', 'time', 'duration', 'anyURI']
    const iriLabel = iri => iri.startsWith(xsd) ? `xsd:${iri.slice(xsd.length)}` : iri.split(/[#/]/).filter(Boolean).at(-1) ?? iri

    const workflowStages = [
      ['inputs', '问题与材料'], ['runs', '本体运行'], ['schema', 'Schema 审阅'],
      ['quality', '语义覆盖与质量'], ['facts', '实例抽取'], ['diagnosis', '诊断与验收'],
    ]
    const workflowSelections = new Map()
    const workflowListeners = new Set()
    const reviewTargets = new Map()
    const engineSelections = new Map()
    const runStatus = { queued: '排队中', running: '执行中', succeeded: '已完成', failed: '失败' }
    const subscribeWorkflow = listener => {
      workflowListeners.add(listener)
      return () => workflowListeners.delete(listener)
    }
    const chooseStage = (session, stage) => {
      if (workflowSelections.get(session) === stage) return
      workflowSelections.set(session, stage)
      for (const listener of workflowListeners) listener()
    }

    function workflowNext(c) {
      if (!c?.input) return { stage: 'inputs', label: '确认问题和材料' }
      const approved = c.schemas.at(-1)
      const draft = c.schemaDraft
      const followUp = c.followUps?.at(-1)
      const diagnosis = c.diagnoses?.at(-1)
      if (followUp && followUp.diagnosisId === diagnosis?.id) {
        const stage = { schema: 'schema', facts: 'facts', diagnosis: 'diagnosis' }[followUp.from] ?? 'diagnosis'
        return { stage, label: followUp.kind === 'review' ? '处理本次复核' : '从指定阶段返工' }
      }
      if (!draft && !approved) {
        const run = c.runs.findLast(item => item.mode === 'ontology' && item.snapshot.id === c.input.id)
        const label = { queued: '等待 Schema 生成', running: '查看 Schema 生成进度', failed: '查看失败原因并重试' }[run?.status]
        return { stage: 'runs', label: label ?? '生成候选 Schema' }
      }
      if (!approved || (draft && approved.revision !== draft.revision)) {
        return { stage: 'schema', label: c.qualitySummary ? '审阅并决定是否定稿' : '审阅候选 Schema' }
      }
      const batches = c.runs.filter(run => run.mode === 'facts' && run.schemaId === approved.id && run.snapshot.id === c.input.id)
      const succeeded = batches.filter(run => run.status === 'succeeded')
      if (!succeeded.length) {
        const label = { queued: '等待实例抽取', running: '查看实例抽取进度', failed: '查看抽取失败原因并重试' }[batches.at(-1)?.status]
        return { stage: 'facts', label: label ?? '从定稿 Schema 抽取实例' }
      }
      if (!succeeded.some(run => run.factsAccepted)) return { stage: 'facts', label: '审阅候选实例' }
      const active = c.diagnoses?.findLast(item => succeeded.some(run => run.id === item.runId))
      if (!active) return { stage: 'diagnosis', label: '核对规则和判据，运行诊断' }
      if (!active.decision) return { stage: 'diagnosis', label: '审阅并签发验收结论' }
      if (active.decision.verdict !== 'pass') return { stage: 'diagnosis', label: '查看未通过项并决定返工起点' }
      const newMaterials = c.materials.some(item => !item.archived && item.includedAt > active.decision.signedAt)
      return { stage: 'diagnosis', label: newMaterials ? '评估新增材料，决定是否复核' : '已验收' }
    }

    function useWorkflowStage(session, c) {
      const saved = useSyncExternalStore(subscribeWorkflow, () => workflowSelections.get(session))
      const next = workflowNext(c)
      useEffect(() => { if (c && !saved) chooseStage(session, next.stage) }, [c?.id, saved, session, next.stage])
      return [saved ?? next.stage, next]
    }

    function WorkflowTabs({ prefix, stage, onChange, disabled, code=false }) {
      const stages=code?[['setup','1 新建任务'],['materials','2 提供材料'],['documents','3 文档与提示词'],['runs','4 本体运行'],['schema','5 Schema 审阅'],['quality','6 语义覆盖与质量'],['facts','7 实例抽取']]:workflowStages
      function onKeyDown(event, index) {
        const last = stages.length - 1
        const next = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1,
          Home: 0, End: last }[event.key]
        if (disabled || next === undefined) return
        event.preventDefault()
        const id = stages[next][0]
        onChange(id)
        document.getElementById(`${prefix}-${id}`)?.focus()
      }
      return h('div', { className: `so-workflow-tabs${code?' so-code-workflow-tabs':''}`, role: 'tablist', 'aria-label': '本体构建流程' },
        stages.map(([id, label], index) => button(label, () => onChange(id), {
          key: id, role: 'tab', id: `${prefix}-${id}`, 'aria-controls': `${prefix}-view`, 'aria-selected': stage === id,
          tabIndex: stage === id ? 0 : -1, disabled, onKeyDown: event => onKeyDown(event, index),
        })))
    }

    function RunStage({ c, data, mode, session, busy, act }) {
      const isSchema = mode === 'ontology'
      const key = `${session}:${mode}`
      const [engine, setEngine] = useState(() => engineSelections.get(key))
      const [versionId, setVersion] = useState('')
      const engines = data.engines.filter(item => item.capabilities.includes(mode))
      const chosen = engines.find(item => item.id === (engine ?? data.defaults?.[mode])) ?? engines[0]
      const approved = c.schemas.find(schema => schema.id === versionId) ?? c.schemas.at(-1)
      const runs = c.runs.filter(run => run.mode === mode).slice().reverse()
      const name = run => data.engines.find(item => item.id === run.engine)?.title ?? run.engine

      function runRow(run) {
        const question = c.questionVersions.findIndex(item => item.id === run.snapshot.question) + 1
        return h('li', { key: run.id, className: 'so-run-card' },
          h('div', { className: 'so-run-title' }, h('strong', null, name(run)),
            h('span', { className: 'so-run-status', 'data-status': run.status }, runStatus[run.status])),
          h('p', { className: 'so-muted' }, `${run.id.slice(0, 8)} · 问题第 ${question} 版 · ${run.snapshot.materials.length} 份材料${run.schemaId ? ` · Schema ${run.schemaId.slice(0, 8)}` : ''}`),
          run.model && h('p', { className: 'so-muted' }, modelLabel({ provider: run.modelProvider, model: run.model })),
          h('details', null, h('summary', null, '运行材料'), h('ul', null,
            c.materials.filter(material => run.snapshot.materials.includes(material.id))
              .map(material => h('li', { key: material.id }, material.name)))),
          run.status === 'failed' && h('p', { className: 'so-error' }, run.error),
          isSchema && h(RunIntermediates, { run, session, c }),
          run.hasDiagnostics && h('a', {
            href: `${api}/run-diagnostics?${new URLSearchParams({ session, run: run.id })}`, target: '_blank', rel: 'noreferrer',
          }, '查看运行诊断'),
          run.status === 'failed' && !usesArchivedMaterials(c, run.snapshot.materials) && button('重试原输入', () => act('start-run', { mode, engine: run.engine, retry: run.id }), {
            disabled: busy || !engines.find(item => item.id === run.engine)?.ready,
          }))
      }

      return h('section', { className: 'so-run-stage' },
        h('h3', null, isSchema ? '生成候选 Schema' : '抽取实例'),
        !c.input && h('p', { className: 'so-muted' }, '请先在「问题与材料」确认本次输入。'),
        !isSchema && !approved && h('p', { className: 'so-muted' }, '请先在「Schema 审阅」定稿一个版本。'),
        data.model?.ready && h('p', { className: 'so-muted' }, `模型 · ${modelLabel(data.model)}`),
        chosen && !chosen.ready && h('p', { className: 'so-muted' }, chosen.modelError ?? `${chosen.title} 尚未就绪，请检查引擎配置。`),
        engines.length > 1 ? h('label', null, isSchema ? '候选生成引擎' : '实例抽取引擎', h('select', {
          value: chosen.id, disabled: busy, onChange: event => {
            setEngine(event.target.value)
            engineSelections.set(key, event.target.value)
          },
        }, engines.map(item => h('option', { key: item.id, value: item.id }, item.title))))
          : chosen && h('p', { className: 'so-muted' }, chosen.title),
        !isSchema && approved && h('label', null, '使用的定稿 Schema', h('select', {
          value: approved.id, disabled: busy, onChange: event => setVersion(event.target.value),
        }, c.schemas.slice().reverse().map(schema => h('option', { key: schema.id, value: schema.id },
          `${schema.versionInfo ? `v${schema.versionInfo}` : schema.id.slice(0, 8)}${schema.id === c.schemas.at(-1).id ? ' · 最新定稿' : ''}`)))),
        h('div', { className: 'so-actions' }, button(isSchema ? '生成候选 Schema' : '抽取实例', () => act('start-run', {
          mode, engine: chosen.id, ...(!isSchema && { schemaId: approved.id }),
        }), { className: 'so-primary', disabled: busy || !c.input || (!isSchema && !approved) || !chosen?.ready })),
        runs.length > 0 && h('ul', { className: 'so-run-list', 'aria-label': '最近一次运行' }, runRow(runs[0])),
        runs.length > 1 && h('details', null, h('summary', null, `历史运行 · ${number(runs.length - 1)} 次`),
          h('ul', { className: 'so-run-list' }, runs.slice(1).map(runRow))))
    }

    function RunIntermediates({ run, session, c }) {
      const [open, setOpen] = useState(false)
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [selectedId, setSelectedId] = useState('')
      const [elementId, setElementId] = useState('')
      useEffect(() => {
        if (!open) return
        const controller = new AbortController()
        let timer
        async function load() {
          try {
            const result = await request(`/run-intermediates?${new URLSearchParams({ session, run: run.id })}`, undefined, controller.signal)
            if (controller.signal.aborted) return
            setData(result)
            setError('')
            if (['running', 'queued'].includes(result.status)) timer = setTimeout(load, 2000)
          } catch (problem) { if (!controller.signal.aborted) setError(problem.message) }
        }
        load()
        return () => { controller.abort(); clearTimeout(timer) }
      }, [open, run.id, run.status, session])
      const items = data?.items ?? []
      const item = items.find(item => item.id === selectedId) ?? items[0]
      const elements = item?.elements ?? []
      const graph = useMemo(() => classGraph(elements), [item])
      const selected = elements.find(element => element.id === elementId)
      const label = item => item.title ?? `证据包 ${Number(item.index) + 1} · 局部 Schema`
      const status = value => ({ running: '执行中', success: '已完成', succeeded: '已完成', failed: '失败' }[value] ?? value)
      return h('details', { className: 'so-intermediates', open, onToggle: event => setOpen(event.currentTarget.open) },
        h('summary', null, `查看中间产物与合并过程 · ${number(run.intermediateCount ?? 0)} 项`),
        h('p', { className: 'so-muted' }, '证据包局部抽取 → 汇集局部图 → 分批合并决策 → 应用决策。每批只带相关术语、邻居和证据；完整图由程序保存。'),
        error && h('p', { role: 'alert', className: 'so-error' }, error),
        !data && !error && h('p', { role: 'status' }, '正在读取中间产物…'),
        data && !items.length && h('p', { className: 'so-muted' }, ['queued', 'running'].includes(data.status)
          ? '等待首个证据包。局部抽取开始后会自动显示。' : '这次运行未保存中间产物。更新后的 OntoCast 运行会保留检查点，历史运行无法补回。'),
        item && h('div', null,
          h('label', null, '选择证据包或合并阶段', h('select', { value: item.id, onChange: event => { setSelectedId(event.target.value); setElementId('') } },
            items.map(item => h('option', { key: item.id, value: item.id }, `${label(item)} · ${status(item.status)}`)))),
          h('p', { role: 'status' }, `${label(item)} · ${status(item.status)}${item.triples !== undefined ? ` · ${number(item.triples)} 条三元组 · ${number(elements.length)} 个元素` : ''}`),
          item.error && h('p', { className: 'so-error' }, item.error),
          item.text && h('details', null, h('summary', null, '证据包原文与来源'), h('pre', { className: 'so-intermediate-text' }, item.text),
            (item.anchors ?? []).map(anchor => {
              const material = c.materials.find(material => material.id === anchor.materialId)
              return material && h('p', { key: anchor.id }, h('a', {
                href: `${materialHref(c.id, material)}${anchor.page ? `#page=${anchor.page}` : ''}`, target: '_blank', rel: 'noreferrer',
              }, `${material.name} · ${anchor.locator}`))
            })),
          item.context && h('details', null, h('summary', null, `本批合并上下文 · 输入上限 ${number(item.inputLimit)} tokens`),
            h('p', null, '包含本批术语的定义、结构邻居和证据摘录。未附带全局术语目录。Token 数为估算，超限请求会在发送前被拦截。'),
            h('pre', { className: 'so-intermediate-text' }, item.context)),
          item.actions && h('details', { open: true }, h('summary', null, `${item.id === 'merge-applied-decisions' ? '最终生效决策' : '模型合并决策'} · ${number(item.actions.length)} 条`),
            h('pre', { className: 'so-intermediate-text' }, JSON.stringify(item.actions, null, 2))),
          item.ignored?.length > 0 && h('details', null, h('summary', null, '被引擎拒绝的决策及原因'),
            h('pre', { className: 'so-intermediate-text' }, JSON.stringify(item.ignored, null, 2))),
          item.metrics && h('details', null, h('summary', null, '合并统计'), h('pre', { className: 'so-intermediate-text' }, JSON.stringify(item.metrics, null, 2))),
          elements.length > 0 && h('div', { className: 'so-intermediate-schema' },
            h(OntologyGraph, { graph, session: `${session}:${run.id}:${item.id}`, selected: elementId,
              onSelect: node => setElementId(node.id), locked: true }),
            h('label', null, '元素明细', h('select', { value: selected?.id ?? '', onChange: event => setElementId(event.target.value) },
              h('option', { value: '' }, '选择类、关系、属性或约束'), elements.map(element => h('option', { key: schemaElementKey(element), value: element.id }, `${schemaTypeLabel(element.kind)} · ${element.label}`)))),
            selected && h('pre', { className: 'so-intermediate-text' }, JSON.stringify(selected, null, 2))),
          item.ttl && h('details', null, h('summary', null, '原始 Schema · Turtle'), h('pre', { className: 'so-intermediate-text' }, item.ttl))))
    }

    function MaterialPreview({ c, session }) {
      const [result, setResult] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(false)
      const preview = result?.inputId === c.input.id ? result : null

      async function parse() {
        setLoading(true)
        setError('')
        setResult(null)
        try { setResult(await request('', { action: 'preview-materials', session })) }
        catch (problem) { setError(problem.message) }
        finally { setLoading(false) }
      }

      function source(row) {
        const original = c.materials.find(item => item.id === row.materialId)
        return original ? h('a', { href: `${materialHref(c.id, original)}${row.page ? `#page=${row.page}` : ''}`,
          target: '_blank', rel: 'noreferrer' }, row.locator) : row.locator
      }

      return h('div', { className: 'so-material-preview' },
        button(loading ? '正在解析材料…' : '查看材料解析', parse, { disabled: loading }),
        error && h('p', { role: 'alert', className: 'so-error' }, error),
        preview && h('div', null,
          h('p', { role: 'status' }, `${number(preview.records.length)} 处文本 · ${number(preview.gaps.length)} 处待核对`),
          preview.records.some(row => row.origin === 'ocr-image') &&
            h('p', { className: 'so-muted' }, '插图 OCR 提供文字和位置。流程连线、方向和分支归属请核对原图。'),
          preview.gaps.length > 0 && h('ul', null, preview.gaps.map((gap, index) =>
            h('li', { key: index }, source(gap), ' · ', gap.message))),
          preview.records.length > 0 && h('details', null, h('summary', null, '识别文字与原件位置'),
            preview.records.map(row => h('details', { key: row.id }, h('summary', null, row.locator),
              source(row), row.parserVersion && h('small', null, ` · MinerU ${row.parserVersion}`),
              h('p', { className: 'so-lines' }, row.quote))))))
    }

    function CaseForm({ session, ctx }) {
      const [data, setData] = useState(null)
      const [title, setTitle] = useState(null)
      const [questions, setQuestions] = useState(null)
      const [selected, setSelected] = useState(null)
      const picker = useRef(null)
      const [documents, setDocuments] = useState([])
      const [selectedAttachments, setSelectedAttachments] = useState([])
      const [materialError, setMaterialError] = useState('')
      const [materialNotice, setMaterialNotice] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const mounted = useSyncExternalStore(ctx.sidebarRight.mounted.subscribe, ctx.sidebarRight.mounted.getSnapshot)
      const query = `?${new URLSearchParams({ session })}`
      const c = data?.case
      const [stage, next] = useWorkflowStage(session, c)
      const stageBody = useRef(null)
      useEffect(() => { if (stageBody.current) stageBody.current.scrollTop = 0 }, [stage])
      const proposal = c?.questionProposal
      const currentTitle = title ?? data?.draft?.title ?? ''
      const currentQuestions = questions ?? c?.questionDraft?.text ?? data?.draft?.questions ?? ''
      const materials = c?.materials.filter(material => !material.archived) ?? []
      const materialIds = (selected ?? c?.input?.materials ?? []).filter(id => materials.some(material => material.id === id))
      const limits = data?.materialUpload
      const attachmentIds = selectedAttachments.filter(id => data?.attachments.some(file => file.id === id && !file.included))
      const uploadIssue = limits && documents.length > 0 && (
        documents.length > limits.maxFiles ? `每批最多 ${limits.maxFiles} 份文档。`
          : documents.some(file => !file.size || file.size > limits.maxFileBytes) ? '请移除空文件或超过 20 MiB 的文件。'
          : documents.reduce((sum, file) => sum + file.size, 0) > limits.maxBatchBytes ? '本批文档合计超过 64 MiB。'
          : documents.some(file => !limits.extensions.some(ext => file.name.toLowerCase().endsWith(ext))) ? '请移除格式不受支持的文件。'
          : '')
      const version = c?.questionVersions.at(-1)
      const selectStage = id => chooseStage(session, id)
      function openReview(id, comparison) {
        if (comparison) reviewTargets.set(session, `so-compare-${session}-${comparison}`)
        else if (id === 'facts') reviewTargets.set(session, `so-instance-results-${session}`)
        else reviewTargets.delete(session)
        selectStage(id)
        ctx.layout.selectPanel(reviewPanel)
      }

      useEffect(() => {
        const abort = new AbortController()
        const refresh = () => request(query, undefined, abort.signal)
          .then(updated => { if (!abort.signal.aborted) setData(updated) })
          .catch(problem => { if (!abort.signal.aborted) setError(problem.message) })
        void refresh()
        const interval = setInterval(refresh, 2250)
        return () => { abort.abort(); clearInterval(interval) }
      }, [session])
      useEffect(() => {
        if (mounted !== session) return
        const abort = new AbortController()
        request('', { session, action: 'open' }, abort.signal).catch(() => {})
        return () => abort.abort()
      }, [mounted, session])

      async function startNewCase() {
        setBusy(true)
        setError('')
        try { openCaseConversation(ctx, await ctx.sessions.create()) }
        catch (problem) { setError(problem.message) }
        finally { setBusy(false) }
      }

      async function act(action, fields, resetQuestions = false) {
        setError('')
        setBusy(true)
        try {
          await request('', { action, session, ...fields })
          setData(await request(query))
          if (resetQuestions) setQuestions(null)
          if (action === 'confirm-input') setSelected(null)
        } catch (problem) { setError(problem.message) }
        finally { setBusy(false) }
      }

      async function includeMaterials(include) {
        setMaterialError('')
        setMaterialNotice('')
        setBusy(true)
        try {
          const result = await include()
          const added = result.files.filter(file => file.status === 'added').length
          const existing = result.files.length - added
          setMaterialNotice(`已纳入 ${number(added)} 份材料${existing ? `，${number(existing)} 份内容已在案例中` : ''}。`)
          await request(query).then(setData).catch(() => {})
          return true
        } catch (problem) { setMaterialError(problem.message); return false }
        finally { setBusy(false) }
      }

      async function uploadDocuments() {
        const body = new FormData()
        for (const file of documents) body.append('files', file)
        if (await includeMaterials(() => fetch(`${api}/materials${query}`, { method: 'POST', body }).then(readJson))) setDocuments([])
      }

      async function includeSelectedAttachments(ids) {
        if (await includeMaterials(() => request('', { action: 'include-attachments', session, attachments: ids }))) {
          setSelectedAttachments(prior => prior.filter(id => !ids.includes(id)))
        }
      }

      const errorNotice = error && h('p', { role: 'alert', className: 'so-error' }, error)
      if (!data) return h('div', { className: 'so-panel' }, errorNotice || h('p', { role: 'status' }, '正在读取案例…'))
      if (!c) return h('div', { className: 'so-panel' },
        h('h2', null, '建立案例'),
        h('p', { className: 'so-muted' }, '当前对话会关联到新案例。业务问题可稍后补齐。'),
        errorNotice,
        h('form', { className: 'so-form', onSubmit: event => {
          event.preventDefault()
          void act('create', { title: currentTitle, questions: currentQuestions }, true)
        } },
        h('label', null, '案例名称', h('input', { required: true, maxLength: 140, value: currentTitle, onChange: e => setTitle(e.target.value) })),
        h('label', null, '业务问题', h('textarea', { rows: 5, maxLength: 40000, value: currentQuestions, placeholder: '可请 AI 从当前对话起草', onChange: e => setQuestions(e.target.value) })),
        h('button', { type: 'submit', className: 'so-primary', disabled: busy || !currentTitle.trim() }, '建立案例')),
      )

      const prefix = `so-case-flow-${session}`
      const inputs = stage === 'inputs' && h('div', null,
        h('section', null,
          h('h3', null, '业务问题'),
          version && h('details', null, h('summary', null, `已确认 · 第 ${c.questionVersions.length} 版`), h('p', { className: 'so-lines' }, version.text)),
          proposal && h('details', null, h('summary', null, 'AI 建议'), h('p', { className: 'so-lines' }, proposal.text),
            button('用作问题草稿', () => setQuestions(proposal.text))),
          h('label', null, '草稿', h('textarea', { rows: 5, maxLength: 40000, value: currentQuestions, onChange: e => setQuestions(e.target.value) })),
          h('div', { className: 'so-actions' },
            button('保存草稿', () => act('save-questions', { questions: currentQuestions }, true), { disabled: busy }),
            button('确认问题', () => act('confirm-questions', { questions: currentQuestions }, true), { disabled: busy || !currentQuestions.trim() }))),
        h('section', null,
          h('h3', null, '案例材料'),
          materials.length ? h('ul', { className: 'so-materials' }, materials.map(material =>
            h('li', { key: material.id }, h('input', { type: 'checkbox', checked: materialIds.includes(material.id),
              'aria-label': `选用 ${material.name}`, onChange: e => setSelected(e.target.checked
                ? [...materialIds, material.id] : materialIds.filter(id => id !== material.id)) }),
            h('a', { href: materialHref(c.id, material), target: '_blank', rel: 'noreferrer' }, material.name),
            material.revision > 1 && h('small', null, `第 ${material.revision} 版`))))
            : h('p', { className: 'so-muted' }, '尚无共享材料。'),
          limits && h('div', { className: 'so-actions' },
            button('批量上传本地文档', () => picker.current?.click(), { disabled: busy })),
          limits && h('input', { ref: picker, type: 'file', hidden: true, multiple: true, accept: limits.extensions.join(','),
            'aria-label': '选择本地文档', disabled: busy, onChange: event => {
              const files = [...event.target.files]
              event.target.value = ''
              if (files.length) { setDocuments(files); setMaterialError(''); setMaterialNotice('') }
            } }),
          documents.length > 0 && h('div', { className: 'so-upload-review', 'aria-label': '待纳入本地文档' },
            h('strong', null, `待确认的 ${number(documents.length)} 份本地文档`),
            h('ul', { className: 'so-materials' }, documents.map((file, index) => h('li', { key: `${index}-${file.name}` },
              h('span', { className: 'so-material-filename' }, file.name, h('small', null, ` · ${number(file.size)} 字节`)),
              button('移除', () => setDocuments(prior => prior.filter((_file, offset) => offset !== index)), {
                disabled: busy, 'aria-label': `移除 ${file.name}`,
              })))),
            uploadIssue && h('p', { className: 'so-error' }, uploadIssue),
            h('div', { className: 'so-actions' },
              button('确认批量纳入', uploadDocuments, { className: 'so-primary', disabled: busy || Boolean(uploadIssue) }),
              button('取消上传', () => { setDocuments([]); setMaterialError('') }, { disabled: busy }))),
          data.attachments.length > 0 && h('details', null, h('summary', null, '当前对话附件'),
            h('ul', { className: 'so-materials' }, data.attachments.map(file =>
              h('li', { key: file.id }, !file.included && h('input', { type: 'checkbox', 'aria-label': `选择附件 ${file.name}`,
                checked: attachmentIds.includes(file.id), disabled: busy, onChange: event => setSelectedAttachments(prior => event.target.checked
                  ? [...prior, file.id] : prior.filter(id => id !== file.id)) }),
              h('span', { className: 'so-material-filename' }, file.name, h('small', null, ` · ${number(file.bytes)} 字节`)),
              file.included ? h('small', null, '已纳入')
                : button('纳入案例', () => includeSelectedAttachments([file.id]), { disabled: busy })))),
            button('纳入选中的对话附件', () => includeSelectedAttachments(attachmentIds), { disabled: busy || !attachmentIds.length })),
          materialError && h('p', { role: 'alert', className: 'so-error' }, materialError),
          materialNotice && h('p', { role: 'status', className: 'so-muted' }, materialNotice),
          h('div', { className: 'so-actions' }, button('确认本次输入', () => act('confirm-input', { materials: materialIds }), {
            className: 'so-primary', disabled: busy || !version || materialIds.length === 0,
          })), c.input && h('div', null, h('p', { className: 'so-muted', role: 'status' },
            `已确认生成输入 · ${number(c.input.materials.length)} 份材料`),
            h(MaterialPreview, { key: c.input.id, c, session }))))
      const mode = stage === 'runs' ? 'ontology' : 'facts'
      const runs = ['runs', 'facts'].includes(stage) && h('div', null,
        h(RunStage, { key: mode, c, data, mode, session, act, busy }),
        h('div', { className: 'so-actions' },
          stage === 'runs' && c.schemaDraft && button('前往 Schema 审阅', () => selectStage('schema')),
          stage === 'facts' && c.runs.some(run => run.mode === 'facts' && run.status === 'succeeded') &&
            button('打开实例审阅', () => openReview('facts')),
          button(stage === 'runs' ? '比较 Schema 运行' : '比较实例运行', () => openReview(stage, mode))))
      return h('div', { className: 'so-panel so-case-panel' },
        h('header', { className: 'so-case-header' }, h('h2', null, c.title),
          h('div', { className: 'so-case-header-actions' }, button('全宽审阅', () => openReview(stage), { disabled: busy }),
            button('新建案例', startNewCase, { disabled: busy, title: '打开一条新的 DSH 对话并建立案例' }))),
        h(WorkflowTabs, { prefix, stage, onChange: selectStage, disabled: busy }),
        h('div', { className: 'so-next-step' }, h('small', null, next.label === '已验收' ? '当前状态' : '下一步'),
          h('strong', null, next.label), stage !== next.stage && button('前往', () => selectStage(next.stage), {
            'aria-label': `前往${workflowStages.find(([id]) => id === next.stage)[1]}`, disabled: busy,
          })),
        h('div', { className: 'so-workflow-content', role: 'tabpanel', ref: stageBody, id: `${prefix}-view`,
          'aria-labelledby': `${prefix}-${stage}` },
          errorNotice, inputs, runs,
          stage === 'schema' && h('section', null, h('h3', null, 'Schema 审阅'),
            h('p', { className: 'so-muted' }, c.schemaDraft ? `当前草稿 ${c.schemaDraft.revision.slice(0, 8)} · ${number(c.schemas.length)} 个已定稿版本`
              : '请先生成候选，也可以打开审阅导入已有 Schema。'),
            h('div', { className: 'so-actions' }, button('打开 Schema 审阅', () => openReview('schema'), { className: 'so-primary' }),
              c.schemaDraft && button('检查语义覆盖', () => selectStage('quality')))),
          stage === 'quality' && h('section', null, h('h3', null, '7+1 语义覆盖与质量'),
            h('p', { className: 'so-muted' }, c.qualitySummary
              ? `${number(c.qualitySummary.mapped)} 项已映射 · ${number(c.qualitySummary.pending)} 项待专家确认`
              : c.schemaDraft ? '当前草稿待评估。' : '请先生成或导入 Schema 草稿。'),
            h('div', { className: 'so-actions' }, button('运行质量评估', () => act('assess-schema', { revision: c.schemaDraft.revision }), {
              className: 'so-primary', disabled: busy || !c.schemaDraft,
            }), button('打开逐项报告', () => openReview('quality'), { disabled: !c.schemaDraft }),
            button('返回 Schema 审阅', () => selectStage('schema')))),
          stage === 'diagnosis' && h('section', null, h('h3', null, '诊断与验收'),
            h('ul', { className: 'so-checkpoint-list' },
              h('li', null, availableFlows(c).length ? '已确认对照规则' : '待审阅流程并生成规则'),
              h('li', null, c.cards?.length ? '已确认验收判据' : '待确认验收问题和判据'),
              h('li', null, c.diagnoses?.length ? `已记录 ${number(c.diagnoses.length)} 次诊断` : '待运行 AI 和规则诊断')),
            button('打开诊断与验收', () => openReview('diagnosis'), { className: 'so-primary' }))),
      )
    }

    function Cases({ ctx }) {
      const [cases, setCases] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      useEffect(() => {
        const abort = new AbortController()
        request('', undefined, abort.signal).then(value => setCases(value.cases))
          .catch(problem => { if (!abort.signal.aborted) setError(problem.message) })
        return () => abort.abort()
      }, [])
      async function newConversation(id) {
        setBusy(true)
        setError('')
        try {
          const session = await ctx.sessions.create()
          if (id) await request('', { session, caseId: id, action: 'link' })
          openCaseConversation(ctx, session)
        } catch (problem) { setError(problem.message) }
        finally { setBusy(false) }
      }
      return h('main', { className: 'so-page' }, h('header', null, h('h1', null, '案例'),
        h('div', { className: 'so-case-header-actions' },
          button('返回对话', () => ctx.layout.selectPanel(null), { disabled: busy }),
          button('新建案例', () => newConversation(), { className: 'so-primary', disabled: busy }))),
      error && h('p', { role: 'alert', className: 'so-error' }, error),
      cases?.length ? h('ul', { className: 'so-case-list' }, cases.map(c => h('li', { key: c.id },
        h('div', { className: 'so-case-summary' }, h('strong', null, c.title), h('small', null, ` · ${c.sessions.length} 条对话`)),
        h('div', { className: 'so-actions' },
          button('继续上次对话', () => openCaseConversation(ctx, c.lastSession), { disabled: busy }),
          button('在此案例新建对话', () => newConversation(c.id), { disabled: busy })),
        c.sessions.length > 1 && h('details', null, h('summary', null, '全部对话'),
          c.sessions.map((session, index) => h('div', { key: session },
            button(`对话 ${index + 1}${session === c.lastSession ? ' · 上次使用' : ''}`, () => openCaseConversation(ctx, session), { disabled: busy })))))))
        : h('p', { className: 'so-muted' }, cases ? '还没有案例。点击「新建案例」开始。' : '正在读取案例…'))
    }

    const factStatus = { candidate: '待审阅', observation: '已确认观测', inference: '已确认推断', rejected: '已拒绝' }

    function FactReview({ run, c, busy, act, target }) {
      const [selected, setSelected] = useState([])
      const [active, setActive] = useState(null)
      const [note, setNote] = useState('')
      const [row, setRow] = useState(null)
      const [evidence, setEvidence] = useState([])
      const [page, setPage] = useState(0)
      const facts = run.result.facts ?? []
      function select(index) {
        const fact = facts[index]
        setActive(index)
        setNote(fact.decision?.note ?? '')
        setEvidence(fact.decision?.evidence ?? fact.evidence)
        setRow(fact.decision?.row ?? fact.row)
      }
      useEffect(() => {
        if (target) { setPage(Math.floor(target.index / 40)); select(target.index) }
      }, [target])
      useEffect(() => {
        if (target && active === target.index && page === Math.floor(active / 40)) {
          document.getElementById(`so-fact-${run.id}-${active}`)?.scrollIntoView({ block: 'nearest' })
        }
      }, [target, page, active, run.id])
      const submit = (kind, ids, individual = false) => {
        const original = individual && facts[ids[0]]?.row
        const changed = individual && row?.some((value, index) => value !== original?.[index])
        void act('review-facts', { runId: run.id, indices: ids, kind,
          ...(individual && { note, evidence, ...(changed && { row }) }) })
        if (!individual) setSelected([])
      }
      return h('div', { className: 'so-fact-review' },
        h('div', { className: 'so-actions' },
          button(`批量确认观测（${selected.length}）`, () => submit('observation', selected), { disabled: busy || !selected.length }),
          button('上一页', () => setPage(page - 1), { disabled: page === 0 }),
          button('下一页', () => setPage(page + 1), { disabled: (page + 1) * 40 >= facts.length })),
        h('ol', { className: 'so-facts', start: page * 40 + 1 }, facts.slice(page * 40, (page + 1) * 40).map((fact, i) => {
          const index = i + page * 40
          return h('li', { key: index, id: `so-fact-${run.id}-${index}` },
            h('label', null, h('input', { type: 'checkbox', checked: selected.includes(index),
              disabled: !!fact.decision || !fact.evidence.length || !fact.schemaBound || fact.conflict,
              onChange: event => setSelected(event.target.checked ? [...selected, index] : selected.filter(id => id !== index)) }),
              fact.subjectLabel && h('strong', null, fact.subjectLabel, fact.objectLabel && ` → ${fact.objectLabel}`, ' '),
              h('code', null, (fact.decision?.row ?? fact.row).join(' '))),
            fact.decision && h('span', { className: 'so-muted' }, ` · ${factStatus[fact.decision.kind]}`),
            button('逐项审阅', () => active === index ? setActive(null) : select(index)),
            active === index && h('div', { className: 'so-form' },
              h('p', { className: 'so-muted' }, fact.conflict ? '同一对象和属性有多个候选值，请核对原文及基数。' : '选择支持该实例的原文证据。'),
              ...row.map((value, j) => h('label', { key: j }, ['主语', '谓词', '宾语'][j], h('input', {
                value, onChange: event => setRow(row.map((part, i) => i === j ? event.target.value : part)),
              }))),
              h('label', null, '证据', h('select', { multiple: true, value: evidence,
                onChange: event => setEvidence([...event.target.selectedOptions].map(option => option.value)) },
              run.result.anchors.map(anchor => h('option', { key: anchor.id, value: anchor.id }, anchor.locator)))),
              h('ul', null, run.result.anchors.filter(anchor => evidence.includes(anchor.id)).map(anchor => {
                const material = c.materials.find(item => item.id === anchor.materialId)
                return material && h('li', { key: anchor.id }, h('a', { target: '_blank', rel: 'noreferrer',
                  href: `${materialHref(c.id, material)}${anchor.page ? `#page=${anchor.page}` : ''}` }, anchor.locator))
              })),
              h('label', null, '理由', h('textarea', { rows: 3, value: note, onChange: event => setNote(event.target.value) })),
              h('div', { className: 'so-actions' },
                button('确认观测', () => submit('observation', [index], true), { disabled: busy || !evidence.length }),
                button('确认推断', () => submit('inference', [index], true), { disabled: busy || !evidence.length || !note.trim() }),
                button('拒绝', () => submit('rejected', [index]), { disabled: busy }))),
          )
        })),
      )
    }

    function flowSourceLink(c, flow, edge) {
      const source = flow.sources?.find(item => item.id === edge.source)
      const material = c.materials.find(item => item.id === (source?.materialId ?? flow.material))
      const page = source ? source.page : flow.page
      return material && h('a', { className: 'so-evidence-link', href: `${materialHref(c.id, material)}${page ? `#page=${page}` : ''}`,
        target: '_blank', rel: 'noreferrer' }, source?.locator ?? edge.locator)
    }

    function FlowDiagram({ c, flow }) {
      const [selected, setSelected] = useState('')
      const graph = useMemo(() => ({
        classes: new Map(Object.values(flow.nodes).map(node => [node.id, { ...node, shape: 'instance', kind: 'flow-step',
          label: node.title, properties: node.id === flow.start ? ['起点'] : node.edges.length ? [] : ['终点'] }])),
        edges: Object.values(flow.nodes).flatMap(node => node.edges.map(edge => ({ ...edge, from: node.id, kind: 'transition' }))),
      }), [flow.id])
      const step = graph.classes.get(selected)
      const comparison = { eq: '=', ne: '≠', lt: '<', le: '≤', gt: '>', ge: '≥' }
      const condition = (edge, node) => edge.conditionText || edge.conditions?.map(({ field, op, value }) =>
        `${field} ${comparison[op]} ${JSON.stringify(value)}`).join(' 且 ') || (node.field ? `${node.field} = ${JSON.stringify(edge.equals)}` : '')
      return h('div', { className: 'so-flow-graph' },
        h(OntologyGraph, { graph, session: `${c.id}:flow:${flow.id ?? flow.start}`, instances: 'workflow',
          selected, centerId: flow.start, onSelect: node => setSelected(node.id), inspector: step && h('aside', {
            className: 'so-graph-inspector so-instance-inspector', 'aria-label': '流程节点详情',
          }, h('div', { className: 'so-inspector-nav' }, button('关闭侧栏', () => setSelected(''))),
          h('h3', null, step.title), step.edges.map(edge => h('div', { key: edge.id, className: 'so-flow-branch' },
            h('strong', null, edge.label), h('p', null, condition(edge, step)),
            button(flow.nodes[edge.to].title, () => setSelected(edge.to)), flowSourceLink(c, flow, edge),
            flow.sources?.find(item => item.id === edge.source)?.quote && h('blockquote', { className: 'so-lines so-muted' },
              flow.sources.find(item => item.id === edge.source).quote)))) }),
        h('ol', { className: 'so-flow-steps' }, [...graph.classes.values()].map(node => h('li', { key: node.id },
          button(node.title, () => setSelected(node.id), { 'aria-pressed': selected === node.id }),
          node.edges.length > 0 && h('ul', null, node.edges.map(edge => h('li', { key: edge.id },
            `${edge.label} → ${flow.nodes[edge.to].title}`, flowSourceLink(c, flow, edge))))))))
    }

    function DiagnosticReview({ c, busy, act, report, model }) {
      const [flow, setFlow] = useState('')
      const [flowOpen, setFlowOpen] = useState(false)
      const [focus, setFocus] = useState('')
      const [flowDraftId, setFlowDraftId] = useState('')
      const [flowId, setFlowId] = useState('')
      const [priorFlowId, setPriorFlowId] = useState('')
      const [questionEdit, setQuestion] = useState(null)
      const [criteriaEdit, setCriteria] = useState(null)
      const [inputs, setInputs] = useState('{}')
      const [synthetic, setSynthetic] = useState(false)
      const [reason, setReason] = useState('')
      const [from, setFrom] = useState('diagnosis')
      const [runId, setRunId] = useState(null)
      const [diagnosisId, setDiagnosisId] = useState(null)
      const materials = c.materials.filter(material => !material.archived)
      const batch = c.runs.filter(run => run.mode === 'facts' && run.status === 'succeeded' && !usesArchivedMaterials(c, run.snapshot?.materials))
      const run = batch.find(item => item.id === runId) ?? batch.at(-1)
      const flows = availableFlows(c)
      const flowVersion = flows.find(item => item.id === flowId) ?? flows.at(-1)
      const flowDrafts = (c.flowDrafts ?? []).filter(item => !item.flow || flowAvailable(c, item.flow))
      const flowDraft = flowDrafts.find(item => item.id === flowDraftId)
      const card = c.cards?.at(-1)
      const question = questionEdit ?? c.cardDraft?.question ?? ''
      const criteria = criteriaEdit ?? c.cardDraft?.criteria.join('\n') ?? ''
      const diagnosis = c.diagnoses?.find(item => item.id === diagnosisId) ?? c.diagnoses?.at(-1)
      const recordFlow = c.flows?.find(item => item.id === diagnosis?.flowId)
      const newMaterials = diagnosis?.decision?.verdict === 'pass' && materials.some(item => item.includedAt > diagnosis.decision.signedAt)
      const reviewed = batch.some(item => item.result?.facts.some(fact => fact.decision && fact.decision.kind !== 'rejected'))

      function evidenceList(ids) {
        const batch = c.runs.find(item => item.id === diagnosis?.runId)
        const evidence = (ids ?? []).flatMap(id => diagnosis?.evidence.find(item => item.id === id)?.evidence ?? [])
        return [...new Set(evidence)].map(id => {
          const anchor = batch?.result?.anchors.find(item => item.id === id)
          const source = c.materials.find(item => item.id === anchor?.materialId)
          return source && h('a', { key: id, className: 'so-evidence-link', target: '_blank', rel: 'noreferrer',
            href: `${materialHref(c.id, source)}${anchor.page ? `#page=${anchor.page}` : ''}` }, anchor.locator)
        })
      }

      function asJson(value, action, field, extra = {}) {
        try { return act(action, { ...extra, [field]: JSON.parse(value) }) }
        catch { report('JSON 格式无效，请检查括号和引号。') }
      }

      function openFlowDraft(item) {
        setPriorFlowId('')
        setFlowDraftId(item?.id ?? '')
        setFlow(item?.flow ? JSON.stringify({ title: item.flow.title ?? '', start: item.flow.start,
          nodes: Object.values(item.flow.nodes) }, null, 2) : '')
      }

      function editManualFlow(template) {
        setFlowDraftId('')
        setPriorFlowId('')
        setFlow(JSON.stringify(template, null, 2))
      }

      function path(title, result) {
        const statuses = { completed: '已到达路径终点', missing: '缺少判断', unmatched: '无匹配分支', cycle: '路径循环',
          failed: 'AI 执行失败', ambiguous: '多个分支同时命中', unsupported: '条件待专家补充' }
        return h('article', null, h('h3', null, title), h('p', null, statuses[result.status] ?? result.status),
          h('ol', null, (result.path ?? []).map(edge => h('li', { key: edge.id },
            h('strong', null, `${recordFlow?.nodes[edge.from]?.title} · ${edge.label} → ${recordFlow?.nodes[edge.to]?.title}`),
            edge.inference && ' · 推断', edge.reason && h('p', null, edge.reason), evidenceList(edge.evidence),
            recordFlow && flowSourceLink(c, recordFlow, edge)))),
          (result.missing || result.error) && h('p', { className: 'so-muted' }, result.missing || result.error))
      }

      return h('section', { className: 'so-diagnostics' }, h('h2', null, '诊断与验收'),
        h('details', { onToggle: event => setFlowOpen(event.currentTarget.open) },
          h('summary', null, flowVersion ? `流程与对照规则 · ${flows.length} 个已审阅版本` : '流程与对照规则'),
          flowVersion && h('label', null, '已审阅流程', h('select', { value: flowVersion.id, onChange: event => setFlowId(event.target.value) },
            flows.slice().reverse().map(item => h('option', { key: item.id, value: item.id },
              `${item.title || '流程'} · ${item.id.slice(0, 8)}`)))),
          h('label', null, '起草范围（选填）', h('input', { value: focus, onChange: event => setFocus(event.target.value) })),
          h('div', { className: 'so-actions' },
            button('从已确认材料起草流程', async () => {
              const proposed = await act('draft-flow', { focus })
              if (proposed) openFlowDraft(proposed)
            }, { disabled: busy || !model?.ready || !c.input }),
            materials.length > 0 && button('人工填写流程', () => editManualFlow({ title: '',
              material: c.input?.materials[0] ?? materials[0].id, start: 'start', nodes: [{ id: 'start', title: '', edges: [] }] })),
            flowVersion && button('修订所选流程', () => {
              editManualFlow({ title: flowVersion.title ?? '', material: flowVersion.material, page: flowVersion.page,
                start: flowVersion.start, nodes: Object.values(flowVersion.nodes) })
              setPriorFlowId(flowVersion.id)
            })),
          flowDrafts.length > 0 && h('label', null, 'AI 流程草稿', h('select', { value: flowDraftId, onChange: event => {
            openFlowDraft(flowDrafts.find(item => item.id === event.target.value))
          } }, h('option', { value: '' }, '选择草稿'), flowDrafts.slice().reverse().map(item =>
            h('option', { key: item.id, value: item.id }, item.flow?.title || `依据待确认 · ${item.id.slice(0, 8)}`)))),
          flowDraft?.gaps.length > 0 && h('ul', { className: 'so-muted' }, flowDraft.gaps.map((gap, index) => h('li', { key: index }, gap))),
          h('label', null, '核对流程节点、分支和原文位置', h('textarea', { rows: 9, value: flow, onChange: event => setFlow(event.target.value) })),
          button('确认流程并生成规则', async () => {
            if (await asJson(flow, 'approve-flow', 'flow', { draftId: flowDraftId, priorFlowId })) {
              setFlowId('')
              openFlowDraft(null)
            }
          },
            { disabled: busy || !flow.trim() }),
          flowOpen && (flowDraft?.flow ?? flowVersion) && h(FlowDiagram, { key: flowDraft?.flow ? flowDraft.id : flowVersion.id,
            c, flow: flowDraft?.flow ?? flowVersion })),
        h('details', null, h('summary', null, card ? `验收判据 · ${c.cards.length} 版` : '确认主验收问题和判据'),
          card && h('p', { className: 'so-lines' }, `${card.question}\n${card.criteria.join('\n')}`),
          h('label', null, '主验收问题', h('input', { value: question, onChange: event => setQuestion(event.target.value) })),
          h('label', null, '验收判据，每行一条', h('textarea', { rows: 4, value: criteria, onChange: event => setCriteria(event.target.value) })),
          h('div', { className: 'so-actions' }, button('保存验收草稿', () => act('save-card', { question, criteria }), { disabled: busy }),
            button('确认判据版本', () => act('approve-card', { question, criteria }), { disabled: busy || !reviewed || !question.trim() || !criteria.trim() }))),
        flowVersion && card && run && h('div', { className: 'so-form' },
          model && h('p', { className: 'so-muted' }, model.ready ? `模型 · ${modelLabel(model)}` : model.error),
          h('label', null, '实例批次', h('select', { value: run.id, onChange: event => setRunId(event.target.value) },
            batch.map(item => h('option', { key: item.id, value: item.id }, `${item.engine} · ${item.id.slice(0, 8)}`)))),
          h('label', null, '诊断输入 JSON', h('textarea', { rows: 3, value: inputs, onChange: event => setInputs(event.target.value) })),
          h('label', null, h('input', { type: 'checkbox', checked: synthetic, onChange: event => setSynthetic(event.target.checked) }), '合成输入'),
          button('运行 AI 和规则诊断', () => { setDiagnosisId(null); asJson(inputs, 'diagnose', 'inputs', { runId: run.id, synthetic, flowId: flowVersion.id }) }, { disabled: busy })),
        diagnosis && h('div', null,
          diagnosis.model && h('p', { className: 'so-muted' }, `本次诊断模型 · ${modelLabel(diagnosis.model)}`),
          c.diagnoses.length > 1 && h('label', null, '诊断历史', h('select', { value: diagnosis.id, onChange: event => setDiagnosisId(event.target.value) },
            c.diagnoses.slice().reverse().map(item => h('option', { key: item.id, value: item.id },
              `${new Date(item.createdAt).toLocaleString()} · ${item.inputKind} · ${item.id.slice(0, 8)}`)))),
          h('div', { className: 'so-schema-grid' }, path('AI 路径', diagnosis.ai), path('规则路径', diagnosis.rule)),
          diagnosis.difference && h('p', null, `首处分歧：${recordFlow?.nodes[diagnosis.difference.node]?.title ?? diagnosis.difference.node}`),
          h('ol', null, (diagnosis.ai.recommendations ?? []).map((item, index) => h('li', { key: index },
            h('strong', null, `${item.criterion} · ${ { pass: '建议通过', fail: '建议不通过', unknown: '待确认' }[item.result] }`), h('p', null, item.reason), evidenceList(item.evidence)))),
          diagnosis.decision ? h('p', null, `${diagnosis.decision.verdict === 'pass' ? '已验收' : '未通过'} · ${diagnosis.decision.reason}`)
            : h('div', { className: 'so-actions' },
              button('签发通过', () => act('sign', { decision: 'pass', diagnosisId: diagnosis.id, reason }), { disabled: busy || diagnosis.ai.status === 'failed' }),
              button('签发未通过', () => act('sign', { decision: 'fail', diagnosisId: diagnosis.id, reason }), { disabled: busy })),
          newMaterials && h('p', null, '验收后有新材料纳入案例，可以开启复核。'),
          diagnosis.decision?.verdict === 'fail' && diagnosis.ai.rework && h('p', null, `AI 返工建议 · ${diagnosis.ai.rework.from} · ${diagnosis.ai.rework.reason}`),
          h('label', null, '决定理由', h('textarea', { rows: 3, value: reason, onChange: event => setReason(event.target.value) })),
          diagnosis.decision && (newMaterials || diagnosis.decision.verdict === 'fail') && h('div', { className: 'so-actions' },
            h('select', { value: from, onChange: event => setFrom(event.target.value), 'aria-label': '重做起点' },
              h('option', { value: 'schema' }, 'Schema'), h('option', { value: 'facts' }, '实例'), h('option', { value: 'diagnosis' }, '诊断')),
            button(newMaterials ? '开启复核' : '记录返工起点', () => act('follow-up', { from, diagnosisId: diagnosis.id, reason }), { disabled: busy || !reason.trim() })),
          h('p', { className: 'so-muted' }, `已保存 ${c.diagnoses.length} 次诊断和 ${c.followUps?.length ?? 0} 次复核或返工。`)),
      )
    }

    function CompareReview({ c, busy, act, mode, session }) {
      const [left, setLeft] = useState('')
      const [right, setRight] = useState('')
      const [difference, setDifference] = useState(null)
      const [choices, setChoices] = useState({})
      const successful = c.runs.filter(run => run.mode === mode && run.status === 'succeeded')
      const schema = mode === 'ontology'
      const comparable = (a, b) => a.id !== b.id && a.schemaId === b.schemaId && a.snapshot.question === b.snapshot.question &&
        JSON.stringify(a.snapshot.materials) === JSON.stringify(b.snapshot.materials)
      const candidates = successful.filter(run => successful.some(other => comparable(run, other)))
      const first = successful.find(run => run.id === left)
      const second = successful.find(run => run.id === right)
      const available = first ? candidates.filter(run => comparable(first, run)) : []
      const pair = { leftRun: left, rightRun: right }
      const proposal = schema ? c.fusion : null
      const choose = (index, value) => setChoices({ ...choices, [proposal.id]: { ...choices[proposal.id], [index]: value } })
      const options = items => [h('option', { key: 'empty', value: '' }, '选择运行'), ...items.map(run => h('option', {
        key: run.id, value: run.id,
      }, `${run.engine} · ${run.mode === 'facts' ? '实例' : 'Schema'} · ${run.id.slice(0, 8)}`))]
      const show = item => item.row ? item.row.join(' ') : `${item.label} — ${item.definition || item.id}`
      const column = (label, items) => h('div', null, h('strong', null, label), h('ul', null, items.map((item, i) => h('li', { key: i }, show(item)))))
      return h('section', { id: `so-compare-${session}-${mode}`, className: 'so-comparison' },
        h('h2', null, schema ? '比较 Schema 运行' : '比较实例运行'),
        !candidates.length && h('p', { className: 'so-muted' }, schema ? '使用同一材料和问题版本完成两次 Schema 生成后，可在此比较。'
          : '使用同一材料、问题版本和定稿 Schema 完成两次实例抽取后，可在此比较。'),
        candidates.length > 0 && h('div', { className: 'so-actions' },
          h('select', { value: left, 'aria-label': '左侧运行', onChange: event => { setLeft(event.target.value); setRight(''); setDifference(null) } }, options(candidates)),
          h('select', { value: right, 'aria-label': '右侧运行', onChange: event => { setRight(event.target.value); setDifference(null) } }, options(available)),
          button('比较', async () => setDifference(await act('compare', pair)), { disabled: busy || !second }),
          schema && first && button('让 AI 起草融合', () => act('propose-fusion', pair), { disabled: busy || !second })),
        difference && h('div', null, h('div', { className: 'so-schema-grid' },
          column('左侧独有', difference.onlyLeft), column('右侧独有', difference.onlyRight)),
          difference.changed.map((item, index) => h('div', { className: 'so-schema-grid', key: index }, column('左侧', [item.left]), column('右侧', [item.right])))),
        proposal && h('div', null, h('h3', null, '融合审阅'),
          proposal.pairs.some(item => item.safe) && button('采纳有共同原文依据的合并建议', () => {
            const accepted = Object.fromEntries(proposal.pairs.flatMap((item, index) => item.safe ? [[index, 'merge']] : []))
            setChoices({ ...choices, [proposal.id]: { ...accepted, ...choices[proposal.id] } })
          }, { disabled: busy }),
          proposal.pairs.map((item, index) => h('article', { key: index }, h('div', { className: 'so-schema-grid' },
            column('左侧定义与依据', [item.left, ...(item.left.evidence ?? []).map(id => ({ label: '证据', id }))]),
            column('右侧定义与依据', [item.right, ...(item.right.evidence ?? []).map(id => ({ label: '证据', id }))])),
            h('p', null, item.reason),
            h('select', { 'aria-label': `冲突 ${index + 1} 的处理方式`, value: choices[proposal.id]?.[index] ?? '', onChange: event => choose(index, event.target.value) },
              h('option', { value: '' }, `请选择 · 建议 ${ { left: '保留左侧', right: '保留右侧', merge: '合并', split: '拆分' }[item.choice] }`),
              h('option', { value: 'left' }, '保留左侧'), h('option', { value: 'right' }, '保留右侧'),
              item.left.kind === item.right.kind && h('option', { value: 'merge' }, '合并'), h('option', { value: 'split' }, '拆分')))),
          button('应用为融合草稿', () => act('apply-fusion', { fusionId: proposal.id,
            choices: proposal.pairs.map((_item, index) => choices[proposal.id]?.[index]) }), {
            disabled: busy || !proposal.pairs.every((_item, index) => choices[proposal.id]?.[index]),
          })),
      )
    }

    function SchemaGroups({ items, getElement, renderItem }) {
      const groups = new Map()
      for (const item of items) {
        const label = schemaTypeLabel(getElement(item).kind)
        const group = groups.get(label) ?? []
        group.push(item)
        groups.set(label, group)
      }
      return [...schemaTypes.values(), '其他元素'].flatMap(label => {
        const group = groups.get(label)
        if (!group?.length) return []
        const heading = `${label} · ${number(group.length)}`
        return h('div', { key: label, className: 'so-schema-group' }, h('h3', null, heading), h('ul', null, group.map(renderItem)))
      })
    }

    function classGraph(elements) {
      const classes = new Map(elements.filter(item => item.kind === 'class').map(item => [item.id, { ...item, properties: [] }]))
      const nonclasses = new Set(elements.filter(item => item.kind !== 'class').map(item => item.id))
      const edges = []
      const reference = id => {
        if (classes.has(id)) return true
        if (nonclasses.has(id) || id.startsWith(xsd)) return false
        classes.set(id, { id, kind: 'class', label: iriLabel(id), properties: [], reference: true })
        return true
      }
      const withoutEndpoints = []
      for (const item of elements) {
        if (item.kind === 'class') for (const to of schemaValues(item, 'parent')) {
          if (reference(to)) edges.push({ from: item.id, to, label: '子类', kind: 'subclass' })
        }
        if (item.kind === 'field') for (const id of schemaValues(item, 'domain')) {
          if (reference(id)) classes.get(id).properties.push(item.label)
        }
        if (item.kind === 'relation') {
          const from = schemaValues(item, 'domain').filter(reference)
          const to = schemaValues(item, 'range').filter(reference)
          if (!from.length || !to.length) withoutEndpoints.push(item)
          for (const start of from) for (const end of to) {
            edges.push({ from: start, to: end, label: item.label, kind: 'relation', pending: needsTypingReview(item) })
          }
        }
      }
      return { classes, edges, withoutEndpoints }
    }

    function classNeighborhood(graph, focus) {
      const center = focus && graph.classes.get(focus.id)
      if (!center) return null
      const neighbors = new Map()
      const connect = (from, to) => {
        if (!neighbors.has(from)) neighbors.set(from, new Set())
        neighbors.get(from).add(to)
      }
      for (const { from, to } of graph.edges) {
        connect(from, to)
        connect(to, from)
      }
      const distance = new Map([[center.id, 0]])
      const queue = [center.id]
      for (let index = 0; index < queue.length; index++) {
        const id = queue[index]
        for (const next of neighbors.get(id) ?? []) {
          if (distance.has(next)) continue
          distance.set(next, distance.get(id) + 1)
          queue.push(next)
        }
      }
      const outermost = distance.get(queue.at(-1))
      const depth = Math.min(focus.depth, Math.max(1, outermost))
      const classes = new Map(queue.filter(id => distance.get(id) <= depth).map(id => [id, graph.classes.get(id)]))
      const edges = graph.edges.filter(({ from, to }) => classes.has(from) && classes.has(to) &&
        Math.min(distance.get(from), distance.get(to)) < depth)
      return { center, depth, canExpand: depth < outermost, distance, graph: { classes, edges } }
    }

    function ClassLinks({ item, elements, classes, select, disabled }) {
      const parents = schemaValues(item, 'parent').map(id => classes.get(id)).filter(Boolean)
      const children = elements.filter(entry => entry.kind === 'class' && schemaValues(entry, 'parent').includes(item.id))
      const relations = elements.filter(entry => entry.kind === 'relation' &&
        ['domain', 'range'].some(side => schemaValues(entry, side).includes(item.id)))
      const properties = elements.filter(entry => entry.kind === 'field' && schemaValues(entry, 'domain').includes(item.id))
      return h('div', { className: 'so-class-links' },
        [['关系', relations], ['属性', properties], ['父类', parents], ['子类', children]].map(([label, entries]) =>
          h('div', { key: label }, h('h4', null, label),
            entries.length ? h('ul', null, entries.map(entry => h('li', { key: schemaElementKey(entry) },
              button(entry.label, () => select(entry), { disabled }),
              entry.kind === 'relation' && h('small', { className: 'so-muted' },
                ['domain', 'range'].flatMap(side => schemaValues(entry, side).includes(item.id) ? [side === 'domain' ? '起点' : '目标'] : []).join(' / ')),
              entry.kind === 'field' && h('small', { className: 'so-muted' }, schemaValues(entry, 'range').map(iriLabel).join(' / ')),
              needsTypingReview(entry) && h('small', { className: 'so-schema-pending' }, '待专家确认'))))
              : h('p', { className: 'so-muted' }, `暂无已声明的${label}`))))
    }

    function QualitySupplement({ item, notes, anchors, elements, proposals, checked, setChecked, busy, act, cite }) {
      const [note, setNote] = useState('')
      const [kind, setKind] = useState('expert')
      const [anchor, setAnchor] = useState('')
      const [quote, setQuote] = useState('')
      const [focus, setFocus] = useState('')
      const last = notes.at(-1)
      const infoFields = [['parent', '父类'], ['domain', '起点或适用类'], ['range', '目标类或数据类型']]

      function renderElement(element, lookup) {
        if (!element) return '无'
        return h('div', null, h('strong', null, element.label), element.definition && h('p', null, element.definition),
          infoFields.filter(([side]) => schemaValues(element, side).length).map(([side, label]) => h('p', { key: side },
            `${label} · ${schemaValues(element, side).map(id => lookup.get(id) ?? iriLabel(id)).join('、')}`)))
      }

      return h('details', { className: 'so-quality-feedback', open: Boolean(last) }, h('summary', null, '补充信息与修订'),
        last && h('div', { className: 'so-quality-note' },
          h('strong', null, last.kind === 'not_applicable' ? '专家确认不适用' : '专家补充'),
          h('p', { className: 'so-lines' }, last.note),
          h('small', { className: 'so-muted' }, `${last.reviewer} · ${new Date(last.createdAt).toLocaleString()}`),
          last.evidence && cite(last.evidence),
          notes.length > 1 && h('details', null, h('summary', null, '以往补充'), notes.slice(0, -1).reverse().map(entry =>
            h('div', { key: entry.id }, h('p', { className: 'so-lines' }, entry.note),
              h('small', null, `${entry.reviewer} · ${new Date(entry.createdAt).toLocaleString()}`), entry.evidence && cite(entry.evidence))))),
        h('form', { className: 'so-quality-note-form', onSubmit: async event => {
          event.preventDefault()
          const evidence = anchor ? { anchor, quote } : undefined
          if (await act('supplement-quality', { item: item.id, kind, note, evidence })) {
            setNote(''); setAnchor(''); setQuote('')
          }
        } },
        item.id !== 'GOAL' && h('label', null, '处理方式', h('select', { value: kind, onChange: event => setKind(event.target.value) },
          h('option', { value: 'expert' }, '补充业务信息'), h('option', { value: 'not_applicable' }, '确认不适用'))),
        h('label', null, '补充说明', h('textarea', { value: note, rows: 3, maxLength: 4000, required: true,
          'aria-label': `${item.id} 补充说明`, onChange: event => setNote(event.target.value) })),
        anchors.length > 0 && h('label', null, '原文位置（可选）', h('select', { value: anchor, onChange: event => setAnchor(event.target.value) },
          h('option', { value: '' }, '选择已确认材料的位置'), anchors.map(entry => h('option', { value: entry.id, key: entry.id }, entry.locator)))),
        anchor && h('label', null, '原文引文', h('textarea', { value: quote, rows: 2, maxLength: 500, required: true,
          onChange: event => setQuote(event.target.value) })),
        h('button', { type: 'submit', disabled: busy || !note.trim() || (anchor && !quote.trim()) }, '保存补充')),
        last?.kind === 'expert' && h('div', { className: 'so-quality-propose' },
          h('label', null, '关注元素（可选）', h('select', { value: focus, onChange: event => setFocus(event.target.value) },
            h('option', { value: '' }, '由 AI 选择相关元素'), elements.filter(element => element.kind !== 'constraint').map(element =>
              h('option', { key: schemaElementKey(element), value: element.id }, `${schemaTypeLabel(element.kind)} · ${element.label}`)))),
          button('生成 AI 修订建议', () => act('propose-quality-revision', { item: item.id, focus: focus || undefined }), { disabled: busy })),
        [...proposals].reverse().map(proposal => {
          const labels = side => new Map([...elements, ...proposal.changes.map(change => change[side]).filter(Boolean)]
            .map(element => [element.id, element.label]))
          const before = labels('before')
          const after = labels('after')
          return h('article', { key: proposal.id, className: 'so-quality-proposal' }, h('h4', null, 'AI 修订建议'),
            h('p', null, proposal.reason),
            proposal.changes.length > 0 && h('details', { open: proposal.canApply }, h('summary', null, `涉及 ${number(proposal.changes.length)} 个元素`),
              proposal.changes.map(change => h('div', { key: change.id, className: 'so-quality-change' },
                h('div', null, h('small', null, '修改前'), renderElement(change.before, before)),
                h('div', null, h('small', null, '修改后'), renderElement(change.after, after))))),
            proposal.remaining && h('p', { className: 'so-muted' }, `仍待核对 · ${proposal.remaining}`),
            proposal.canApply ? h('div', { className: 'so-actions' },
              h('label', null, h('input', { type: 'checkbox', disabled: busy, checked: checked.has(proposal.id),
                onChange: event => setChecked(proposal.id, event.target.checked) }), '加入批量采纳'),
              button('采纳此建议', () => act('apply-quality-revisions', { proposals: [proposal.id] }), { disabled: busy }))
              : h('p', { className: 'so-muted' }, proposal.applied ? '已采纳' : proposal.changes.length ? '依据或草稿已更新' : '本次未提出可采纳的结构修改'))
        }))
    }

    function QualityReview({ report, c, draft, review, busy, run, act, selectElement }) {
      const [checked, setChecked] = useState(new Set())
      const statuses = { pass: '通过', fail: '失败', pending: '待专家确认', not_run: '未运行', unsupported: '超出检查范围',
        mapped: '候选已映射', reviewed: '已有通过的正式验收', not_applicable: '专家确认不适用' }
      const gapLabels = { source: '缺原文依据', mapping: '缺可核对的结构或映射', artifact: '缺可执行产物',
        remaining: '仍有缺口', recheck: '补充后待复检' }
      const batch = (review?.proposals ?? []).filter(item => item.canApply && checked.has(item.id)).map(item => item.id)
      const feedback = item => h(QualitySupplement, { key: item.id, item, busy, act, cite, checked, elements: draft.elements,
        notes: (review?.notes ?? []).filter(note => note.item === item.id), anchors: report.sourceAnchors ?? [],
        proposals: (review?.proposals ?? []).filter(proposal => proposal.item === item.id),
        setChecked(id, included) {
          setChecked(prior => {
            const next = new Set(prior)
            if (included) {
              for (const proposal of review.proposals) if (proposal.item === item.id) next.delete(proposal.id)
              next.add(id)
            } else next.delete(id)
            return next
          })
        },
      })
      const cite = evidence => {
        const material = c.materials.find(item => item.id === evidence.materialId)
        return h('p', { className: 'so-schema-citation' }, h('q', null, evidence.quote),
          h('small', null, material
            ? h('a', { href: `${materialHref(c.id, material)}${evidence.page ? `#page=${evidence.page}` : ''}`,
              target: '_blank', rel: 'noreferrer' }, evidence.locator)
            : evidence.locator))
      }
      const sections = new Map()
      for (const entry of report?.templates ?? []) {
        if (!sections.has(entry.group)) sections.set(entry.group, [])
        sections.get(entry.group).push(entry)
      }
      return h('section', { className: 'so-quality', 'aria-label': 'Schema 质量报告' },
        h('div', { className: 'so-quality-header' }, h('h2', null, '7+1 语义覆盖与质量'),
          h('div', { className: 'so-actions' }, button('质量评估', run, { disabled: busy }),
            batch.length > 0 && button(`批量采纳（${number(batch.length)}）`, () => act('apply-quality-revisions', { proposals: batch }), { disabled: busy }),
            draft.canUndoQuality && button('撤销上次质量修订', () => act('undo-schema'), { disabled: busy }))),
        report && h('div', null,
          h('p', { role: 'status' }, `29 项中 ${report.summary.mapped} 项候选已映射 · ${report.summary.pending} 项待专家确认 · ${report.summary.sourced} 项有原文引文${report.summary.notApplicable ? ` · ${report.summary.notApplicable} 项确认不适用` : ''}`),
          report.recheck && h('div', { className: 'so-quality-recheck', role: 'status' },
            h('strong', null, report.recheck.action === 'undo' ? '已撤销并复检' : '已更新草稿并复检'),
            report.recheck.changes.length > 0 && h('ul', null, report.recheck.changes.map(item => h('li', { key: item.id },
              `${item.id} ${item.label} · ${item.before === item.after ? statuses[item.after] : `${statuses[item.before]} → ${statuses[item.after]}`}`)))),
          h('p', { className: 'so-muted' }, `草稿 ${report.revision.slice(0, 8)}${report.runId ? ` · 运行 ${report.runId.slice(0, 8)}` : ''}`),
          report.preparation === 'unavailable' && h('p', { className: 'so-muted' }, '生成时的语义陈述提取未完成。'),
          report.preparation === 'not_run' && h('p', { className: 'so-muted' }, '此草稿尚无生成时采集的语义陈述。'),
          h('details', { className: 'so-quality-checks' }, h('summary', null, '确定性检查'),
            h('ul', null, report.checks.map(check => h('li', { key: check.code }, `${check.label} · ${statuses[check.status]}`))),
            report.findings.length > 0 && h('ul', null, report.findings.map((finding, index) =>
              h('li', { key: index }, `${finding.message} `, finding.element &&
                h('code', null, finding.element))))),
          [...sections].map(([group, entries], index) =>
            h('details', { key: group, className: 'so-quality-group', open: index === 0 },
              h('summary', null, `${group} · ${entries.filter(item => item.status === 'mapped').length}/${entries.length} 已映射`),
              entries.map(entry => h('article', { key: entry.id, className: 'so-quality-item' },
                h('h3', null, `${entry.id} ${entry.label}`),
                h('span', { className: entry.status === 'pending' ? 'so-schema-pending' : 'so-muted' }, entry.refined ? '修订已通过结构复检' : statuses[entry.status]),
                entry.gaps?.map(gap => h('span', { className: 'so-schema-pending', key: gap }, gapLabels[gap])),
                entry.statements.map((statement, index) => h('div', { key: index }, h('p', null, statement.text), cite(statement))),
                entry.elements.length > 0 && h('div', { className: 'so-actions' }, entry.elements.map(item =>
                  button(item.label, () => selectElement(item.id), { key: item.id, disabled: busy }))),
                h('p', { className: 'so-muted' }, entry.gap), feedback(entry))))),
          h('details', { className: 'so-quality-group', open: true }, h('summary', null, `+1 目标与评估 · ${statuses[report.goal.status]}`),
            report.goal.questions && h('p', { className: 'so-lines' }, report.goal.questions),
            report.goal.expectations.map((row, index) => h('div', { key: index, className: 'so-quality-item' },
              h('p', null, `${row.question} · ${row.expected}`), row.evidence ? cite(row.evidence)
                : h('small', { className: 'so-muted' }, '未附原文引文，待专家确认。'))),
            report.goal.approvedCard && h('p', null, `已确认验收问题 · ${report.goal.approvedCard.question}`),
            report.goal.gap && h('p', { className: 'so-muted' }, report.goal.gap), feedback({ id: 'GOAL' }))))
    }

    function SchemaDetails({ item, draft, candidate, c, classes, select, disabled, discuss, beginEdit }) {
      const fields = item.kind === 'class' ? [] : schemaFields[item.kind] ?? []
      const anchors = candidate?.result?.anchors ?? []
      const evidence = citation => {
        const anchor = anchors.find(entry => entry.id === citation.anchor)
        const material = c.materials.find(material => material.id === anchor?.materialId)
        return h('div', { key: `${citation.anchor}:${citation.quote}`, className: 'so-schema-citation' },
          h('q', null, citation.quote), ' ',
          material ? h('a', { href: `${materialHref(c.id, material)}${anchor.page ? `#page=${anchor.page}` : ''}`,
            target: '_blank', rel: 'noreferrer' }, anchor.locator) : anchor?.locator ?? citation.anchor)
      }
      return h('div', null,
        h('h3', null, item.label), h('p', { className: 'so-muted' }, item.reference ? '引用类' : schemaTypeLabel(item.kind)),
        !item.reference && h('p', null, item.definition || '暂无定义'),
        h('dl', { className: 'so-schema-metadata' },
          h('dt', null, 'IRI'), h('dd', null, item.id),
          fields.flatMap(([key, label]) => {
            const values = schemaValues(item, key)
            const complex = item.complex_fields?.includes(key)
            const pending = item.field_states?.[key] === 'pending'
            return [h('dt', { key: `${key}-label` }, label),
              h('dd', { key }, values.map(value => {
                const related = classes.get(value)
                return h('div', { key: value, title: value },
                  related ? button(related.label, () => select(related), { disabled }) : iriLabel(value))
              }),
                complex && h('div', null, '匿名表达式（见 Turtle）'),
                pending && h('small', { className: 'so-schema-pending' }, '待专家确认'),
                !values.length && !complex && !pending && '未声明', item.field_evidence?.[key]?.map(evidence))]
          })),
        item.complex_fields?.includes('parent') && h('p', { className: 'so-muted' }, '父类包含匿名表达式（见 Turtle）'),
        item.evidence?.length > 0 && h('p', { className: 'so-lines' }, item.evidence.map(id => anchors.find(anchor => anchor.id === id)?.locator ?? id).join('\n')),
        !item.reference && h('div', { className: 'so-actions' },
          item.kind !== 'constraint' && button(`编辑${schemaTypeLabel(item.kind)}`, () => beginEdit(item), { disabled }),
          button('带回对话审阅', () => discuss(item), { disabled })),
        item.kind === 'class' && h(ClassLinks, { item, elements: draft.elements, classes, select, disabled }))
    }

    function SchemaEditor({ item, editor, setEditor, classes, elements, save, busy, error }) {
      const patch = values => setEditor({ ...editor, ...values })
      const fields = schemaFields[item.kind]
      const options = [...classes.values()].filter(entry => item.kind !== 'class' || entry.id !== item.id)
        .map(entry => [entry.id, entry.label])
      const datatypes = [...new Set([...datatypeNames.map(name => xsd + name),
        ...elements.filter(entry => entry.kind === 'field').flatMap(entry => schemaValues(entry, 'range'))])]
        .map(iri => [iri, iriLabel(iri)])
      const operation = { action: 'upsert', kind: item.kind, id: item.id, label: editor.label.trim() }
      if (editor.definition !== (item.definition ?? '')) operation.definition = editor.definition
      for (const [side] of fields) {
        const values = [...new Set(editor.values[side].filter(Boolean))]
        if (JSON.stringify(values) !== JSON.stringify(schemaValues(item, side))) operation[side] = values
        else if (editor.confirmed[side]) operation[`${side}_state`] = ''
      }
      const changed = operation.label !== item.label || Object.keys(operation).length > 4
      return h('form', { className: 'so-schema-editor', onSubmit: event => { event.preventDefault(); if (changed && operation.label && !busy) save(operation) } },
        h('h3', null, `编辑${schemaTypeLabel(item.kind)}`),
        error && h('p', { role: 'alert', className: 'so-error' }, error),
        h('label', null, '名称', h('input', { value: editor.label, required: true, disabled: busy, onChange: e => patch({ label: e.target.value }) })),
        h('label', null, '定义', h('textarea', { rows: 3, value: editor.definition, disabled: busy, onChange: e => patch({ definition: e.target.value }) })),
        fields.map(([side, label]) => {
          const existing = editor.values[side]
          const choices = item.kind === 'field' && side === 'range' ? datatypes : options
          const entries = new Map([...choices, ...schemaValues(item, side).filter(id => !choices.some(([key]) => key === id)).map(id => [id, iriLabel(id)])])
          const change = values => patch({ values: { ...editor.values, [side]: values }, confirmed: { ...editor.confirmed, [side]: false } })
          return h('fieldset', { key: side },
            h('legend', null, label),
            (existing.length ? existing : ['']).map((value, index) => h('div', { className: 'so-endpoint-row', key: index },
              h('select', { 'aria-label': index ? `${label} ${index + 1}` : label, value, disabled: busy,
                onChange: event => change((existing.length ? existing : ['']).map((entry, offset) => offset === index ? event.target.value : entry)) },
              h('option', { value: '' }, '请选择'),
              [...entries].map(([id, name]) => h('option', { key: id, value: id, disabled: id !== value && existing.includes(id) }, name))),
              existing.length > 1 && button('移除', () => change(existing.filter((_, offset) => offset !== index)), { disabled: busy }))),
            button(`添加${label}`, () => change([...existing, '']), { disabled: busy || !existing.length || existing.includes('') }),
            item.field_states?.[side] === 'pending' && existing.some(Boolean) &&
              h('label', { className: 'so-endpoint-confirm' }, h('input', { type: 'checkbox', disabled: busy,
                checked: !!editor.confirmed[side], onChange: event => patch({ confirmed: { ...editor.confirmed, [side]: event.target.checked } }) }),
              `确认当前${label}`))
        }),
        h('div', { className: 'so-actions' },
          h('button', { type: 'submit', className: 'so-primary', disabled: busy || !changed || !operation.label }, '保存元素修改'),
          button('取消编辑', () => setEditor(null), { disabled: busy })))
    }

    function useGraphFullscreen() {
      const workspace = useRef(null)
      const [fullscreen, setFullscreen] = useState(null)
      useEffect(() => {
        const update = () => setFullscreen(mode => {
          if (workspace.current && document.fullscreenElement === workspace.current) return 'native'
          return mode === 'native' ? null : mode
        })
        document.addEventListener('fullscreenchange', update)
        return () => document.removeEventListener('fullscreenchange', update)
      }, [])
      useEffect(() => {
        if (fullscreen !== 'viewport') return
        const escape = event => { if (event.key === 'Escape') setFullscreen(null) }
        document.addEventListener('keydown', escape)
        return () => document.removeEventListener('keydown', escape)
      }, [fullscreen])

      async function toggleFullscreen() {
        const panel = workspace.current
        if (!panel) return
        if (fullscreen === 'viewport') {
          setFullscreen(null)
          return
        }
        if (document.fullscreenElement === panel) {
          await document.exitFullscreen()
          return
        }
        if (document.fullscreenEnabled && panel.requestFullscreen) {
          try { await panel.requestFullscreen(); return }
          catch { if (workspace.current !== panel) return }
        }
        setFullscreen('viewport')
      }
      return { workspace, fullscreen, toggleFullscreen }
    }

    function OntologyGraph({ graph, session, selected, onSelect, focus, onFocus, onDepth, onOverview, inspector, locked, fullscreen, instances, centerId }) {
      const ref = useRef(null)
      const controls = useRef(null)
      const current = useRef({ selected, onSelect })
      current.current = { selected, onSelect }
      const [mode, setMode] = useState(() => graphModes.get(session) ?? 'RIGHT')
      const [refresh, setRefresh] = useState(0)
      const [status, setStatus] = useState('loading')
      const changeMode = value => { setMode(value); graphModes.set(session, value) }
      const center = focus?.center.id ?? centerId
      const layoutKey = center ? JSON.stringify([session, center]) : session
      useEffect(() => {
        let disposed = false, worker
        const svg = ref.current
        setStatus('loading')
        import(new URL(`${api}/graph.js?view=ontology`, document.baseURI).href).then(({ drawClassGraph }) => {
          if (disposed || !svg) return
          const items = [...graph.classes.values()].slice(0, 250).map(item =>
            item.id === center ? { ...item, focusCenter: true } : item)
          const nodes = new Set(items.map(item => item.id))
          const links = graph.edges.filter(edge => nodes.has(edge.from) && nodes.has(edge.to))
          const draw = (arranged, result = 'ready') => {
            if (disposed) return
            controls.current = drawClassGraph(svg, items, links, graphLayouts.get(layoutKey) ?? {},
              item => current.current.onSelect(item), layout => graphLayouts.set(layoutKey, layout), arranged)
            controls.current.select(current.current.selected, !center)
            setStatus(result)
          }
          if (mode === 'manual' || items.length === 0) { draw(null); return }
          try {
            worker = new Worker(new URL(`${api}/class-layout-worker.js`, document.baseURI))
            worker.onmessage = ({ data }) => {
              worker.terminate()
              if (data.layout) draw(data.layout)
              else draw(null, 'fallback')
            }
            worker.onerror = event => {
              event.preventDefault()
              worker.terminate()
              draw(null, 'fallback')
            }
            worker.postMessage({ nodes: items.map(({ id, shape }) => ({ id, shape })), links, direction: mode })
          } catch { draw(null, 'fallback') }
        }).catch(() => { if (!disposed) setStatus('failed') })
        return () => { disposed = true; worker?.terminate(); controls.current = null; svg?.replaceChildren() }
      }, [graph, layoutKey, mode, refresh, fullscreen])
      useEffect(() => { controls.current?.select(selected, !center) }, [selected, center])
      return h('div', { className: 'so-graph-frame' },
        h('div', { className: 'so-graph-toolbar' },
          h('div', { className: 'so-graph-legend' },
            instances === 'workflow' ? h('span', null, '流程分支') : instances ? h('span', { className: 'so-legend-fact' }, '实例关系') : h('span', null, '关系'),
            instances === 'combined' && h('span', { className: 'so-legend-type' }, '实例 → 所属类'),
            instances === 'combined' && graph.edges.some(edge => edge.kind === 'schema-relation') && h('span', { className: 'so-legend-schema' }, 'Schema 关系'),
            (!instances || graph.edges.some(edge => edge.kind === 'subclass')) && h('span', { className: 'so-legend-subclass' }, '子类 → 父类'),
            instances && graph.edges.some(edge => edge.status === 'inference') && h('span', { className: 'so-legend-inference' }, '已确认推断'),
            graph.edges.some(edge => edge.pending) && h('span', { className: 'so-legend-pending' }, '待专家确认')),
          h('div', { className: 'so-actions' },
            !instances && button('聚焦所选类', onFocus, {
              disabled: locked || !selected || selected === center || status === 'loading',
              title: selected ? undefined : '请先选择一个类',
            }),
            h('select', { 'aria-label': '布局方式', value: mode, onChange: event => changeMode(event.target.value) },
              h('option', { value: 'RIGHT' }, '横向自动'),
              h('option', { value: 'DOWN' }, '纵向自动'),
              h('option', { value: 'manual' }, '手动')),
            button('自动整理', () => { if (mode === 'manual') changeMode('RIGHT'); setRefresh(refresh + 1) },
              { disabled: !graph.classes.size || status === 'loading' }),
            button('−', () => controls.current?.zoom(1 / 1.2), { 'aria-label': '缩小图', disabled: status === 'loading' }),
            button('+', () => controls.current?.zoom(1.2), { 'aria-label': '放大图', disabled: status === 'loading' }),
            button('适应视图', () => controls.current?.fit(), { disabled: status === 'loading' }))),
        focus && h('div', { className: 'so-graph-scope' },
          h('p', { role: 'status' },
            h('strong', null, `聚焦 ${focus.center.label}`),
            h('span', { className: 'so-muted' },
              `已展开 ${number(focus.depth)} 层 · ${number(Math.min(graph.classes.size, 250))} 个类`)),
          h('div', { className: 'so-actions' },
            button('收起一层', () => onDepth(focus.depth - 1), { disabled: locked || focus.depth === 1 }),
            button('展开下一层', () => onDepth(focus.depth + 1), { disabled: locked || !focus.canExpand }),
            button('返回全图', onOverview, { disabled: locked }))),
        status === 'fallback' && h('p', { className: 'so-graph-note', role: 'status' }, '自动布局暂不可用，当前显示手动布局。'),
        h('div', { className: instances && inspector ? 'so-graph-stage so-instance-stage-expanded' : 'so-graph-stage' },
          h('svg', { ref, className: 'so-graph', 'aria-label': instances === 'workflow' ? '业务流程图' : instances ? '实例关系图' : 'Schema 关系图' }),
          (status === 'failed' || status === 'loading' || !graph.classes.size) && h('p', { className: 'so-graph-empty', role: 'status' },
            status === 'failed' ? '图形组件不可用，可切换到列表继续审阅。'
              : status === 'loading' ? '正在排布图谱…' : instances ? '当前范围没有可绘制的实例。' : '当前草稿没有可绘制的类。'),
          inspector),
        graph.classes.size > 250 && h('p', { className: 'so-muted' }, '图中显示前 250 个类。可在类页签查看其余元素。'))
    }

    function InstanceInspector({ node, run, c, select, close, filterClass, review, nodes }) {
      const isClass = node.kind === 'class'
      const anchors = new Map(run.result.anchors.map(anchor => [anchor.id, anchor]))
      const statements = node.statements ?? []
      function statementRow({ kind, label, value, status, index }) {
        const fact = run.result.facts[index]
        const sources = (fact.decision?.evidence ?? fact.evidence).map(id => anchors.get(id)).filter(Boolean)
        return h('li', { key: index },
          h('div', { className: 'so-instance-statement-title' }, h('strong', null, label),
            h('small', { className: 'so-instance-status', 'data-status': status }, factStatus[status])),
          kind === 'property' ? h('p', { className: 'so-lines' }, value.value,
            (value.language || value.datatype) && h('small', { className: 'so-muted' }, ` · ${value.language ? `@${value.language}` : iriLabel(value.datatype)}`))
            : kind === 'relation' || nodes.has(value.id) ? button(value.label, () => select(value)) : h('p', null, value.label),
          kind === 'type' && value.reference && h('small', { className: 'so-muted' }, '该类未在本批次定稿 Schema 中声明'),
          sources.length ? h('details', { className: 'so-instance-evidence' }, h('summary', null, `原文证据 · ${sources.length} 处`),
            sources.map(anchor => {
              const material = c.materials.find(item => item.id === anchor.materialId)
              return h('div', { key: anchor.id }, material ? h('a', {
                href: `${materialHref(c.id, material)}${anchor.page ? `#page=${anchor.page}` : ''}`, target: '_blank', rel: 'noreferrer',
              }, anchor.locator) : anchor.locator, anchor.quote && h('blockquote', { className: 'so-lines so-muted' }, anchor.quote))
            })) : h('p', { className: 'so-muted' }, '此条未附原文证据。'),
          fact.decision?.note && h('p', { className: 'so-lines' }, fact.decision.note),
          fact.decision?.reviewer && h('small', { className: 'so-muted' }, `确认人 · ${fact.decision.reviewer}`),
          button('审阅此条 RDF', () => review(index)))
      }
      function group(title, entries) {
        return entries.length > 0 && h('div', { className: 'so-instance-detail-group' }, h('h4', null, title), h('ul', null, entries.map(statementRow)))
      }
      return h('aside', { className: 'so-graph-inspector so-instance-inspector', 'aria-label': '实例图详情' },
        h('div', { className: 'so-inspector-nav' }, button('关闭侧栏', close)),
        h('p', { className: 'so-muted' }, isClass ? (node.reference ? '外部类 · RDF 声明' : '类 · 本批次使用的定稿 Schema') : '实例'),
        h('h3', null, node.label), h('code', { className: 'so-instance-iri' }, node.iri),
        isClass ? h('div', null, node.definition && h('p', { className: 'so-lines' }, node.definition),
          button('只看此类的实例', () => filterClass(node.iri))) : h('div', null,
          !node.types.size && h('p', { className: 'so-muted' }, '本批次未声明此实例的所属类。'),
          group('所属类', statements.filter(item => item.kind === 'type')),
          group('属性值', statements.filter(item => item.kind === 'property')),
          group('指向其他实例', statements.filter(item => item.kind === 'relation')),
          group('来自其他实例', node.incoming)))
    }

    function InstanceBatch({ run, c, schema, busy, act, session, active, fullscreen }) {
      const [view, setView] = useState('combined')
      const [selected, setSelected] = useState(null)
      const [focusPath, setFocusPath] = useState([])
      const [type, setType] = useState('')
      const [search, setSearch] = useState('')
      const [target, setTarget] = useState(null)
      const [visitedRdf, setVisitedRdf] = useState(false)
      const [projection, setProjection] = useState(null)
      const [loadError, setLoadError] = useState(false)
      const scope = useRef(null)
      const focusScope = useRef(false)
      useEffect(() => {
        let disposed = false
        import(new URL(`${api}/instance-graph.js`, document.baseURI).href).then(module => {
          if (!disposed) setProjection(module)
        }).catch(() => { if (!disposed) setLoadError(true) })
        return () => { disposed = true }
      }, [])
      const facts = run.result.facts
      // The run output and its finalized Schema are immutable. Polling should preserve the canvas position.
      const decisions = JSON.stringify(facts.map(fact => fact.decision))
      const graphSchema = useMemo(() => classGraph(schema?.elements ?? []), [schema?.id])
      const model = useMemo(() => {
        if (!projection) return null
        const elements = new Map()
        for (const item of schema?.elements ?? []) {
          if (!elements.has(item.id)) elements.set(item.id, [])
          elements.get(item.id).push(item)
        }
        return projection.instanceModel(facts, elements)
      }, [projection, run.id, schema?.id, decisions])
      const trail = useMemo(() => {
        const nodes = []
        for (const iri of focusPath) {
          const item = model?.instances.get(iri)
          if (!item || (nodes.length && !model.neighbors.get(nodes.at(-1)).has(item))) break
          nodes.push(item)
        }
        return nodes
      }, [model, focusPath])
      useEffect(() => {
        if (model && trail.length !== focusPath.length) setFocusPath(trail.map(item => item.iri))
      }, [model, trail, focusPath])
      useEffect(() => {
        if (focusScope.current) {
          scope.current?.focus({ preventScroll: true })
          focusScope.current = false
        }
      }, [focusPath])
      const center = trail.at(-1)
      const graph = useMemo(() => model && projection.projectInstances(model, graphSchema, type, search, view === 'combined', 80, center),
        [model, graphSchema, type, search, view, center])
      const node = graph?.classes.get(selected)
      function navigate(nodes) {
        focusScope.current = true
        setFocusPath(nodes.map(item => item.iri))
        setSelected(nodes.at(-1)?.id ?? null)
      }
      function select(item) {
        if (item.kind === 'class' || item === center) { setSelected(item.id); return }
        const prior = trail.indexOf(item)
        navigate(prior < 0 ? [...trail, item] : trail.slice(0, prior + 1))
      }
      function filterClass(value) {
        if (center) navigate([])
        else setSelected(null)
        setType(value)
      }
      const openView = id => { if (id === 'rdf') setVisitedRdf(true); setView(id) }
      const views = [['combined', 'Schema + 实例'], ['instances', '仅实例'], ['rdf', 'RDF 列表']]
      const filtered = Boolean(type || search.trim())
      function scopeText() {
        if (center) return `第 ${trail.length} 层 · ${graph.matching > 1
          ? `显示 ${number(graph.visible - 1)} / ${number(graph.matching - 1)} 个直接关联实例` : '无直接关联实例'}${graph.visible < graph.matching ? ' · 其余关联可在实例详情中查看' : ''}`
        if (filtered) return `显示 ${number(graph.visible)} / ${number(graph.matching)} 个匹配实例${graph.visible < graph.matching ? ' · 可按类或名称缩小范围' : ''}`
        return `显示 ${number(graph.visible)} / ${number(graph.matching)} 个顶层实例 · 本批共 ${number(model.instances.size)} 个实例`
      }
      return h('div', { className: 'so-instance-primary' },
        h('div', { className: 'so-instance-controls' },
          h('div', { className: 'so-instance-views', role: 'group', 'aria-label': '抽取结果视图' },
            views.map(([id, label]) => button(label, () => openView(id), { key: id, 'aria-pressed': id === view }))),
          view !== 'rdf' && model && !center && h('div', { className: 'so-instance-filters' },
            h('label', null, '所属类', h('select', { value: type, onChange: event => filterClass(event.target.value) },
              h('option', { value: '' }, '全部类'), [...model.classes.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh'))
                .map(item => h('option', { key: item.iri, value: item.iri }, `${item.label}${item.reference ? ' · 外部类' : ''}`)))),
            h('label', null, '查找实例', h('input', { type: 'search', placeholder: '名称或 IRI', value: search,
              onChange: event => { setSearch(event.target.value); setSelected(null) } })))),
        view !== 'rdf' && (loadError ? h('p', { role: 'alert' }, '无法加载实例图，可在 RDF 列表继续审阅。')
          : !graph ? h('p', { role: 'status' }, '正在读取实例…') : h('div', { className: 'so-instance-graph-view' },
            h('div', { className: 'so-instance-scope' },
              h('div', null, h('strong', { tabIndex: -1, ref: scope }, center ? `聚焦 ${center.label}` : '实例总览'),
                h('p', { className: 'so-muted', role: 'status' }, scopeText())),
              center && h('div', { className: 'so-actions', role: 'group', 'aria-label': '实例聚焦导航' },
                button('返回上一层', () => navigate(trail.slice(0, -1))),
                button('返回实例总览', () => navigate([])))),
            active && h(OntologyGraph, { graph, session: `${session}:instances:${run.id}`, selected: node?.id, onSelect: select,
              centerId: center?.id, instances: view, fullscreen, inspector: node && h(InstanceInspector, { node, run, c,
                nodes: graph.classes, select, close: () => setSelected(null), filterClass,
                review: index => { setTarget({ index }); openView('rdf') },
              }) }))),
        visitedRdf && h('div', { hidden: view !== 'rdf' }, h(FactReview, { run, c, busy, act, target })))
    }

    function InstanceReview({ c, batches, session, active, busy, act }) {
      const [batchId, setBatchId] = useState('')
      const { workspace, fullscreen, toggleFullscreen } = useGraphFullscreen()
      const run = batches.find(batch => batch.id === batchId) ?? batches[0]
      const schema = c.schemas.find(item => item.id === run.schemaId)
      return h('section', { ref: workspace, id: `so-instance-results-${session}`,
        className: 'so-schema-workspace so-instance-workspace', 'data-fullscreen': fullscreen ?? undefined },
        h('header', { className: 'so-schema-heading' }, h('h2', null, '抽取结果'),
          button(fullscreen ? '退出全屏' : '全屏查看实例', toggleFullscreen)),
        h('div', { className: 'so-instance-run' },
          h('label', null, '抽取批次', h('select', { value: run.id, onChange: event => setBatchId(event.target.value) },
            batches.map(batch => h('option', { key: batch.id, value: batch.id },
              `${batch.engine} · ${batch.id.slice(0, 8)} · ${number(batch.result.facts.length)} 条 RDF`)))),
          h('span', { className: 'so-muted', title: run.schemaId }, `定稿 Schema ${run.schemaId.slice(0, 8)}`)),
        h('div', { className: 'so-schema-content' },
          h(InstanceBatch, { key: run.id, run, schema, c, busy, act, session, active, fullscreen })))
    }

    const reusableKinds = { rule: 'SWRL 规则', query: 'SPARQL 查询模板', glossary: '术语表' }
    const assetExamples = { match: { facts: [], expected: [] }, nonMatch: { facts: [], expected: [] }, missing: { facts: [], expected: [] } }
    const assetStarter = { rule: { body: [], head: [] }, glossary: { terms: [{ label: '', definition: '', language: 'zh', aliases: [], schemaTerm: '' }] } }
    const exampleLabels = { match: '命中', nonMatch: '不命中', missing: '缺数据' }

    function SemanticAssetReview({ c, draft, approved, model, busy, act, report }) {
      const [version, setVersion] = useState('')
      const revisions = [...c.schemas].reverse()
      if (draft && !revisions.some(item => item.revision === draft.revision)) revisions.unshift(draft)
      const revision = revisions.some(item => item.revision === version) ? version : draft?.revision ?? approved?.revision
      const assets = (c.semanticAssets ?? []).filter(item => item.revision === revision)
      const [kind, setKind] = useState('rule')
      const [selectedId, setSelectedId] = useState('')
      const [copyOf, setCopyOf] = useState('')
      const [focus, setFocus] = useState('')
      const [gap, setGap] = useState('')
      const [title, setTitle] = useState('')
      const [definition, setDefinition] = useState('')
      const [quotation, setQuotation] = useState('')
      const [question, setQuestion] = useState('')
      const [sparql, setSparql] = useState('')
      const [params, setParams] = useState('')
      const [examples, setExamples] = useState(JSON.stringify(assetExamples, null, 2))
      const [bindings, setBindings] = useState('{}')
      const [runId, setRunId] = useState('')
      const current = assets.find(item => item.id === selectedId)
      const schema = c.schemas.find(item => item.revision === revision)
      const batches = c.runs.filter(item => schema && item.schemaId === schema.id && item.factsAccepted > 0)
      const batch = batches.find(item => item.id === runId) ?? batches.at(-1)
      const trial = current?.lastRun ?? current?.trial
      const snapshot = current?.snapshot ?? c.runs.find(run => run.id === revisions.find(item => item.revision === revision)?.runId)?.snapshot ?? c.input
      const questions = (c.questionVersions.find(item => item.id === snapshot?.question)?.text ?? '').split('\n').map(row => row.trim()).filter(Boolean)
      const currentQuery = kind === 'query' && { question: question || questions[0], sparql, params: params.split(/[\s,，]+/).filter(Boolean) }
      const requestFields = current && { id: current.id, token: current.token }

      function editAsset(item, nextKind = kind, asCopy = false) {
        setSelectedId(asCopy ? '' : item?.id ?? '')
        setCopyOf(asCopy ? item.id : '')
        setKind(item?.kind ?? nextKind)
        setTitle(item?.title ?? '')
        setDefinition(JSON.stringify(item?.content ?? assetStarter[nextKind] ?? {}, null, 2))
        setQuestion(item?.content.question ?? questions[0] ?? '')
        setSparql(item?.content.sparql ?? '')
        setParams(item?.content.params?.join(', ') ?? '')
        setQuotation('')
        setExamples(JSON.stringify(assetExamples, null, 2))
        setBindings(JSON.stringify(Object.fromEntries((item?.content.params ?? []).map(name => [name, ''])), null, 2))
        setGap(item?.gap ?? '')
      }

      async function draftAsset() {
        const item = await act('draft-semantic-asset', { kind, revision, focus })
        if (item?.id) editAsset(item)
        else if (item?.gap) setGap(item.gap)
      }

      async function saveAsset() {
        let content
        try { content = currentQuery || JSON.parse(definition || JSON.stringify(assetStarter[kind])) }
        catch { report('产物内容不是有效的 JSON。'); return }
        const saved = await act('save-semantic-asset', { ...requestFields, kind, revision, title, content, quote: quotation, copyOf })
        if (saved) editAsset(saved)
      }

      function testAsset() {
        try {
          void act('test-semantic-asset', { ...requestFields, runId: batch.id,
            ...(kind === 'rule' && !current.approvedAt ? { examples: JSON.parse(examples) }
              : kind === 'query' ? { bindings: JSON.parse(bindings) } : {}) })
        } catch { report('试跑参数不是有效的 JSON。') }
      }

      function sourceLink(source) {
        const material = c.materials.find(item => item.id === source.materialId)
        return h('li', { key: source.id }, material ? h('a', { href: `${materialHref(c.id, material)}${source.page ? `#page=${source.page}` : ''}`,
          target: '_blank', rel: 'noreferrer' }, source.locator) : source.locator, h('p', { className: 'so-lines' }, source.quote))
      }

      function inferencePremise(premise, index) {
        const run = c.runs.find(item => item.id === trial.runId)
        return h('li', { key: index }, premise.row.join(' '), (premise.evidence ?? []).map(id => {
          const anchor = run?.result?.anchors.find(item => item.id === id)
          const material = c.materials.find(item => item.id === anchor?.materialId)
          return material && h('a', { key: id, className: 'so-evidence-link', target: '_blank', rel: 'noreferrer',
            href: `${materialHref(c.id, material)}${anchor.page ? `#page=${anchor.page}` : ''}` }, anchor.locator)
        }))
      }

      const resultView = trial && (kind === 'rule' ? h('div', null,
        trial.checks && h('ul', null, Object.entries(trial.checks).map(([key, value]) => h('li', { key },
          `${exampleLabels[key]} · ${value.passed ? '通过' : '未通过'} · 预期 ${value.expected} 条，得到 ${value.actual.length} 条`))),
        h('p', null, `已审批次预演 · ${trial.inferenceCount} 条推断`),
        trial.inferences.length > 0 && h('details', null, h('summary', null, `查看 ${trial.inferences.length} 条推断及前提`),
          h('ul', null, trial.inferences.map(item => h('li', { key: item.row.join(' ') }, h('code', null, item.row.join(' ')),
            h('ul', null, item.premises.map(inferencePremise))))))) : h('div', null, h('p', null, '试跑结果'),
        h('pre', { className: 'so-asset-output' }, JSON.stringify(trial.answer ?? trial.rows, null, 2)),
        trial.truncated && h('small', { className: 'so-muted' }, '显示前 100 条结果')))

      return h('details', { className: 'so-asset-review' }, h('summary', null, '规则、查询模板与术语表'),
        h('div', { className: 'so-asset-selectors' },
          h('label', null, '本体产物关联的 Schema', h('select', { value: revision, onChange: event => { setVersion(event.target.value); editAsset(null) } },
            revisions.map(item => h('option', { key: item.revision, value: item.revision },
              item.id ? `定稿 · ${item.id.slice(0, 8)}` : '当前草稿')))),
          h('label', null, '产物类型', h('select', { value: kind, onChange: event => editAsset(null, event.target.value) },
            Object.entries(reusableKinds).map(([key, label]) => h('option', { key, value: key }, label)))),
          h('label', null, '已保存的产物', h('select', { value: current?.id ?? '', onChange: event => editAsset(assets.find(item => item.id === event.target.value)) },
            h('option', { value: '' }, '新建产物'), assets.filter(item => item.kind === kind).map(item => h('option', { key: item.id, value: item.id },
              `${item.title} · ${item.approvedAt ? '已确认' : '草稿'}`))))),
        (c.semanticAssets ?? []).some(item => item.revision !== revision && item.kind === kind) && h('label', null, '复制其他修订的产物',
          h('select', { value: copyOf, onChange: event => {
            const item = c.semanticAssets.find(item => item.id === event.target.value)
            editAsset(item, kind, Boolean(item))
          } }, h('option', { value: '' }, '选择要复用的产物'), c.semanticAssets.filter(item => item.revision !== revision && item.kind === kind)
            .map(item => h('option', { key: item.id, value: item.id }, `${item.title} · ${item.revision.slice(0, 8)}`)))),
        h('label', null, '起草范围（选填）', h('input', { value: focus, onChange: event => setFocus(event.target.value) })),
        button('用 AI 起草产物', draftAsset, { disabled: busy || !model?.ready || !snapshot }),
        gap && h('p', { className: 'so-muted' }, gap),
        h('label', null, '产物名称', h('input', { value: title, onChange: event => setTitle(event.target.value), disabled: !!current?.approvedAt })),
        kind === 'query' ? h('div', null,
          h('label', null, '关联业务问题', h('select', { value: question || questions[0] || '', onChange: event => setQuestion(event.target.value), disabled: !!current?.approvedAt },
            questions.map((item, index) => h('option', { key: index, value: item }, item)))),
          h('label', null, 'SPARQL', h('textarea', { className: 'so-turtle', rows: 6, value: sparql, onChange: event => setSparql(event.target.value), disabled: !!current?.approvedAt })),
          h('label', null, '参数名（用逗号分隔）', h('input', { value: params, onChange: event => setParams(event.target.value), disabled: !!current?.approvedAt })))
          : h('label', null, `${reusableKinds[kind]}定义 JSON`, h('textarea', { className: 'so-turtle', rows: 8,
            value: definition || JSON.stringify(assetStarter[kind], null, 2), onChange: event => setDefinition(event.target.value), disabled: !!current?.approvedAt })),
        current?.sources.length > 0 && h('details', null, h('summary', null, `原文证据 · ${current.sources.length} 处`), h('ul', null, current.sources.map(sourceLink))),
        current && kind === 'glossary' && h('dl', { className: 'so-term-preview' }, current.content.terms.map(term =>
          h('div', { key: `${term.language}:${term.label}` }, h('dt', null, term.label, h('small', { className: 'so-muted' }, ` · ${term.language}`)),
            h('dd', null, term.definition, term.aliases.length > 0 && h('p', { className: 'so-muted' }, `别名 · ${term.aliases.join('、')}`))))),
        !current?.approvedAt && h('label', null, '补充原文引文（选填）', h('textarea', { rows: 2, value: quotation, onChange: event => setQuotation(event.target.value) })),
        h('div', { className: 'so-actions' }, current?.approvedAt
          ? button('复制为新草稿', () => editAsset(current, kind, true), { disabled: busy })
          : button('保存产物草稿', saveAsset, { disabled: busy || !title.trim() })),
        current && kind !== 'glossary' && h('div', null,
          batches.length > 0 ? h('label', null, '试跑使用的已审批次', h('select', { value: batch?.id ?? '', onChange: event => setRunId(event.target.value) },
            batches.map(item => h('option', { key: item.id, value: item.id }, `${item.engine} · ${item.id.slice(0, 8)}`))))
            : h('p', { className: 'so-muted' }, '请先定稿关联的 Schema，抽取并审阅实例。'),
          kind === 'rule' && !current.approvedAt && h('label', null, '合成样例 JSON（每组填入 RDF facts，命中组填写 expected）',
            h('textarea', { className: 'so-turtle', rows: 6, value: examples, onChange: event => setExamples(event.target.value) })),
          kind === 'query' && current.content.params.length > 0 && h('label', null, '参数绑定 JSON（姓名、IRI 等按 RDF 项填写）',
            h('textarea', { className: 'so-turtle', rows: 3, value: bindings, onChange: event => setBindings(event.target.value) })),
          button(current.approvedAt ? '在已审实例中运行' : '试跑并验证', testAsset, { disabled: busy || !batch }), resultView),
        current && !current.approvedAt && button(kind === 'rule' ? '确认规则生效' : '确认产物',
          () => act('approve-semantic-asset', requestFields), { disabled: busy || !schema ||
            (kind !== 'glossary' && (!current.trial || current.trial.passed === false)) }))
    }

    function OntologyPublication({ c, schema, busy, act }) {
      const [picked, setPicked] = useState({})
      const assets = (c.semanticAssets ?? []).filter(item => item.approvedAt && item.revision === schema.revision)
      const workflows = availableFlows(c)
      const choices = [...assets.map(item => ({ id: item.id, title: item.title, label: reusableKinds[item.kind] })),
        ...workflows.map(item => ({ id: item.id, title: item.title || `流程 ${item.id.slice(0, 8)}`, label: '流程定义' }))]
      const assetIds = assets.filter(item => picked[item.id]).map(item => item.id)
      const flowIds = workflows.filter(item => picked[item.id]).map(item => item.id)
      const labels = { ttl: 'Turtle', owl: 'RDF/XML', jsonld: 'JSON-LD', skos: 'SKOS', manifest: '发布清单' }
      const formats = publication => ['ttl', 'owl', 'jsonld',
        ...(assets.some(item => item.kind === 'glossary') ? ['skos'] : []), 'manifest']
      const download = (format, publication, target = schema) => h('a', { key: format,
        href: `${api}/schema?${new URLSearchParams({ case: c.id, schema: target.id, format, ...(publication && { publication }) })}` },
        `下载 ${labels[format]}`)
      const version = schema.versionInfo ? `v${schema.versionInfo}` : schema.id.slice(0, 8)
      return h('div', { className: 'so-ontology-publication' },
        h('div', { className: 'so-actions' }, h('strong', null, `${version} · ${c.schemas.length} 个已定稿版本`),
          schema.compatibility && h('span', { className: 'so-muted' },
            schema.compatibility === 'incompatible' ? '不兼容变更' : schema.compatibility === 'initial' ? '初始版本' : '向后兼容'),
          schema.publishedAt ? formats().map(format => download(format))
            : button('发布最新版本', () => act('publish-schema', { schemaId: schema.id }), { disabled: busy })),
        choices.length > 0 && h('details', null, h('summary', null, '选择随本体发布的产物'),
          choices.map(item => h('label', { key: item.id }, h('input', { type: 'checkbox', checked: Boolean(picked[item.id]),
            onChange: event => setPicked({ ...picked, [item.id]: event.target.checked }) }), `${item.label} · ${item.title}`)),
          button('发布所选本体产物', () => act('publish-schema', { schemaId: schema.id, assetIds, flowIds }),
            { disabled: busy || !(assetIds.length + flowIds.length) })),
        c.versionHistory?.length > 0 && h('details', null, h('summary', null, '版本历史'),
          h('ul', null, c.versionHistory.slice().reverse().map(item => h('li', { key: item.id },
            h('strong', null, `v${item.versionInfo} · ${item.status === 'published' ? '已发布' : '已定稿'}`),
            h('span', { className: 'so-muted' }, ` · ${item.compatibility === 'incompatible' ? '不兼容' :
              item.compatibility === 'initial' ? '初始版本' : '向后兼容'}`),
            item.publishedAt && h('div', { className: 'so-actions' },
              ['ttl', 'owl', 'manifest'].map(format => download(format, null, { id: item.schemaId }))))))),
        schema.publications?.length > 0 && h('ul', null, schema.publications.slice().reverse().map(item => h('li', { key: item.id },
          h('strong', null, `${item.versionInfo ? `v${item.versionInfo}` : `发布版 ${item.id.slice(0, 8)}`} · ${item.assets.length + item.flows.length} 个产物`),
          h('div', { className: 'so-actions' }, formats(item).map(format => download(format, item.id)))))))
    }

    function Review({ ctx, session, code=false }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [edit, setEdit] = useState(null)
      const [editor, setEditor] = useState(null)
      const [view, setView] = useState('review')
      const [graphRoot, setGraphRoot] = useState(null)
      const [graphDetail, setGraphDetail] = useState(null)
      const [graphFocus, setGraphFocus] = useState(null)
      const [selections, setSelections] = useState(() => reviewSelections.get(session) ?? {})
      const [visited, setVisited] = useState(() => new Set())
      const [schemaSection, setSchemaSection] = useState('structure')
      const [reviewSelection, setReviewSelection] = useState(() => new Set())
      const reviewPage = useRef(null)
      const { workspace, fullscreen, toggleFullscreen } = useGraphFullscreen()
      const query = `?${new URLSearchParams({ session, review: '1' })}`
      useEffect(() => {
        if (!session) return
        const abort = new AbortController()
        const refresh = () => request(query, undefined, abort.signal).then(setData)
          .catch(problem => { if (!abort.signal.aborted) setError(problem.message) })
        void refresh()
        const interval = setInterval(refresh, 2500)
        return () => { abort.abort(); clearInterval(interval) }
      }, [session])
      const c = data?.case
      const [selectedStage, next] = useWorkflowStage(session, c)
      const stage = code&&!['schema','quality','facts'].includes(selectedStage)?(c?.schemas.length?'facts':'schema'):selectedStage
      const go = id => {
        if(code&&['setup','materials','documents','runs'].includes(id)){
          window.dispatchEvent(new CustomEvent('smart-ontology:code-step',{detail:{step:{setup:1,materials:2,documents:3,runs:4}[id]}}))
          return
        }
        chooseStage(session,id)
      }
      const prefix = `so-review-flow-${session}`
      useEffect(() => {
        setVisited(prior => prior.has(stage) ? prior : new Set([...prior, stage]))
        if (reviewPage.current) reviewPage.current.scrollTop = 0
        const destination = document.getElementById(reviewTargets.get(session) ?? '')
        if (destination) {
          reviewTargets.delete(session)
          destination.scrollIntoView({ block: 'start' })
        }
      }, [stage, c?.id, session])
      const draft = c?.schemaDraft
      const approved = c?.schemas.at(-1)
      const candidate = c?.runs.find(run => run.id === draft?.runId)
      const graph = useMemo(() => classGraph(draft?.elements ?? []), [draft?.revision])
      const neighborhood = useMemo(() => classNeighborhood(graph, graphFocus), [graph, graphFocus])
      useEffect(() => { if (graphFocus && !neighborhood) setGraphFocus(null) }, [graphFocus, neighborhood])
      const reviewPlan = c?.schemaReview ?? { summary: { auto: 0, review: 0, blocked: 0, total: 0 }, items: [] }
      const reviewItems = reviewPlan.items ?? []
      const reviewBlocked = reviewPlan.summary?.blocked ?? 0
      const reviewPending = reviewPlan.summary?.review ?? 0
      const reviewAutomatic = reviewPlan.summary?.auto ?? 0
      const selectedReviewItems = reviewItems.filter(item => reviewSelection.has(`${item.id}:${item.field}`))
      const selectedAcceptable = selectedReviewItems.filter(reviewAcceptable)
      const allAcceptable = reviewItems.filter(reviewAcceptable)
      const tabs = [['review', `待处理 · ${number(reviewItems.length)}`], ['graph', '关系图'], ...[...schemaTypes].filter(([kind]) =>
        kind !== 'constraint' || draft?.elements.some(item => item.kind === kind))]
      const activeView = tabs.some(([kind]) => kind === view) ? view : 'graph'
      const listed = draft?.elements.filter(item => item.kind === activeView) ?? []
      const root = graph.classes.get(graphRoot)
      const locked = busy || !!edit || !!editor
      const selected = activeView === 'graph'
        ? draft?.elements.find(item => schemaElementKey(item) === graphDetail) ?? root
        : listed.find(item => schemaElementKey(item) === selections[activeView]) ?? listed[0]
      const openClass = item => {
        if (locked) return
        setView('graph')
        setGraphRoot(item.id)
        setGraphDetail(null)
      }
      const clearGraphSelection = () => { setGraphRoot(null); setGraphDetail(null) }
      const showOverview = () => { setGraphFocus(null); clearGraphSelection() }
      const changeGraphDepth = depth => {
        setGraphFocus({ id: neighborhood.center.id, depth })
        if (root && (neighborhood.distance.get(root.id) ?? Infinity) > depth) openClass(neighborhood.center)
      }
      const selectInList = item => {
        if (locked) return
        if (item.reference) return openClass(item)
        const key = schemaElementKey(item)
        const next = { ...selections, [item.kind]: key }
        setView(item.kind)
        setSelections(next)
        reviewSelections.set(session, next)
      }
      const select = item => {
        if (locked) return
        if (activeView !== 'graph') return selectInList(item)
        if (item.kind === 'class') return openClass(item)
        setGraphDetail(schemaElementKey(item))
      }
      const beginEdit = item => {
        setError('')
        setEditor({ item, revision: draft.revision, label: item.label, definition: item.definition ?? '', confirmed: {},
          values: Object.fromEntries(schemaFields[item.kind].map(([side]) => [side, schemaValues(item, side)])) })
      }
      const reviewKey = item => `${item.id}:${item.field}`
      const toggleReview = item => {
        const key = reviewKey(item)
        setReviewSelection(prior => {
          const next = new Set(prior)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }
      async function acceptReview(items) {
        const operations = items.filter(reviewAcceptable).map(reviewOperation)
        if (!operations.length) return
        if (await act('adjust-schema', { revision: draft.revision, operations })) setReviewSelection(new Set())
      }
      function openReviewItem(item) {
        const element = draft?.elements.find(entry => entry.id === item.id)
        if (!element) return
        selectInList(element)
        beginEdit(element)
      }
      function selectTab(event, index) {
        const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
          Home: 0, End: tabs.length - 1 }[event.key]
        if (locked || next === undefined) return
        event.preventDefault()
        const kind = tabs[next][0]
        setView(kind)
        document.getElementById(`so-schema-tab-${session}-${kind}`)?.focus()
      }

      function discuss(item) {
        const binding = ctx.sessions.binding(session)
        if (binding) {
          ctx.conversation.input.requestDraftInitialization(binding, { whenDraftExists: 'append',
            prompt: `请审阅当前 Schema 草稿中的「${item.label}」（${item.id}），给出基于案例材料的建议。` })
        }
        ctx.layout.selectPanel(null)
      }

      async function act(action, fields = {}) {
        setBusy(true)
        setError('')
        try {
          const result = await request('', { session, action, revision: edit?.revision ?? draft?.revision ?? null, ...fields })
          if (action === 'compare') return result
          setData(await request(query))
          setEdit(null)
          return result
        } catch (problem) { setError(problem.message) }
        finally { setBusy(false) }
      }

      function importSchema(event) {
        const file = event.target.files?.[0]
        if (!file) return
        event.target.value = ''
        if (!/\.(ttl|owl)$/i.test(file.name) || file.size > 1024 * 1024) {
          setError('请选择 1 MiB 以内的 .ttl 或 .owl 文件。')
          return
        }
        file.text().then(ttl => act('edit-schema', { ttl, format: /\.owl$/i.test(file.name) ? 'xml' : 'turtle' }))
          .catch(problem => setError(problem.message))
      }

      function inspect(item) {
        return editor ? h(SchemaEditor, { item: editor.item, editor, classes: graph.classes, elements: draft.elements, busy, error,
          setEditor(value) { setEditor(value); if (!value) setError('') },
          async save(operation) {
            if (await act('adjust-schema', { revision: editor.revision, operations: [operation] })) setEditor(null)
          } })
          : h(SchemaDetails, { item, draft, candidate, c, classes: graph.classes, select, disabled: locked, discuss, beginEdit })
      }

      const reviewRow = item => {
        const acceptable = reviewAcceptable(item)
        const key = reviewKey(item)
        return h('li', { key, 'data-severity': item.severity, className: 'so-schema-review-item' },
          h('div', { className: 'so-schema-review-item-head' },
            acceptable && h('input', { type: 'checkbox', checked: reviewSelection.has(key), disabled: locked,
              'aria-label': `选择 ${item.label} ${reviewFieldLabels[item.field] ?? item.field}`,
              onChange: () => toggleReview(item) }),
            h('span', { className: 'so-schema-review-badge', 'data-severity': item.severity },
              reviewSeverityLabels[item.severity] ?? item.severity),
            h('strong', null, item.label),
            h('span', { className: 'so-muted' }, `${schemaTypeLabel(item.kind)} · ${reviewFieldLabels[item.field] ?? item.field}`)),
          h('p', null, item.reason),
          item.current?.length > 0 && h('p', { className: 'so-schema-review-values' }, h('span', null, '当前 · '),
            item.current.map(value => h('code', { key: value, title: value }, iriLabel(value)))),
          item.suggestions?.length > 0 && h('p', { className: 'so-schema-review-values' }, h('span', null, '建议 · '),
            item.suggestions.map(value => h('code', { key: value, title: value }, iriLabel(value)))),
          h('div', { className: 'so-actions' },
            acceptable && button('采用建议', () => acceptReview([item]), { disabled: locked }),
            button(item.suggestions?.length ? '查看并编辑' : '去处理', () => openReviewItem(item), { disabled: locked })))
      }

      const reviewQueue = draft && h('div', { className: 'so-schema-review-queue' },
        h('div', { className: 'so-schema-review-summary', role: 'status' },
          h('div', null, h('strong', null, number(reviewAutomatic)), h('span', null, '可自动通过')),
          h('div', { 'data-severity': 'review' }, h('strong', null, number(reviewPending)), h('span', null, '待确认')),
          h('div', { 'data-severity': 'blocked' }, h('strong', null, number(reviewBlocked)), h('span', null, '阻断'))),
        h('div', { className: 'so-schema-review-intro' },
          h('p', null, reviewItems.length
            ? '只需处理下列异常项。完整关系图、元素明细和 Turtle 编辑仍在其他视图。'
            : '结构检查未发现待处理项，可以直接定稿。'),
          h('div', { className: 'so-actions' },
            selectedAcceptable.length > 0 && button(`采用所选建议（${number(selectedAcceptable.length)}）`, () => acceptReview(selectedAcceptable),
              { className: 'so-primary', disabled: locked }),
            selectedAcceptable.length !== allAcceptable.length && allAcceptable.length > 0 &&
              button(`采用全部建议（${number(allAcceptable.length)}）`, () => acceptReview(allAcceptable), { disabled: locked }),
            reviewBlocked === 0 && button('定稿 Schema', () => act('confirm-schema'), {
              className: allAcceptable.length || selectedAcceptable.length ? undefined : 'so-primary',
              disabled: locked || approved?.revision === draft.revision,
            }))),
        reviewItems.length > 0 && h('ul', { className: 'so-schema-review-items' }, reviewItems.map(reviewRow)))

      const schemaView = draft && h('div', { className: 'so-schema-primary' },
        h('div', { role: 'tablist', 'aria-label': 'Schema 视图', className: 'so-schema-tabs' },
          tabs.map(([kind, label], index) => button(label, () => setView(kind), {
            key: kind, id: `so-schema-tab-${session}-${kind}`, role: 'tab', 'aria-selected': kind === activeView,
            'aria-controls': `so-schema-view-${session}`, tabIndex: kind === activeView ? 0 : -1,
            disabled: locked, onKeyDown: event => selectTab(event, index),
          }))),
        h('div', { role: 'tabpanel', id: `so-schema-view-${session}`, 'aria-labelledby': `so-schema-tab-${session}-${activeView}` },
          activeView === 'review'
            ? reviewQueue
            : activeView === 'graph'
            ? h('div', { className: 'so-schema-graph-view' },
              h(OntologyGraph, { graph: neighborhood?.graph ?? graph, session, selected: root?.id, onSelect: openClass,
                focus: neighborhood, onFocus: () => setGraphFocus({ id: root.id, depth: 1 }),
                onDepth: changeGraphDepth, onOverview: showOverview, locked, fullscreen,
                inspector: selected && h('aside', { className: 'so-graph-inspector', 'aria-label': '图谱审阅侧栏' },
                  h('div', { className: 'so-inspector-nav' },
                    graphDetail && button('返回所选类', () => setGraphDetail(null), { disabled: locked }),
                    button('关闭侧栏', clearGraphSelection, { disabled: locked })),
                  inspect(selected)),
              }),
              !neighborhood && graph.withoutEndpoints.length > 0 && h('div', { className: 'so-graph-unlinked' },
                h('span', { className: 'so-muted' }, `${number(graph.withoutEndpoints.length)} 条关系待补端点`),
                button('查看关系', () => selectInList(graph.withoutEndpoints[0]), { disabled: locked })))
            : h('div', { className: 'so-schema-grid' },
              h('div', { className: 'so-schema-elements', role: 'group', 'aria-label': `${schemaTypeLabel(activeView)}列表` },
                h('h3', null, `${schemaTypeLabel(activeView)} · ${number(listed.length)}`),
                listed.length ? h('ul', null, listed.map(item => h('li', { key: schemaElementKey(item) },
                  button(item.label, () => selectInList(item), { disabled: locked, 'aria-pressed': item === selected }),
                  needsTypingReview(item) && h('small', { className: 'so-schema-pending' }, '待专家确认'))))
                  : h('p', { className: 'so-muted' }, `暂无${schemaTypeLabel(activeView)}`)),
              selected && h('div', { className: 'so-element-card' }, inspect(selected)))))

      const advancedSchema = h('details', { className: 'so-schema-advanced' }, h('summary', null, '高级：导入、候选与 Turtle'),
        h('label', { className: 'so-import' }, '导入 Schema 文件 ',
          h('input', { type: 'file', accept: '.owl,.ttl', disabled: locked, onChange: importSchema })),
        c.runs.some(run => run.mode === 'ontology' && run.status === 'succeeded' && run.id !== draft?.runId) &&
          h('details', null, h('summary', null, '选择其他候选为草稿'),
            h('ul', null, c.runs.filter(run => run.mode === 'ontology' && run.status === 'succeeded' && run.id !== draft?.runId)
              .map(run => h('li', { key: run.id }, button(`${run.engine} · ${run.id.slice(0, 8)}`, () => act('use-candidate', { runId: run.id }),
                { disabled: locked }))))),
        draft && h('div', { className: 'so-schema-tools' },
          candidate?.result?.anchors && h('details', null, h('summary', null, '生成输入的原文位置'),
            h('ul', null, candidate.result.anchors.map(anchor => {
              const material = c.materials.find(item => item.id === anchor.materialId)
              return material && h('li', { key: anchor.id }, h('a', { target: '_blank', rel: 'noreferrer',
                href: `${materialHref(c.id, material)}${anchor.page ? `#page=${anchor.page}` : ''}` }, anchor.locator))
            }))),
          draft.changes?.length > 0 && h('details', null, h('summary', null, `上次修改 · ${draft.changes.length} 个元素`),
            h(SchemaGroups, { items: draft.changes, getElement: change => change.after ?? change.before,
              renderItem: change => h('li', { key: `${change.action}:${schemaElementKey(change.after ?? change.before)}` },
                h('strong', null, `${change.action} · ${change.label}`),
                h('p', { className: 'so-lines so-muted' }, [change.before, change.after].filter(Boolean)
                  .map(item => JSON.stringify(item)).join('\n→ '))) })),
          h('details', null, h('summary', null, '编辑 Turtle 草稿'),
            h('textarea', { className: 'so-turtle', rows: 12, value: edit?.text ?? draft.ttl, 'aria-label': 'Turtle 草稿',
              disabled: busy || !!editor, onChange: e => setEdit({ text: e.target.value, revision: edit?.revision ?? draft.revision }) }),
            h('div', { className: 'so-actions' }, button('保存修改', () => act('edit-schema', { ttl: edit.text }), { disabled: busy || !edit }),
              edit && button('放弃未保存的修改', () => setEdit(null)))),
          h('div', { className: 'so-actions' },
            button('撤销上次修改', () => act('undo-schema'), { disabled: locked || !draft.canUndo }))),
        code && candidate?.result && h('details', null, h('summary', null, '代码抽取待核查与冲突'),
          h('p', { className: 'so-muted' }, '自动抽取结果尚需人工语义确认。'),
          h('ul', null, [...(candidate.result.unresolved ?? []), ...(candidate.result.conflicts ?? [])]
            .map((item, index) => h('li', { key: index }, item.text)))))

      const schemaActions = draft && h('div', { className: 'so-schema-actionbar' },
        h('p', null, h('strong', null, `${number(reviewAutomatic)} 项可自动通过`),
          reviewPending > 0 && h('span', null, ` · ${number(reviewPending)} 个元素有建议待确认`),
          reviewBlocked > 0 && h('span', { className: 'so-error' }, ` · ${number(reviewBlocked)} 个元素被阻断`)),
        h('div', { className: 'so-actions' },
          allAcceptable.length > 0 && button(`采用全部建议（${number(allAcceptable.length)}）`, () => acceptReview(allAcceptable), { disabled: locked }),
          button(approved?.revision === draft.revision ? '当前草稿已定稿' : '定稿 Schema', () => act('confirm-schema'), {
            className: 'so-primary', disabled: locked || reviewBlocked > 0 || approved?.revision === draft.revision,
          })))

      const releaseReview = approved
        ? h('div', { className: 'so-schema-release' },
          h(SemanticAssetReview, { c, draft, approved, model: data.model, busy: locked, act, report: setError }),
          h(OntologyPublication, { key: approved.id, c, schema: approved, busy: locked, act }),
          approved.qualityAtApproval && h('details', null, h('summary', null, '最新版本的定稿质量记录'),
            approved.qualityAtApproval.status === 'not_run' ? h('p', { className: 'so-muted' }, '定稿时未运行本版本的质量评估。')
              : h('ul', null, approved.qualityAtApproval.gaps.map(gap => h('li', { key: gap.id }, `${gap.id} · ${gap.gap}`)),
                approved.qualityAtApproval.goal.status === 'pending' && h('li', null, `+1 · ${approved.qualityAtApproval.goal.gap}`))))
        : h('p', { className: 'so-muted' }, '定稿 Schema 后可在这里管理规则、查询模板、术语表、发布产物和版本历史。')

      const schemaReview = c && stage === 'schema' && h('section', { ref: workspace, className: 'so-schema-workspace', 'data-fullscreen': fullscreen ?? undefined },
          h('header', { className: 'so-schema-heading' }, h('h2', null, 'Schema 审阅'),
            draft && button(fullscreen ? '退出全屏' : '全屏查看 Schema', toggleFullscreen)),
          error && !editor && fullscreen && h('p', { role: 'alert', className: 'so-error' }, error),
          h('div', { className: 'so-schema-section-tabs', role: 'tablist', 'aria-label': 'Schema 审阅分区' },
            button('结构审阅', () => setSchemaSection('structure'), {
              role: 'tab', 'aria-selected': schemaSection === 'structure', disabled: locked,
            }),
            button('发布与产物', () => setSchemaSection('release'), {
              role: 'tab', 'aria-selected': schemaSection === 'release', disabled: locked || !approved,
            })),
          h('div', { className: 'so-schema-content' },
            schemaSection === 'structure' && h('div', null, schemaView, advancedSchema, schemaActions),
            schemaSection === 'release' && releaseReview,
            !fullscreen && h('div', { className: 'so-actions so-schema-next-actions' },
              draft && button('前往语义覆盖与质量', () => go('quality'), { disabled: locked }),
              approved && button('前往实例抽取', () => go('facts'), { disabled: locked }))))

      const reviewedBatches = c?.runs.filter(run => run.mode === 'facts' && run.status === 'succeeded').slice().reverse() ?? []
      const inputs = c && h('section', null, h('h2', null, '本次确认的输入'),
        c.input ? h('div', null,
          h('p', { className: 'so-lines' }, c.questionVersions.find(q => q.id === c.input.question)?.text),
          h('ul', null, c.materials.filter(material => c.input.materials.includes(material.id))
            .map(material => h('li', { key: material.id }, h('a', { href: materialHref(c.id, material), target: '_blank', rel: 'noreferrer' }, material.name)))),
          h(MaterialPreview, { key: c.input.id, c, session }))
          : h('p', { className: 'so-muted' }, '请在对话右栏确认问题与材料。'),
        h('div', { className: 'so-actions' }, button('在右栏编辑问题与材料', () => {
          openingCase = session
          ctx.layout.selectPanel(null)
        }), c.input && button('前往本体运行', () => go('runs'))))

      return h('main', { className: 'so-page so-review-page', ref: reviewPage },
        h('header', null, h('div', null, h('p', { className: 'so-muted' }, c?.title), h('h1', null, code?'代码本体审阅':'案例审阅')),
          button(code?'返回代码提取':'返回对话', () => ctx.layout.selectPanel(code?'smart-ontology.code-extraction-review':null), { disabled: !!editor || !!edit })),
        c && h(WorkflowTabs, { prefix, stage, onChange: go, disabled: locked, code }),
        c && !fullscreen && h('p', { className: 'so-review-next so-muted' },
          code && next.stage === 'diagnosis' ? '实例抽取与审阅已完成，可返回检查 Schema 或质量报告。' : next.label === '已验收' ? '已验收' : `下一步 · ${next.label}`),
        error && !editor && !fullscreen && h('p', { role: 'alert', className: 'so-error' }, error),
        c && h('div', { className: 'so-review-flow-pane', role: 'tabpanel', id: `${prefix}-view`, 'aria-labelledby': `${prefix}-${stage}` },
          stage === 'inputs' && inputs,
          stage === 'schema' && schemaReview,
          (!code && (stage === 'runs' || visited.has('runs'))) && h('div', { className: 'so-stage-pane', hidden: stage !== 'runs' },
            h(RunStage, { c, data, mode: 'ontology', session, act, busy }),
            c.schemaDraft && button('审阅候选 Schema', () => go('schema'), { disabled: busy }),
            h(CompareReview, { c, busy: locked, act, mode: 'ontology', session })),
          (stage === 'quality' || visited.has('quality')) && h('div', { className: 'so-stage-pane', hidden: stage !== 'quality' },
            draft ? h(QualityReview, { report: c.schemaQuality, c, draft, review: c.qualityReview, busy: locked,
              run: () => act('assess-schema'), act,
              selectElement(id) {
                const item = draft.elements.find(item => item.id === id)
                if (item) { selectInList(item); go('schema') }
              },
            }) : h('p', { className: 'so-muted' }, '请先生成或导入 Schema 草稿。'),
            button('返回 Schema 审阅', () => go('schema'), { disabled: locked })),
          (stage === 'facts' || visited.has('facts')) && h('div', { className: 'so-stage-pane', hidden: stage !== 'facts' },
            h(RunStage, { c, data, mode: 'facts', session, act, busy }),
            reviewedBatches.length > 0 && h(InstanceReview, { c, batches: reviewedBatches, session, active: stage === 'facts', busy, act }),
            !code && reviewedBatches.some(run => run.factsAccepted) && button('前往诊断与验收', () => go('diagnosis'), { disabled: busy }),
            h(CompareReview, { c, busy: locked, act, mode: 'facts', session })),
          (stage === 'diagnosis' || visited.has('diagnosis')) && h('div', { className: 'so-stage-pane', hidden: stage !== 'diagnosis' },
            !reviewedBatches.some(run => run.factsAccepted) && h('p', { className: 'so-muted' }, '可先填写验收草稿。运行正式诊断前需完成实例审阅并确认判据。'),
            h(DiagnosticReview, { c, busy, act, report: setError, model: data.model }))),
        !c && !error && h('p', { className: 'so-muted' }, data ? '当前对话尚未关联案例。' : '正在读取案例…'),
      )
    }

    return {
      inject: ['slots', 'layout', 'sidebarRight', 'sidebarRightTabs', 'uiSession', 'uiWorkspace', 'sessions', 'conversation'],
      apply(ctx) {
        const current = ctx.uiSession.adapter.current
        const useSession = () => useSyncExternalStore(current.subscribe, current.getSnapshot).key
        const register = (name, options, component) => ctx.effect(() => ctx.slots.inject(name,
          () => ctx.slots.register({ name, ...options }, component)))
        ctx.effect(() => {
          const link = document.createElement('link')
          link.rel = 'stylesheet'
          link.href = `${api}/style.css`
          document.head.append(link)
          return () => link.remove()
        })
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: tabId, kind, title: () => '案例', keepMounted: true }))
        register('sidebar.right.pane.tab', { key: tabId, inject: session => ({ session }) }, ({ session }) =>
          h(CaseForm, { key: session, session, ctx }))
        for (const slot of ['conversation.session.header.utilities', 'conversation.hero.options']) {
          register(slot, { id: kind, order: 20, inject: session => ({ session }) }, ({ session }) => h(CaseEntry, { ctx, session }))
        }
        register('main', { key: casePanel }, () => h(Cases, { ctx }))
        register('main', { key: reviewPanel }, () => {
          const session = useSession()
          return h(Review, { key: session, ctx, session })
        })
        ctx.effect(()=>{const open=event=>{const {session,stage}=event.detail??{};if(!session)return;chooseStage(session,['schema','quality','facts'].includes(stage)?stage:'schema');ctx.layout.closeRightbar();ctx.layout.selectPanel('smart-ontology.code-schema-review')};window.addEventListener('smart-ontology:code-review',open);return()=>window.removeEventListener('smart-ontology:code-review',open)})
        register('main',{key:'smart-ontology.code-schema-review'},()=>{const active=useSession();const [target,setTarget]=useState(null);useEffect(()=>{const abort=new AbortController();fetch(`api/smart-ontology/code-extractions?${new URLSearchParams({session:active})}`,{signal:abort.signal}).then(readJson).then(data=>setTarget(data.task?.ontology?.session)).catch(()=>{});return()=>abort.abort()},[active]);return target?h(Review,{key:target,ctx,session:target,code:true}):h('p',null,'正在读取代码本体…')})
        register('sidebar.panellist', { id: casePanel, label: () => '案例', order: 10 }, () =>
          h('span', { 'aria-hidden': true, className: 'so-sidebar-icon' }, '▤'))
      },
    }
  },
})
