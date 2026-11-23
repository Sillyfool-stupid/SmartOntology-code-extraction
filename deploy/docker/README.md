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
