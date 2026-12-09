# SkillGX 协作与部署

初始协作版本对应 126 测试站的当前运行组合。Codex 首页和 SkillGo 工作台共用登录入口，并各自运行。应用源码、迁移、依赖清单和构建定义都在仓库。模型配置、账号、会话、上传文件、产物和数据库由各部署环境单独管理。

## 日常协作

1. 使用公司 GitLab 账号克隆项目，在功能分支上开发并提交 Merge Request。
2. 优先在独立实例验证。更新共享测试站时沿用已有 Compose 项目和存储卷。
3. 修改后验证受影响的入口。Codex 通过 `frontend/src/CodexPage.tsx`、`backend/app/codex_web.py` 和 `backend/app/codex_app_server.py` 接入。SkillGo 保持原有 Web、API 与 Worker 边界。

当前 SkillGo 的 API、任务 Worker 和环境 Worker 源码以 126 实际运行镜像为基准。`backend/app` 是公共基线，`backend/release-overlays` 保存两个 Worker 的角色差异。Docker 构建按服务选择对应变体。当公共模块和角色覆盖同时包含同一路径时，修改前核对两个版本的行为。

## 构建 Codex 镜像

以下命令在 Linux、Docker Compose V2、Python 3.12 与 Node.js 24 环境中运行。按公司网络选用可用的 npm、PyPI 和 Debian 镜像。准备 OpenAI 官方 Codex 0.165.0 Linux x86-64 可执行文件、与目标 Linux 兼容的 `bwrap`，分别以 `codex` 和 `bwrap` 文件名放入 `codex-release`。126 使用 `bubblewrap 0.6.1-1ubuntu0.3`。 [Codex 0.165.0 官方发行版](https://github.com/openai/codex/releases/tag/rust-v0.165.0)

```bash
npm --prefix frontend ci
VITE_CODEX_HOME=1 npm --prefix frontend run build
mkdir -p codex-release
python3 deploy/package-codex-web.py /tmp/skillgx-codex-release.tgz
tar -xzf /tmp/skillgx-codex-release.tgz -C codex-release
# 将 Codex 和 bwrap 二进制放进 codex-release/ 后执行
docker build -f codex-release/Workspace.Dockerfile -t codex-standalone-workspace:0.165.0-office.1 codex-release
docker build -f codex-release/CommandCapacity.Dockerfile -t codex-standalone-workspace:0.165.0-office.3 codex-release
docker build -f codex-release/Portal.Dockerfile -t codex-standalone-portal:0.2.35 codex-release
docker build -f codex-release/PreviewDependencies.Dockerfile -t codex-office-preview-deps:0.1.0 codex-release
docker build -f codex-release/Preview.Dockerfile -t codex-office-preview:0.1.0 codex-release
docker build -f codex-release/Proxy.Dockerfile -t codex-command-proxy:0.1.0 codex-release
```

现网 0.174.0 镜像以 `codex-standalone-workspace:0.165.0-office.4` 为基础，保留 Office 组件和命令并发配置。从官方 npm 包 `@openai/codex@0.174.0-linux-x64` 取出 `vendor/x86_64-unknown-linux-musl/bin` 下的 `codex` 和 `codex-code-mode-host`，放进单独的 `codex-174-bin` 构建目录。 [Codex 0.174.0 官方发行版](https://github.com/openai/codex/releases/tag/rust-v0.174.0)

```bash
docker build --network=none -f codex-release/WorkspaceUpgrade.Dockerfile -t codex-standalone-workspace:0.174.0-office.1 codex-174-bin
```

0.165.0 基础镜像的两个构建输入 SHA-256 如下。

```text
c06a67fd8ac76508dc78bd99ce20c9f317b8d568beda59485f3f4134df9962d5  codex
bf6cf3d4456665f5d80c14eb79a76e0ce87b39a0883e614a161658b4ec33492c  bwrap
```

## 启动共享入口

先按 [SkillGo 部署指南](../deploy/README.md) 准备 `.env`、数据库、管理员和 gVisor。Codex 服务与 SkillGo 分别使用各自的 Compose 项目。下例假定 SkillGo 项目名为 `skillgo`，账号 API 的网络别名为 `api`。

1. 在部署主机创建 `provider.json`，并仅赋予运行 Codex 网页服务的 UID 10001 读取权限。Flash 使用 `chat_completions_url`，通过 `chat_template_kwargs.thinking` 开启思考。支持 Responses API 的服务使用 `responses_url`，可以省略 `chat_template_kwargs`。[模型配置样例](../deploy/codex-standalone/provider.example.json)
2. 在部署用 `.env` 中加入下列 Codex 参数。`CODEX_DOCKER_GID` 使用目标服务器 `stat -c '%g' /var/run/docker.sock` 的结果。若 Docker 数据目录不同，将 `CODEX_HISTORY_VOLUME_ROOT` 指向目标主机的 Docker 卷目录。

```dotenv
CODEX_AUTH_URL=http://api:8000/api/v1/auth/me
CODEX_IDENTITY_NETWORK=skillgo_backend
CODEX_PROVIDER_FILE=/absolute/private/path/provider.json
CODEX_DOCKER_GID=999
CODEX_HISTORY_VOLUME_ROOT=/var/lib/docker/volumes
CODEX_MAX_SANDBOXES=4
```

主模型只支持文本时，可以同时设置 `CODEX_VISION_CHAT_URL`（内网视觉模型的完整 `/v1/chat/completions` 地址）和 `CODEX_VISION_MODEL`。Codex 网关会把原生工具返回的图片转成视觉观察文本后交给主模型。同一会话中重复出现的图片会复用观察结果。

设置 `CODEX_SKILLHUB_URL` 启用站内 SkillHub API，126 指向 `http://10.2.14.138:3356`。每个使用者用个人 SkillHub 密钥连接。只读密钥可以浏览和下载，收藏、上传、安装智能体和发布留言需要读写权限。下载到 Codex 草稿的技能包受 20 MiB 附件限制。

「项目协同」使用当前 Codex 登录。已有 PostgreSQL 部署升级至 0.2.35 时，先用迁移账号在新版门户镜像运行 `python -m app.codex_projects`，通过 `CODEX_METADATA_DSN` 传入迁移连接，再向运行账号授予 `codex.projects` 和 `codex.project_members` 的读写权限。项目文件存于 `portal-state` 卷下的 `projects` 目录。项目负责人按公司账号添加已登录过 Codex 的成员。

部署「项目对话」前，用相同命令创建 `codex.project_chat_messages`、`codex.project_chat_reads`、`codex.project_chat_files`、`codex.project_chat_mentions` 和 `codex.project_chat_likes`，并授予门户运行账号读写权限。成员提及只面向当前项目成员，未读提示沿用项目对话的已读位置。消息删除后保留回复关系，源消息和附件即刻停止访问。项目聊天附件存在 `portal-state/project-chat`，Codex 交付文件可下载 15 天，之后聊天中显示已过期。每次 `@Codex` 读取本项目的最近消息、引用链和当前选中的附件，使用独立临时工作区。项目任务的命令网络与网页读取关闭，私有对话的网络配置独立生效。

3. 启动两套服务，再接入前端。

```bash
docker compose --profile sandbox --profile environments up -d --build
docker compose --env-file .env -f codex-release/compose.codex-standalone.yaml up -d
docker compose -f compose.yaml -f deploy/compose.codex-home.yaml up -d --no-deps web
```

127.0.0.1:8080 是基础 Compose 默认入口。在 126，入口端口是 3399。上线核对 `/health`、`/codex` 和 `/app`，用测试账号验证一条原生 Codex 文件任务的生成、预览、下载与续聊。126 沿用 `skillgo-codex-web-` 作为既有工作区卷名前缀，其他部署可使用 Compose 默认前缀。

Codex 每轮分配独立任务卷。运行容器通过 Docker 的卷子路径挂载复用该账号的 App Server 状态，任务卷只挂载到 `/workspace`。部署主机需要支持卷子路径挂载，126 已使用 Docker Engine 29.5.2 验证。普通对话也启动 App Server 容器，原生命令沙箱随命令调用启用。

网页服务直接转发纯对话的模型请求，并通过异步连接接收 App Server 的事件。上游模型的并行能力影响响应速度。`CODEX_MAX_SANDBOXES` 限制同一主机上并行运行的原生 Linux 命令沙箱数。文件任务在实际执行命令时取得命令名额，命令退出即释放。命令沙箱满载时，网页显示「命令沙箱排队中」。Web 服务在命名卷 `command-slots` 初始化许可文件，运行容器以只读方式挂载，命令入口用文件锁控制并行数。

任务结束后，产物归档到 `portal-state` 卷，再回收任务卷。每轮自动归档最多 24 个文件，单文件最多 20 MiB。新交付文件保留 15 天，到期后清理实体文件，对话里保留已过期的记录。续改同一对话的旧产物时，平台将选定文件的副本放到本轮的 `/workspace/inputs`。历史文件继续按已有对话关联访问。

Codex 网页服务会把预装办公库的说明传给原生 App Server。工作区里的 `codex-docx` 可以把标准输入中的 Markdown 一次转换成 Word 文件，适用于有标题、段落和项目符号的普通报告。网页持续接收原生 Codex 的任务事件，并发送心跳保持连接。模型流按空闲时间检测断流。排查长时间停顿时，可用容器日志里的临时工作区编号关联本轮事件和模型流的连接、结束及耗时。

Codex 网页显示 App Server 原生上报的上下文用量、压缩状态和任务计划。跨对话记忆目前停用。会话继续通过 thread/resume 恢复。

同一账号可以同时运行多条对话，各自使用独立任务卷。每条对话同一时间接收一轮任务。切换对话、刷新、关闭页面或断网只断开当前订阅，返回一条对话时可以接回它正在运行的任务。网页后端在任务结束后额外保留约 10 分钟的实时事件，已经保存的会话和产物可从历史读取。重启网页后端会中断仍在运行的任务，后台会继续处理已登记的待归档产物。

模型提供原生思考摘要时，网页在对应轮次提供可展开的摘要。刷新重连会补回实时摘要，历史中也保留原生会话已保存的摘要。

每轮活动显示实时用时，并在结束后保留模型请求和命令执行的累计时间。实际启动过命令沙箱的轮次在耗时旁显示立方体图标。输入框可向当前任务发送原生补充指令。上翻时保留阅读位置，右侧文件标签按账号和对话保存在当前浏览器会话。
「计划」与项目对话共用项目成员权限。用 `python -m app.codex_projects` 创建 `codex.project_plan_items`、`codex.project_plan_comments` 和 `codex.project_plan_calls`，并授予门户运行账号读写权限。项目成员可以创建待办。项目负责人及待办创建人可编辑，待办处理人可更新状态。分派会通过项目对话发出带待办链接的通知。历史评论数据单独保留。项目 Codex 通过 App Server 动态工具操作同一份待办，按发起人和当前任务校验，在事务中记录成功的工具调用，对同一任务内的相同操作去重。

「计划」的可选列由 `codex.project_plan_views` 按项目和成员保存，门户运行账号需要该表读写权限。隐藏字段仅改变表格显示。通过待办上传的文件也会出现在该项目的「产物」里。
