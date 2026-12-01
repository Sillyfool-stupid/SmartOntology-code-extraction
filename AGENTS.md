# 项目协作与开发环境

适用于整个仓库。路径与环境信息核对于 2026-11-30；换机器或运行时升级后先验证存在性。

## 开发约定

- 扩展功能时保留已有案例流程与数据兼容性。新增业务优先使用独立插件、接口命名空间和存储。
- 开始工作先看 `git status --short`，保留已有未提交改动；不要清理、提交或覆盖无关文件。
- 每开发一个新功能默认新开分支，分支名格式为 `feat/日期-开发功能`，日期放在开头，例如 `feat/20261201-document-facts`；同一开发周期内的多个简单小功能可以共用一个分支，但每个小功能仍必须分别提交，新功能不再使用 `codex/` 前缀。
- 每完成一个功能必须自动执行一次 Git commit；提交前运行适用的测试，只提交该功能相关改动，不得混入无关未提交文件。
- 历史代码提取分支为 `codex/code-extraction-20261201`，前置分支为 `codex/code-extraction-schema-concurrency` 与 `codex/code-extraction`；处理耗时分支为 `feat/20261201-processing-time`，当前文档候选 Schema 分支为 `feat/20261201-document-candidates`。
- 用户要求“推送”时，默认推送到 `https://github.com/Sillyfool-stupid/SmartOntology-code-extraction.git`；若当前远端不是该地址，应先显式使用该仓库地址推送，避免误推到其他远端。
- 主代码仓为 `https://github.com/gawaineLee77/SmartOntology.git`，当前开发均基于该仓库；执行拉取或同步代码时，应从该主代码仓获取，推送目标仍按上一条约定执行。
- 开发说明见 `README.md`、`docs/design.md`、`docs/development-plan.md`；代码提取见 `docs/code-extraction-design.md`。
- 本文件可记录工具路径、代理地址和测试方法；不要记录 API Key、密码、认证 Cookie、DSH 启动 token 或带凭据的代理 URL。

## 项目结构与启动

- `plugins/brand/`：品牌插件。
- `plugins/workbench/`：现有案例业务、默认模型配置接入与 Python 引擎。
- `plugins/code-extraction/`：独立的代码仓材料准备、提示词与 Joern 本体抽取流程。
- `cordis.patch.yml`：插件加载入口；新增 workspace 插件还需更新 `package-lock.json`，Docker 依赖阶段需复制其 `package.json`。
- `.dsh/`：本机配置与会话；默认业务数据为 `.dsh/smart-ontology/`。`SMART_ONTOLOGY_DATA` 可覆盖业务数据目录。

Node.js 至少 24.9，本机验证版本为 24.16.0。安装与启动：

```powershell
npm ci --ignore-scripts
npm run dev
```

默认监听 `127.0.0.1:3081`，通过终端输出的带认证访问链接进入。不要把完整启动链接写入共享文档或提交到 Git。`npm run config` 可检查合成配置，但输出可能包含本机提供商和地址，分享前检查。

## Python：固定 3.12，保护现有虚拟环境

本机项目路径：`D:\repos\SmartOntology`，默认 shell 为 PowerShell。

本机可用的 Python 3.12 基础解释器：

```text
C:\Users\ywq\AppData\Roaming\uv\python\cpython-3.12.16-windows-x86_64-none\python.exe
```

项目解释器：`.venv\Scripts\python.exe`。Linux 使用 `.venv/bin/python`。Python 依赖锁定文件为 `plugins/workbench/engines/requirements.lock`。

**不要直接用系统 `python -m venv .venv` 重建已有环境。** 本机系统 `python` 指向 Anaconda Python 3.13，与现有 Python 3.12 原生扩展不兼容。先检查 `.venv/pyvenv.cfg` 和解释器版本；有效环境直接复用，不重建、不升级整套依赖。

```powershell
.venv\Scripts\python.exe --version
.venv\Scripts\python.exe -c "import pydantic_core, pypdf, rdflib; print('dependencies OK')"
```

仅在虚拟环境不存在时，使用明确的 Python 3.12 路径创建：

```powershell
& "$env:APPDATA\uv\python\cpython-3.12.16-windows-x86_64-none\python.exe" -m venv .venv
.venv\Scripts\python.exe -m pip install -r plugins/workbench/engines/requirements.lock
```

`SMART_ONTOLOGY_PYTHON` 可指定解析/本体引擎解释器。Windows 运行原案例 Python 引擎或其浏览器验收时，显式设置该变量；代码提取会优先检测项目的 `.venv/Scripts/python.exe`。

```powershell
$env:SMART_ONTOLOGY_PYTHON = (Resolve-Path '.venv\Scripts\python.exe').Path
```

