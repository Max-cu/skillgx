# SkillGX

SkillGX 是面向内部团队的 AI 工作台。它基于 Codex App Server，提供多轮对话、独立沙箱、文件交付和项目协同，支持在企业内网自托管。

## 功能

- **对话与任务**：在网页中使用 Codex，查看执行进度、补充指令并在断线后恢复。长对话按页加载，命令输出按需展开。
- **沙箱与产物**：每轮任务使用独立工作区。成品归档后可以预览、下载，也能在后续对话中继续使用。
- **项目协同**：在同一个项目里管理参与人员、产物、计划和讨论，支持按项目成员分配权限。
- **组织登录与模型接入**：支持 CAS 登录和通过配置接入推理服务。沙箱镜像使用 Codex 0.174.0。

## 品牌与界面素材

下面的图片来自应用正在使用的资源。点击化工场景可以查看原图。

| | 浅色外观 | 深色外观 |
| --- | :---: | :---: |
| SkillGX Logo | <img src="frontend/src/assets/workspace-logo-light.svg" width="64" alt="浅色外观 Logo" /> | <img src="frontend/src/assets/workspace-logo-dark.svg" width="64" alt="深色外观 Logo" /> |
| 化工 ASCII 场景 | <a href="frontend/src/assets/ascii-plant-light.png"><img src="frontend/src/assets/ascii-plant-light-thumbnail.png" width="200" alt="浅色化工 ASCII 场景" /></a> | <a href="frontend/src/assets/ascii-plant-dark.png"><img src="frontend/src/assets/ascii-plant-dark-thumbnail.png" width="200" alt="深色化工 ASCII 场景" /></a> |

场景的主题切换、缩略图和响应式样式见 [PlantScene.tsx](frontend/src/PlantScene.tsx) 和 [plant-scene.css](frontend/src/plant-scene.css)。

## 开发与部署

| 入口 | 路径 |
| --- | --- |
| Codex 网页 | [frontend/src/CodexPage.tsx](frontend/src/CodexPage.tsx) |
| 项目协同界面 | [frontend/src/ProjectPane.tsx](frontend/src/ProjectPane.tsx) |
| API 与 App Server 适配 | [backend/app/codex_web.py](backend/app/codex_web.py) · [backend/app/codex_app_server.py](backend/app/codex_app_server.py) |
| 独立部署 | [Compose 配置](deploy/compose.codex-standalone.yaml) · [部署指南](docs/skillgx-collaboration.md) |
| 会话、产物和存储 | [存储设计](docs/skillgx-storage-design.md) |

在 Linux 上构建 SkillGX 前端和部署包：

```bash
npm --prefix frontend ci
VITE_CODEX_HOME=1 npm --prefix frontend run build
python3 deploy/package-codex-web.py /tmp/skillgx-codex-release.tgz
```

运行时的登录、数据库和模型服务参数由部署环境配置。模型配置字段见 [provider.example.json](deploy/codex-standalone/provider.example.json)。
