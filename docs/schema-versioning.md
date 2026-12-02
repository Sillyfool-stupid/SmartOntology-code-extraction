# Schema 版本管理与输出

2026-12-02 首版实现。

## 标识规则

- 每个案例使用稳定系列 IRI：`SMART_ONTOLOGY_BASE_IRI/schema-series/<caseId>`。
- 每次定稿生成独立版本 IRI：`<seriesIri>/<major>.<minor>.<patch>`。
- `SMART_ONTOLOGY_BASE_IRI` 默认 `https://smart-ontology.invalid`，部署时应改为组织可解析的 HTTPS 基址。
- 类、属性和关系 IRI 不包含发布版本号。

## 版本规则

- 首次定稿为 `1.0.0`，兼容性标记为 `initial`。
- 只修改标签、定义、证据或其他非结构元数据，升级 patch。
- 新增类、属性或关系定义，升级 minor。
- 删除元素，或修改 kind、domain、range、父类、约束和结构字段，升级 major。
- 定稿接口可传入显式 `version`，但必须大于上一版本。
- 发布版不可修改。回滚通过渠道指针选择旧发布，不覆盖历史版本。

## 发布元数据

OWL 导出包含：

- `owl:versionIRI`
- `owl:versionInfo`
- `owl:priorVersion`
- `owl:backwardCompatibleWith` 或 `owl:incompatibleWith`
- 版本节点的 `dcterms:isVersionOf`
- `dcterms:created` 和 `dcterms:modified`

SQLite 新增 `schema_releases`、`schema_release_edges`、`schema_artifacts` 和 `schema_channels`。不可变产物按 SHA-256 保存在数据目录 `artifacts/`。

## 导出合同

| 格式 | 内容 |
| --- | --- |
| `ttl` | Turtle 本体 |
| `owl` | RDF/XML 本体 |
| `jsonld` | JSON-LD 本体 |
| `skos` | 独立 SKOS ConceptScheme，仅在有已发布术语表时提供 |
| `manifest` | JSON-LD 发布清单，记录版本、来源和已登记产物哈希 |

代码提取任务会把仓库路径、Git 分支、提交、dirty 标记、代码视图、语言、输入提示词和执行指纹写入定稿版本的来源快照。

## 当前边界

- 版本差异使用当前 Schema 元素结构判断，不执行完整 OWL 公理级兼容性推理。
- 文件哈希使用 UTF-8 序列化字节的 SHA-256。RDFC-1.0 语义规范化哈希尚未接入。
- 现有历史案例没有版本记录时保持只读兼容；新定稿和发布进入版本注册表。
- 多分支、合并和灰度渠道表已预留，当前界面只维护 `main` 发布渠道。
