# Smart-Ontology

Smart-Ontology 是以 DeepSeek Harness 对话为入口的本体工作台。项目通过 Cordis overlay 加载品牌插件和案例业务插件，沿用 DSH 的会话、认证、右侧栏和全宽面板。

## 本地启动

需要 Node.js 24.9 或更高版本。运行本体流程需要 Python 3.12。

```bash
npm ci --ignore-scripts
python3.12 -m venv .venv
.venv/bin/pip install -r plugins/workbench/engines/requirements.lock
npm run dev
```

Linux 本机开发可以统一使用本地配置和启动脚本：

```bash
cp deploy/local/dev.env.example deploy/local/dev.env
# 修改 deploy/local/dev.env 中的 JOERN_HOME、JAVA_HOME 和端口
npm run dev:local
```

`deploy/local/dev.env` 已被 Git 忽略。`scripts/start-dev.sh` 会加载该文件，校验 Joern 与 Java 路径，自动把 Java 加入 `PATH`，优先使用项目 `.venv/bin/python`，然后以配置中的端口启动开发服务。需要临时使用其他配置文件时可设置 `SMART_ONTOLOGY_DEV_CONFIG`。

打开终端输出的本机访问链接。首次使用时，在 DSH 设置页配置对话模型。在左栏「案例」页顶端点击「新建案例」，会打开一条独立的 DSH 对话和右侧表单。填写名称后点击「建立案例」，业务问题可以稍后补齐。也可以先在一条未关联案例的对话中请 AI 起草，再从对话的「案例」按钮打开表单。已有案例可从左栏继续，也可用「在此案例新建对话」为该案例增加一条对话。对话与模型设置保存在 `.dsh/`，案例与材料默认保存在 `.dsh/smart-ontology/`。

## 代码提取

左侧「代码提取」与案例独立。点击「新建代码提取」，填写名称与说明，再选择代码来源：输入服务所在机器可访问的代码仓绝对路径，或直接上传 UTF-8 源码文件/整个源码目录。上传模式支持 C/C++、Java、JavaScript/TypeScript 和 Python，单文件不超过 4 MiB，每批最多 500 个文件、合计 64 MiB。Docker 或远程部署使用已挂载的服务端路径。

可以单独上传 Markdown、TXT、PDF、DOCX，也可开启「扫描目录中的文档」并扫描仓库。核对勾选清单后，点击「确认材料并继续」：有文档时保存内容快照、解析并生成描述仓库功能结构的参考提示词；没有文档时可直接跳过。提示词支持编辑、保存、确认和历史版本查看，解析文本可查看出处。文档中的功能描述需在后续代码分析中验证。

扫描排除依赖、构建产物和符号链接，Git 仓库应用 Git 忽略规则；普通目录使用固定排除规则并提示未应用 `.gitignore`。每轮最多 100 份文档、合计 128 MiB，扫描到达上限会提示结果不完整。PDF 与 DOCX 复用现有 Python 解析环境和 OCR 配置。Windows 优先使用 `.venv/Scripts/python.exe`，也可设置 `SMART_ONTOLOGY_PYTHON`。

确认文档提示词（或跳过文档）后进入第四步「本体运行」。文档先抽取英文结构化事实，程序将其整理为高层设计提示词和临时候选 TTL；代码抽取请求只携带高层描述，不发送完整 facts。代码 Schema 生成后再与文档候选 TTL 合并。使用 Joern 解析只读源码快照，可选 AST / CFG / CPG；每批仅发送有限源码、高层背景和相关概念给现有配置的 LLM，抽取、对齐并汇成一个 `schema.ttl`。Schema 使用英文标识、定义、`sourceName` 和受控关系类型。默认 2 路并发抽取，结果先原子写入 staging JSON，再由单一合并器按顺序提交，支持本轮失败续跑和截断拆分。跨代码版本增量更新暂未接入。

文档与提示词生成、本体运行会显示实时处理耗时；完成后保留总耗时。失败、取消和待处理状态同样记录结束时间。