额外引擎可使用 `SMART_ONTOLOGY_ONTOGPT_PYTHON`、`SMART_ONTOLOGY_SEMANTICA_PYTHON`。PDF/DOCX 共用已有解析器，扫描件与插图 OCR 使用 `SMART_ONTOLOGY_MINERU_URL` 等既有配置。Windows 的 MinerU 缓存锁使用 `msvcrt`，Linux 保持 `fcntl`。

如果出现 `pydantic_core` 的 `ArgsKwargs` 导入错误，先排查解释器是否误切到 3.13，以及 `.pyd` 文件是否为 `cp312`；不要先通过升级依赖掩盖版本错误。

## 代理与网络

本次执行环境未检测到已设置的代理环境变量。仓库 Docker 部署文档中的本机代理示例为 `http://127.0.0.1:7890`；该地址是配置示例，使用前确认本机代理进程与端口实际可用。

需要代理时，仅为当前 PowerShell 会话设置，避免修改系统或全局 npm/Git 配置：

```powershell
$env:HTTP_PROXY = 'http://127.0.0.1:7890'
$env:HTTPS_PROXY = 'http://127.0.0.1:7890'
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
Test-NetConnection 127.0.0.1 -Port 7890
```

- `NO_PROXY` 应包含本机地址，保证 DSH、临时测试模型和 OCR 本机服务直连；内网服务按实际网络加入例外。
- Docker Hub 连接超时时，同时检查 Docker Desktop 自身代理和启动构建命令的 PowerShell 代理。细节见 `deploy/docker/README.md`。
- 不假定所有工具或库自动遵循代理变量，遇到超时先确认具体客户端行为与本机端口；不要在重试中打印凭据。
- 恢复当前会话时，移除自己设置的变量，或恢复原值；不要清除用户原有代理设置。

## 测试与浏览器验收

2026-11-30 排查模型连接：容器曾出现 TLS 建连前 `ECONNRESET`，随后直连恢复；主机代理端口 7890 仅监听 loopback，不能据此配置容器代理。文档事实抽取请求已使用流式接收、默认 10 分钟单请求超时和 16384 输出上限；超时可由 `SMART_ONTOLOGY_DOCUMENT_TIMEOUT_MS` 覆盖，输出上限可由 `SMART_ONTOLOGY_DOCUMENT_MAX_TOKENS` 覆盖。只对 TLS 建连前重置重试一次，超时或已发送请求不自动重放。代码本体新任务默认每次请求上下文 131072、输入 65536、输出 16384；预算按单次请求计算，已有任务保留已保存值。不要为此修改已经可用的对话模型配置。

基础回归：

```powershell
npm test
.venv\Scripts\python.exe -m unittest discover -s tests -p 'test_*.py'
git diff --check
```

本轮已验证 46 项 Node 测试与 2 项 Python 测试。数量会随代码变更增长，以实际测试输出为准。

本机可复用浏览器资源：

