# Linux amd64 部署

需要 Linux x86_64、systemd、Node.js 24.9 或更高版本、npm 以及带 `venv` 的 Python 3.12。将源码包解压到 `/opt/multi-ontology`，得到 `Smart-Ontology` 目录。OntoCast 封装、RDF 和文档处理、图形组件均已随包提供。在服务器安装依赖并创建虚拟环境。

```sh
cd /opt/multi-ontology/Smart-Ontology
npm ci --ignore-scripts
python3.12 -m venv .venv
.venv/bin/pip install -r plugins/workbench/engines/requirements.lock
```

首次安装时建立服务账号和状态目录，再安装 OntoGPT 和 Semantica 的运行依赖。

```sh
sudo useradd --system --user-group --home-dir /var/lib/smart-ontology --no-create-home --shell /usr/sbin/nologin smart-ontology
sudo install -d -m 0700 -o smart-ontology -g smart-ontology /var/lib/smart-ontology
sudo -u smart-ontology python3.12 -m venv /var/lib/smart-ontology/smart-ontology/engine-venv
sudo -u smart-ontology /var/lib/smart-ontology/smart-ontology/engine-venv/bin/pip install -r deploy/linux-amd64/requirements-engines.txt
sudo install -m 0644 deploy/linux-amd64/smart-ontology.service /etc/systemd/system/smart-ontology.service
sudo systemctl daemon-reload
sudo systemctl enable --now smart-ontology
```

从客户端把服务器的 loopback 端口转发到本地。将服务日志中启动链接的端口改为 `13081`，保留路径和启动令牌，再在浏览器打开。

```sh
# 在访问服务器的客户端上运行
ssh -N -L 13081:127.0.0.1:3081 user@server
# 在服务器上查看启动日志
sudo journalctl -u smart-ontology -n 30 --no-pager
```

部署配置关闭 DeepSeek 账号界面和首次 API Key 引导。首次浏览器访问可能显示 DSH 预览公告。进入「设置 → 模型 → 添加模型提供商 → 自定义模型 API」，选择 **OpenAI Chat Completions**，保存服务器可访问的基础 URL、模型 ID 和 API Key。回到对话，通过模型选择器选中该模型即可设为默认。对话、三种本体引擎及 AI 诊断均使用这套配置。

备份 `/var/lib/smart-ontology` 可保留 DSH 配置、凭据、对话、案例和材料。如果服务器使用其他安装目录，修改 systemd 单元中的 `WorkingDirectory`。