完成后进入与案例共用的「Schema 审阅」「语义覆盖与质量」「实例抽取」。代码任务的内部审阅状态不显示在案例列表。源码证据按文件和行号回查，实例仅使用定稿 Schema。

Joern / Java 的 Docker 挂载见 `deploy/docker/compose.joern.yaml` 与部署文档。分阶段提示词集中在 `plugins/code-extraction/prompts/`。运行数据与单个 TTL 保存在数据目录的 `code-extractions/ontology/`，接口下载的是当前草稿。流程见[代码提取设计](docs/code-extraction-design.md)与[本体运行方案](docs/code-extraction-ontology-plan.md)。

浏览器验收运行 `node scripts/smoke-code-extraction.mjs`，需要 Playwright 和 Chromium，可用 `SMART_ONTOLOGY_PLAYWRIGHT`、`SMART_ONTOLOGY_CHROME` 指定现有安装；使用临时数据和本地固定模型响应，不调用实际模型。设置 `SMART_ONTOLOGY_SCREENSHOT` 可保存验收截图。

设置 `SMART_ONTOLOGY_TEST_DOCUMENT_PARSER=1` 可在浏览器验收中额外上传合成 PDF、DOCX，验证真实 Python 解析。未设置时只验证文本材料流程。

## 配置共用模型

在 DSH「设置 → 模型 → 添加模型提供商 → 自定义模型 API」选择 **OpenAI Chat Completions**，填入基础 URL、模型 ID 和 API Key。基础 URL 以服务商要求的前缀为准，例如 `https://gateway.example/v1`。保存后在对话输入框的模型选择器中选中该模型，DSH 会把它设为默认。OntoCast、Semantica、OntoGPT、AI 诊断、Schema 融合和质量修订共用这个默认模型和凭据。新运行会记录提供商和模型 ID。若要让此前已指定模型的 DSH 对话也切换，请在该对话中选择一次新模型。

API Key 由 DSH 凭据服务保存。Smart-Ontology 在服务端读取凭据，运行记录只保留模型标识。标准 DeepSeek API Key 也可通过内置 DeepSeek 模型使用。已有使用启动变量的环境，在 DSH 默认模型尚未配置时可继续使用 `SMART_ONTOLOGY_MODEL_URL`、`SMART_ONTOLOGY_MODEL_NAME` 和 `SMART_ONTOLOGY_MODEL_KEY`。

Linux amd64 支持 [Docker Compose 部署](deploy/docker/README.md) 和 [systemd 部署](deploy/linux-amd64/README.md)。

## 纳入一批案例材料

在「案例材料」点击「批量上传本地文档」，多选 PDF、DOCX、TXT、Markdown、CSV、JSON 或 PNG、JPEG、WebP 图片，核对清单后点击「确认批量纳入」。文本文件使用 UTF-8 编码。每批最多 20 份，单份最多 20 MiB，合计最多 64 MiB。纳入后勾选本轮所需的材料，再点击「确认本次输入」。

在 DSH 对话中发送附件后，可以在「当前对话附件」中批量纳入，也可以直接对 DSH 说「把刚才发的两份附件纳入当前案例」。会话工具按指明的范围操作，返回每份附件的结果。

已登录的客户端可向 `POST /api/smart-ontology/materials?session=<DSH 会话 ID>` 提交 `multipart/form-data`，每份文件使用一个 `files` 字段。响应包含 `caseId`，以及每份文件的 `name`、`materialId` 和 `status`。状态 `added` 表示新增，`already_included` 表示内容已在案例中。纳入成功后，可用现有 `confirm-input` 操作保存本轮需要的材料 ID。

### 识别扫描件与插图

配置 MinerU 后，PDF 的文字和扫描页按页解析，插图中的文字单独记录。DOCX 保留正文和表格单元格的位置，并识别插图。Markdown 中的相对图片引用按文件名匹配本轮材料。例如 `images/flow.png` 对应本轮选中的 `flow.png`。文件名须唯一，远程 URL 不会被自动读取。

