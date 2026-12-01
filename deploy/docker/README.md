# Linux amd64 Docker 部署

完整离线交付使用 `smart-ontology-0.1.0-linux-amd64-offline-r3.tar.gz`。归档包含应用、MinerU CPU 镜像、OCR 模型权重和部署脚本。收到该归档后，按 [r3 离线部署说明](offline/README.md) 启动或升级。

## 旧版 r2 镜像

服务器安装 Docker Engine 和 Docker Compose。使用旧版 r2 镜像时，把镜像归档与 `compose.yaml` 上传到同一个目录，再执行以下命令。

```sh
docker load -i smart-ontology-0.1.0-linux-amd64-docker-20261120-r2.tar.gz
docker compose up -d --wait
docker compose ps
docker compose logs --tail=30 smart-ontology
```

已有部署可在原 Compose 目录执行上面的 `docker load` 和 `docker compose up`。新版镜像沿用原镜像标签和 `smart-ontology_data` 卷，Compose 会重建容器并挂载原卷。

服务默认发布到服务器的 `127.0.0.1:3081`。从自己的电脑连接 SSH 隧道，把服务日志中启动链接的端口改为 `13081`，保留启动令牌，再在浏览器打开。

```sh
ssh -N -L 13081:127.0.0.1:3081 user@server
```

首次访问时可能出现 DSH 预览公告。镜像启用了关闭 DeepSeek 账号登录和首次 API Key 引导的部署配置。在「设置 → 模型 → 添加模型提供商 → 自定义模型 API」保存服务器可访问的基础 URL、模型 ID 和 API Key。协议选择 **OpenAI Chat Completions**。回到对话后选中该模型作为默认，对话、三个本体引擎和 AI 诊断会使用这套配置。

网页模型配置、API Key、DSH 对话、案例与材料都保存在命名卷 `smart-ontology_data`。重启、重建或更新容器时继续使用同一个卷。`docker compose down` 保留数据卷，`docker compose down -v` 会删除它。镜像归档用于分发程序，用户数据通过数据卷保管。

如果服务器已经占用 3081，可在 Compose 文件旁的 `.env` 中设置 `SMART_ONTOLOGY_PORT=3082`，并把 SSH 转发目标改成 `127.0.0.1:3082`。需要通过同机 HTTPS 反向代理访问时，可在 `.env` 设置 `SMART_ONTOLOGY_PUBLIC_URL=https://ontology.example/`，并转发 HTTP 和 WebSocket 至服务器的 `127.0.0.1:3081`。 [DSH 反向代理说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/public-deployments.zh.md)

## 从源码构建

也可以直接使用 Compose 构建并启动。以下命令在项目根目录执行，适用于 Linux Docker Engine，或 Windows 上使用 Linux 容器的 Docker Desktop；宿主机无需安装项目的 Node.js 或 Python 依赖。

```sh
docker compose -f deploy/docker/compose.yaml -f deploy/docker/compose.build.yaml up -d --build --wait
docker compose -f deploy/docker/compose.yaml ps
docker compose -f deploy/docker/compose.yaml logs --tail=30 smart-ontology
```

Windows PowerShell 可直接执行上述单行命令。从日志中打开带启动令牌的访问链接。若部署到远程 Linux 服务器，使用上文介绍的 SSH 隧道访问。三个本体引擎随应用镜像安装，MinerU OCR 按下节另行启用。

## Linux 内网部署（已有 Joern）

适用于 Linux x86_64 服务器已安装 Docker，宿主机已有 Joern 和 JDK 21，并需要运行代码提取流程。仓库、Joern 和 JDK 都以只读方式挂载到容器，模型通过部署后的设置页配置。

复制环境文件并填写本机路径：

```sh
cp deploy/docker/.env.example deploy/docker/.env
```

至少确认以下三个路径：

```dotenv
# 代码仓父目录，不是单个仓库目录
SMART_ONTOLOGY_HOST_REPOSITORIES_PATH=/srv/repos

# 包含 joern 可执行文件和 lib 目录的 Joern 主目录
SMART_ONTOLOGY_JOERN_HOME_PATH=/opt/joern/joern-cli

# 包含 bin/java 的 JDK 主目录
SMART_ONTOLOGY_JAVA_HOME_PATH=/usr/lib/jvm/java-21-openjdk-amd64
```

挂载前检查路径：

```sh
test -x /opt/joern/joern-cli/joern
test -x /usr/lib/jvm/java-21-openjdk-amd64/bin/java
test -d /srv/repos
```

从源码构建并启动：

```sh
docker compose --env-file deploy/docker/.env \
  -f deploy/docker/compose.yaml \
  -f deploy/docker/compose.build.yaml \
  -f deploy/docker/compose.joern-host.yaml \
  up -d --build --wait smart-ontology
```

如果镜像已经加载到服务器，只重建容器：

```sh
docker compose --env-file deploy/docker/.env \
  -f deploy/docker/compose.yaml \
  -f deploy/docker/compose.build.yaml \
  -f deploy/docker/compose.joern-host.yaml \
  up -d --no-build --wait smart-ontology
```

查看启动链接和 Joern 检测结果：

```sh
docker compose --env-file deploy/docker/.env \
  -f deploy/docker/compose.yaml \
  -f deploy/docker/compose.build.yaml \
  -f deploy/docker/compose.joern-host.yaml \
  logs --tail=40 smart-ontology
```

