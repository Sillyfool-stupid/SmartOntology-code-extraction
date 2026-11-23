# Smart-Ontology Linux amd64 离线部署

本包包含 Smart-Ontology r3、MinerU 4.2.3 CPU 服务、Basic ONNX 模型和 Compose 配置。目标服务器需要 Linux x86_64、Docker Engine 与支持 `up --wait` 的 Docker Compose。导入镜像、启动服务和执行 OCR 均可在内网完成。默认使用 CPU。

## 首次部署

把归档与同名 `.sha256` 文件拷贝到服务器，在同一目录执行。

```sh
sha256sum -c smart-ontology-0.1.0-linux-amd64-offline-r3.tar.gz.sha256
tar -xzf smart-ontology-0.1.0-linux-amd64-offline-r3.tar.gz
cd smart-ontology-0.1.0-linux-amd64-offline-r3
sh deploy.sh
```

服务默认监听服务器的 `127.0.0.1:3081`。可以从客户端建立 SSH 隧道。

```sh
ssh -N -L 13081:127.0.0.1:3081 user@server
```

在服务器上用 `docker compose logs --tail=40 smart-ontology` 查看 DSH 启动链接。将该链接的端口改为 `13081`，保留原有路径和启动令牌，再在客户端浏览器打开。MinerU 仅通过 Compose 网络连接应用。

在「设置 → 模型 → 添加模型提供商 → 自定义模型 API」选择 **OpenAI Chat Completions**，填写容器可访问的企业内网 API 地址、模型 ID 和 API Key。把该模型选为默认后，DSH 对话、三种本体引擎及 AI 诊断会复用该配置。DeepSeek 账号登录和首次 API Key 引导已关闭。

在案例中上传材料，确认本轮输入，点击「问题与材料 → 案例材料 → 查看材料解析」即可验证 OCR。Markdown 引用的图片也需要上传并选入本轮。

## 从旧版升级

默认沿用 Compose 项目 `smart-ontology` 和命名卷 `smart-ontology_data`。旧版如果自定义过项目名，启动时设置同一个 `COMPOSE_PROJECT_NAME`。旧版使用过的 `SMART_ONTOLOGY_PORT` 和 `SMART_ONTOLOGY_PUBLIC_URL` 可写入新版目录的 `.env`。在新目录中运行 `sh deploy.sh` 会切换镜像并挂载原数据卷。案例、DSH 对话和模型配置保存在该卷中。

要在另一台机器沿用已有数据，需要另外迁移相应的数据卷。停止服务时使用 `docker compose down` 以保留数据。

## 第三方组件

`licenses/MinerU-LICENSE.md` 是随 MinerU 4.2.3 分发的许可。企业使用按该许可核对商业授权条件。`licenses/MinerU-ONNX-manifest.json` 记录模型版本和各文件出处。 [MinerU 许可](https://github.com/opendatalab/MinerU/blob/master/LICENSE.md) · [模型清单](https://huggingface.co/opendatalab/MinerU-4_models_onnx/blob/358310b4f64b95f9fefc372ad899356e4111f376/manifest.json)