确认本次输入后点击「查看材料解析」。可以看到识别文字、页码、图像区块、DOCX 正文或表格位置，并打开原件。遗漏或无法识别的图片会列为待核对。OntoCast、Semantica、OntoGPT、质量评估和 AI 流程起草均读取同一套按内容和解析配置缓存的结果。OCR 提供图中文字。分支、箭头方向和连接关系需要对照原图确认。

Docker 可使用 [Linux amd64 的 MinerU CPU 服务](deploy/docker/README.md#启用-mineru-ocr)。本机也可以在独立 Python 3.12 环境安装 `mineru==4.2.3`，以 CPU 下载并运行模型。先在 MinerU 终端设置下列环境变量并下载模型。

```sh
export MINERU_MODEL_SMALL_BACKEND=onnx MINERU_MODEL_ONNX_DEVICE=cpu MINERU_TELEMETRY_DISABLED=1
mineru-kit models download --tier basic --small-backend onnx --source huggingface
mineru-kit api-server --host 127.0.0.1 --port 8000 --tier basic
```

在另一个终端使用同一 MinerU Python 环境和上述环境变量，从项目根目录运行 `python deploy/docker/mineru-wrapper.py`。然后以 `SMART_ONTOLOGY_MINERU_URL=http://127.0.0.1:8003 npm run dev` 启动 Smart-Ontology。已有独立 File Parse 服务时，可选设 `SMART_ONTOLOGY_MINERU_TOKEN` 传递 Bearer 凭据。更换外部解析器或模型配置后，更新 `SMART_ONTOLOGY_MINERU_REVISION` 会生成新的解析缓存。未配置 MinerU 时，仍可处理有文字层的 PDF、DOCX 正文与表格以及 UTF-8 文本。 [MinerU File Parse 说明](https://opendatalab.github.io/MinerU/usage/file_parse/)

## 从案例材料构建本体

先完成「配置共用模型」。OntoCast、RDF 和文档处理代码随业务插件发布。`npm run dev` 默认使用项目根目录 `.venv` 中的 Python，也可用 `SMART_ONTOLOGY_PYTHON` 指定已安装依赖的解释器。 [Python 依赖锁定清单](plugins/workbench/engines/requirements.lock)

右栏按构建流程展开「问题与材料」「本体运行」「Schema 审阅」「语义覆盖与质量」「实例抽取」「诊断与验收」。顶部显示当前案例的下一步。Schema 比较和融合位于「本体运行」，实例比较位于「实例抽取」。

1. 在「问题与材料」上传文档或纳入对话附件，确认业务问题和本次使用的材料，再到「本体运行」生成候选 Schema。
2. 在「Schema 审阅」打开全宽视图，对照材料检查草稿，可切到「语义覆盖与质量」查看报告。「全屏查看 Schema」可放大画布和聚焦类，按 Esc 或点击「退出全屏」返回。定稿后，在「实例抽取」启动抽取，再审阅实例和证据。
3. 在「诊断与验收 → 流程与对照规则」点击「从已确认材料起草流程」，核对节点、分支和原文出处，再确认对照规则及验收判据。填写本次诊断输入后可运行 AI 与规则对照，记录专家结论。
4. 可在 schema 审阅区发布并下载 `.ttl`、`.owl`、JSON-LD、SKOS 和发布清单，或把发布文件导入另一个案例。每次定稿生成独立版本 IRI 和 SemVer；发布版不可修改。注册两个支持同阶段的引擎后，可以对照相同输入的结果。只有候选 schema 提供融合入口。

在「实例抽取」打开「抽取结果」，可按批次查看组合图、仅实例图或 RDF 列表。组合图用圆形表示该批次的 Schema 类，用矩形表示实例。实例指向类的虚线箭头来自 `rdf:type`。点击实例可查看属性值、关系、审阅状态和原文位置，也可跳到相应的 RDF 条目审阅。图可按所属类和名称筛选，也可全屏查看。

Schema 默认使用 OntoCast，也可选择 Semantica。实例抽取默认使用已启用的 OntoGPT，也可选择 OntoCast。`npm run dev` 优先使用 `SMART_ONTOLOGY_ONTOGPT_PYTHON` 和 `SMART_ONTOLOGY_SEMANTICA_PYTHON` 指定的解释器，否则在存在时使用 `.dsh/smart-ontology/engine-venv/bin/python`。该 Python 3.12 环境需要安装 `pypdf`、`rdflib` 和对应的引擎。本机集成选择 `ontogpt==1.2.0` 和 `semantica==0.7.0`。OntoGPT 把定稿中的命名类和可映射的命名属性转为 LinkML 模板，用于实例抽取。Semantica 从材料和问题得到的语义网络生成候选 schema。[OntoGPT 自定义模板](https://monarch-initiative.github.io/ontogpt/custom/) · [Semantica 本体接口](https://github.com/semantica-agi/semantica/blob/main/docs/reference/ontology.md)

### 审阅与发布可复用的本体产物

- 流程起草使用已确认材料的文字和 OCR 结果。可按业务范围多次起草，查看流程图、分支条件和原文出处，也可人工录入或修订。正式诊断时选择具体流程版本。数值比较和等值条件可直接重放。复杂条件保留为待补充的说明，缺值或多个分支同时命中时会停在当前节点。
- 在「Schema 审阅 → 规则、查询模板与术语表」选择关联的 Schema 版本并新建或请 AI 起草。SWRL 支持命名类、属性、绑定变量及前提中的比较。定稿并审阅至少一条实例后，用 `match`、`nonMatch`、`missing` 三组 RDF 样例验证。每组填写 `facts`，即按 RDF 项写出的三元组数组，命中组还要填写 `expected`。验证通过且原文出处明确时可确认生效。运行结果显示推断及其前提，测试样例和本次推断保留在案例内。 [SWRL 规则语义](https://www.w3.org/submissions/SWRL/)
- SPARQL 模板绑定已确认的业务问题，在定稿 Schema 和已审实例上试跑。可保存本地 `SELECT` 和 `ASK`，参数填写变量名，并以 RDF 项绑定，例如 `{"target":"<urn:example:item>"}`。术语表支持首选词、语种、别名、定义及关联的 Schema IRI，发布时写入 SKOS。 [SPARQL 查询](https://www.w3.org/TR/sparql11-query/) · [SKOS 参考](https://www.w3.org/TR/skos-reference/)
- 在「选择随本体发布的产物」勾选经确认的定义，发布版包含稳定系列 IRI、独立版本 IRI、前序版本、兼容性、时间和选中的产物。SKOS 词表使用独立 `ConceptScheme`，概念 IRI 不随术语排序变化。案例证据、测试数据和诊断记录留在案例中。版本规则和导出合同见[Schema 版本管理](docs/schema-versioning.md)。

用 `npm test` 运行存储、适配器、对照规则和验收决定的回归。`node scripts/smoke-workbench.mjs` 需要 Playwright、Chromium 和 OntoCast 环境。它使用临时数据目录、固定模型响应和上传的合成文档，验证 DSH、真实 OntoCast、流程起草、诊断和发布。若使用已有 Playwright 模块和 Chrome，可分别设置 `SMART_ONTOLOGY_PLAYWRIGHT` 和 `SMART_ONTOLOGY_CHROME` 指向它们。

## 设计与开发计划

当前为本机开发版，以默认 DSH 所有者身份操作。企业环境的独立用户身份、角色隔离、企业原件和 63 题验收需要在企业环境中完成。

- [产品与技术设计](docs/design.md)记录产品行为与 30 轮问答的最终决定。
- [首版开发计划](docs/development-plan.md)列出实施顺序、本机用例和企业正式验证方式。

## 上游

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [OntoCast](https://growgraph.github.io/ontocast/concepts/)
- [OntoGPT](https://github.com/monarch-initiative/ontogpt)
- [Semantica](https://github.com/semantica-agi/semantica)