服务默认只发布到服务器的 `127.0.0.1:3081`。需要从本机访问时使用 SSH 隧道，把日志中的端口改为 `13081`：

```sh
ssh -N -L 13081:127.0.0.1:3081 user@server
```

进入页面后，在「设置 → 模型 → 添加模型提供商 → 自定义模型 API」填写容器可访问的内网 OpenAI Chat Completions 地址、模型 ID 和凭据，并选为默认模型。代码仓界面选择 `/host/repos/<项目名>`。已有部署使用 `docker compose down` 停止，保留 `smart-ontology_data` 数据卷；不要使用 `down -v`。

如果构建时 Docker Hub 认证连接超时，除在 Docker Desktop 配置代理外，也需要让当前 PowerShell 的构建客户端使用代理。例如代理在本机 7890 端口时，先执行，再运行构建命令：

```powershell
$env:HTTP_PROXY = 'http://127.0.0.1:7890'
$env:HTTPS_PROXY = 'http://127.0.0.1:7890'
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
```

停止服务并保留数据：

```sh
docker compose -f deploy/docker/compose.yaml down
```

也可按原有方式分别构建和启动：

在 Smart-Ontology 根目录执行。

```sh
docker buildx build --platform linux/amd64 --load \
  -f deploy/docker/Dockerfile -t smart-ontology:0.1.0-linux-amd64 .
docker compose -f deploy/docker/compose.yaml up -d
```

## 启用 MinerU OCR

在 Smart-Ontology 源码目录执行。先构建包含材料解析入口的应用镜像，再构建独立的 MinerU 4.2.3 CPU 镜像。已有案例、对话和模型配置继续使用 `smart-ontology_data`。MinerU 模型保存在单独的 `smart-ontology_mineru-models` 卷。MinerU 只在 Compose 网络内提供服务。

```sh
docker buildx build --platform linux/amd64 --load \
  -f deploy/docker/Dockerfile -t smart-ontology:0.1.0-linux-amd64 .
docker compose -f deploy/docker/compose.yaml -f deploy/docker/compose.mineru.yaml build mineru
docker compose -f deploy/docker/compose.yaml -f deploy/docker/compose.mineru.yaml \
  run --rm --no-deps --entrypoint mineru-kit mineru models download --tier basic --small-backend onnx --source huggingface
docker compose -f deploy/docker/compose.yaml -f deploy/docker/compose.mineru.yaml up -d --wait
```

首次下载模型需要访问模型源。加载完成后，扫描件和插图在该 MinerU 服务内识别。PDF 使用 `basic` 解析页面，插图直接使用 MinerU 的文字检测与识别模型，让流程图中的标签也能进入材料预览。已有私有 MinerU 服务时，可直接在原 Compose 的 `.env` 设置 `SMART_ONTOLOGY_MINERU_URL` 指向容器可访问的 File Parse 包装服务。标准 File Parse 包装服务会通过 `flash` 识别插图。 [MinerU 模型层级](https://opendatalab.github.io/MinerU/usage/tiers/) · [File Parse 接口](https://opendatalab.github.io/MinerU/usage/file_parse/)


### 代码仓路径与目录浏览

服务将主机代码仓目录只读挂载到 `/host/repos`。默认挂载仓库的父目录，可在 `deploy/docker/.env` 配置绝对主机目录：

```dotenv
SMART_ONTOLOGY_HOST_REPOSITORIES_PATH=D:/repos
```

修改挂载配置后重新创建容器：

```powershell
docker compose --env-file deploy/docker/.env -f deploy/docker/compose.yaml -f deploy/docker/compose.build.yaml up -d --no-build smart-ontology
```

配置后支持直接输入 `D:\repos\项目名`，服务会映射成 `/host/repos/项目名`；也可点击路径右侧「浏览」弹窗选择。其他盘符或目录需要调整挂载配置，浏览器无法直接向容器传递任意本机文件路径。未配置主机前缀时使用 `/host/repos/项目名`。此配置文件不提交到 Git。


### Joern 代码本体引擎

将 Linux x86_64 的 Joern 解压到工具目录，并准备该版本支持的 Linux Java 运行时。本机布局：

```text
D:/tools/joern-linux/joern-cli/joern
D:/tools/joern-linux/jdk/bin/java
```

`deploy/docker/.env` 配置 `SMART_ONTOLOGY_CODE_ENGINES_PATH=D:/tools/joern-linux`。使用下列命令保留原服务/数据卷并添加只读工具挂载：

```powershell
docker compose --env-file deploy/docker/.env -f deploy/docker/compose.yaml -f deploy/docker/compose.build.yaml -f deploy/docker/compose.joern.yaml up -d --no-build smart-ontology
```

容器内 `JOERN_HOME=/opt/code-engines/joern-cli`、`JAVA_HOME=/opt/code-engines/jdk`。引擎工作目录和本体结果写入现有数据卷，输入代码仓和工具目录保持只读。跨系统解压后检查启动脚本可执行权限。新机器需按实际工具位置设置本机环境文件，不提交大型工具包。

当前界面支持 C/C++、Java、JavaScript/TypeScript、Python 前端与 AST/CFG/CPG 视图；本轮真实 Joern 验收以 C 为基线，其他语言仍需用实际项目验证前端兼容性。没有图邻接的源码片段仍会纳入证据包，结构解析完整性和业务语义质量需分别核对。