```powershell
$env:SMART_ONTOLOGY_PLAYWRIGHT = 'C:\Users\ywq\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\node_modules\playwright\index.mjs'
$env:SMART_ONTOLOGY_CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

上述 Playwright 路径由 Codex 工作区运行时提供。失效时使用 `load_workspace_dependencies` 查找新运行时路径；Chrome 不存在时再检查其他 Chromium 安装，避免重复下载。

代码提取的完整浏览器验收：

```powershell
$env:SMART_ONTOLOGY_PYTHON = (Resolve-Path '.venv\Scripts\python.exe').Path
$env:SMART_ONTOLOGY_TEST_DOCUMENT_PARSER = '1'
$env:SMART_ONTOLOGY_SCREENSHOT = Join-Path $env:TEMP 'code-extraction-review.png'
node scripts/smoke-code-extraction.mjs
```

- 脚本启动隔离的 DSH、临时业务目录及本地固定模型，退出后清理；不读取生产任务，也不调用实际模型。
- 默认验证文本流程；`SMART_ONTOLOGY_TEST_DOCUMENT_PARSER=1` 额外验证真实 PDF/DOCX 解析，要求 Python 依赖可用。
- 覆盖新建、扫描、补充上传、解析、生成、编辑确认、全宽审阅、刷新恢复、空文档跳过及案例新建兼容性。
- 新启动服务时给足首次加载时间；DSH 预览说明可能显示「继续」或 `Continue`。布局切换有动画，尺寸和截图断言需等待动画稳定。
- 截图必须查看一次，检查样式确实加载；仅接口返回成功不能代表页面验收通过。
- 现有案例全链路验收为 `node scripts/smoke-workbench.mjs`，需要 OntoCast 及相应引擎环境，不能用单元测试通过代替该验证。
- 验证不应改写现有 `.dsh`、虚拟环境或全局设置。自己编写的验收脚本必须显式固定临时 `DSH_HOME` 与 `SMART_ONTOLOGY_DATA`，并在退出时释放服务与浏览器。

## 当前实现边界

代码提取支持「新建 → 材料 → 提示词/跳过 → Joern 本体运行 → Schema 审阅 → 语义覆盖与质量 → 实例抽取」。Schema 审阅/质量/实例组件复用 workbench，内部 source=code 的审阅记录不出现在案例列表。当前本体导出为一个 schema.ttl，跨代码版本增量更新未实现。普通源代码目录使用固定扫描排除规则；Git 工作区额外应用 Git 忽略规则，界面提示两者区别。未运行真实模型前，不宣称抽取语义质量已经验证。

界面固定展示上述七步。本体草稿生成前第 5–7 步禁用；生成后可直接进入。共用审阅页保留七步导航，可返回材料和本体运行；实例执行仍要求先定稿 Schema。代码流程目前止于实例抽取与审阅。

当前 Schema 输出使用英文 ID、label、definition、`sourceName` 和 `relationType`；relationType 白名单为 `has / contains / sourcedFrom / uses / relatedTo / belongsTo / references`。Python 子进程输出使用 StringDecoder，避免 UTF-8 多字节字符跨 Buffer 时出现 U+FFFD；已生成任务可用“重渲染修复文本”从 checkpoint 重建 TTL 和审阅元素，不重复调用 LLM。

本体抽取采用 staging 生产者—单消费者：最多 1–4 个证据包并发调用 LLM，结果原子写入数据目录 `staging/<checkpoint>/`，主循环按证据包顺序批量对齐、合并和提交检查点。并发不进入语义指纹；修改并发数不会使已有语义缓存失效。默认并发 2。

文档提示词采用结构化事实库：每个语义块抽取英文 `facts` JSON，程序按稳定键去重、保留 evidence、合并冲突，并渲染不超过 12000 字符的高层设计提示词。文档事实抽取默认输出 16384 tokens；所有代码抽取 LLM 请求默认关闭 DeepSeek V4 思考模式。页面轮询不传输完整事实数组，只返回计数。

文档 facts 先按 `ontologyRelevance` 和 `ontologyRole` 生成临时候选 TTL，保存在数据目录 `code-extractions/candidates/`。代码抽取提示词只使用不超过 12000 字符的高层设计描述，不发送完整 facts 或候选 TTL；代码 Schema 完成后再由程序合并文档候选，代码验证定义优先。

文档解析、提示词生成和本体运行显示实时处理耗时；完成、失败、取消和待处理状态保留 `finishedAt` 总耗时。耗时由前端基于 `startedAt/finishedAt` 每秒刷新，不增加后端轮询负载。


## Docker 本机代码仓挂载

- 当前运行服务使用 Docker Compose，不是本机 `npm run dev`。代码更新后需更新镜像并重新创建容器，单纯重启旧镜像不会加载源码修改。
- 本机 `deploy/docker/.env` 配置 `SMART_ONTOLOGY_HOST_REPOSITORIES_PATH=D:/repos`（文件已忽略）。Compose 将该目录只读挂载到 `/host/repos`，支持输入 Windows 主机路径后自动映射，也可使用路径右侧「浏览」选择目录。
- 重建容器时显式传入 `--env-file deploy/docker/.env`，保留现有数据卷。其他主机先确认目录存在并修改本机配置，不要假定所有机器都有 D 盘。


## Joern 本体运行环境

- 继续使用 `feat/20261201-document-candidates` 分支和原 Compose 服务、模型配置、数据卷。
- 用户提供的 Joern 4.0.695 Linux x86_64 包解压于 `D:/tools/joern-linux/joern-cli`；Microsoft OpenJDK 21 Linux x64 位于同级 `jdk`，不修改项目虚拟环境。通过独立 `compose.joern.yaml` 将工具目录只读映射到 `/opt/code-engines`。
- `deploy/docker/.env` 还需 `SMART_ONTOLOGY_CODE_ENGINES_PATH=D:/tools/joern-linux`。重建命令必须包含 Joern overlay：

```powershell
docker compose --env-file deploy/docker/.env -f deploy/docker/compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.joern.yaml up -d --no-build smart-ontology
```

- 提示词分为 `prompts/schema.txt`、`align.txt`、`facts.txt`，内容变化会影响下次运行指纹。本轮预算通过 UTF-8 字节保守估计，不根据模型名字猜窗口。
- 界面工具名称使用 `joern-ast`、`joern-cfg`、`joern-cpg`，内部保留 ast/cfg/cpg 配置值；共用 Joern 前端解析并按所选图边组织上下文。
- 真实 Joern + 模拟模型 + 共用审阅页面验收：配置 Playwright/Chrome 路径后运行 `node scripts/smoke-code-ontology.mjs`，需要已更新本地镜像和工具目录；测试使用临时容器和 3093 端口，不挂载生产数据卷，不调用真实模型。
- Docker 浏览器测试的 public URL 必须与映射后的访问端口一致，否则首次说明弹窗和 WebSocket 操作可能失败。
