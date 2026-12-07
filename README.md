# TavernSprint · 酒馆性能优化

让 SillyTavern 更快启动、切换角色和加载资源。通过索引、按需读取与本地缓存，减少重复读取、传输和解析。

**服务器插件 + 前端扩展** · 适配 SillyTavern 1.19.1 · Node.js 20.3.0 或更新版本

[安装](#安装) · [性能实测](#性能实测) · [开始使用](#开始使用) · [使用文档](#使用文档) · [Releases](https://github.com/SanQianQVQ/tavern-sprint/releases)

## 主要功能

- **大库启动**：角色与聊天索引，预设、快速回复正文按需读取，优先准备当前使用的内容。
- **资源复用**：世界书、预设、扩展资源与缩略图缓存；头像懒加载，Silence、小白X、MVU 资源预热。
- **长聊天与 HTML**：分批准备聊天消息，减少重复格式化、助手 HTML 扫描和退出后的事件残留。
- **可见的运行状态**：真实切卡进度、缓存统计、功能接管状态和调试 ZIP；按需选择每项优化。

## 性能实测

**v0.1.27 与原版酒馆，2026-12-07，三轮交替测试的中位数，单位：秒。** 两边使用相同数据和真实酒馆助手、MVU 等扩展；插件组开启全部 37 项优化，包含实验项。角色列表设为 **500/页并展开**。

| 数据集 | 场景 | 原版 | 0.1.27 | 用时减少 |
| --- | --- | ---: | ---: | ---: |
| 825MB | 冷启动 | 103.85 | **37.69** | **63.7%** |
| 825MB | 暖刷新 | 64.50 | **8.74** | **86.4%** |
| 22GB | 冷启动 | HTTP 500 | **71.99** | — |
| 22GB | 暖刷新 | — | **15.16** | — |

计时从页面导航开始，到**主页、最近对话列表和原生 API 提示可见**。冷启动使用新服务进程、新浏览器配置和空索引；暖刷新保留缓存与索引。操作系统文件缓存未清空。服务器与浏览器各限 2 CPU / 3 GiB，同源网络为下行 10 Mbps、上行 5 Mbps、80 ms 响应延迟。

825MB、22GB 沿用合成数据集名称，分别含 25、1005 张角色卡；加入真实扩展后的插件组输入约为 0.95 GB、24.09 GB。原版 22GB 三轮冷启动均在设置响应序列化时返回 500，随后三次刷新也失败，无有效暖刷新样本。

[完整测试条件、逐轮数据与功能验证 →](docs/benchmarks.md#v0-1-27)

## 安装

推荐同时安装服务器插件和前端扩展。服务器插件会适配酒馆源码，安装前请备份数据与设置。

### 离线安装

酒馆和 Node.js 已能运行时，从同一个 [Release](https://github.com/SanQianQVQ/tavern-sprint/releases) 取得所需的安装包。双端一起装时用同一个标签的附件；带到离线机器前，对照官方 Release 的附件摘要核对 ZIP 的 SHA-256。GitHub 的 Source code 是源码包，不是离线安装包。

- **前端扩展**：将 `tavern-sprint-<tag>-frontend.zip` 内的 `tavern-sprint` 目录放进酒馆的 `public/scripts/extensions/third-party/`（全局），或对应账号数据目录下的 `extensions/`（仅该账号）。刷新页面，按原流程确认使用条款。
- **服务器插件**：停服，在 `config.yaml` 中启用 `enableServerPlugins`。将 `tavern-sprint-<tag>-backend.zip` 内的 `tavern-sprint` 目录放进 `plugins/`。从酒馆根目录运行 `node plugins/tavern-sprint/tools/prepare-startup.js .`，再从该目录运行 `node server.js`（或用不自动安装依赖的托管入口）。

后端 ZIP 已含 TavernSprint 的运行依赖；Linux／Termux 不用另外安装 `flock`。选择支持当前平台、架构和 Node 的附件，解压时保留执行权限。[重装、换版和恢复](docs/maintenance.md#重装或更换离线-zip)。

### 1. 服务器插件

停止酒馆，在 `config.yaml` 中设置：

```yaml
enableServerPlugins: true
```

从 **SillyTavern 根目录**运行：

```sh
git clone https://github.com/SanQianQVQ/tavern-sprint.git plugins/tavern-sprint
cd plugins/tavern-sprint
npm ci --omit=dev --ignore-scripts
node tools/prepare-startup.js ../..
```

这条 `npm ci` 命令只用于 TavernSprint：它照常安装锁定的依赖，但跳过 npm 安装脚本。macOS 和 Windows 仍会安装随包提供的预编译锁模块；Linux 和 Android 使用系统 `flock`。

完成后按原方式启动酒馆。准备命令安装源码适配与更新支持；首次使用的条款确认在网页完成。

### 2. 前端扩展

在酒馆的 **扩展 → 安装扩展**中粘贴：

```text
https://github.com/SanQianQVQ/tavern-sprint
```

刷新页面，阅读[使用风险与免责说明](docs/disclaimer.md)。管理员确认全站部署，每个账号分别确认个人使用；两项确认有效且服务端就绪后，账号会收到一次一键开启常规优化的询问。按面板提示刷新，首次安装中尚未载入的服务端适配会提示重启。

仅安装前端可使用请求调度与绘制优化，依赖服务器的功能会置灰。授权范围与启用故障处理见[首次启用](docs/maintenance.md#首次启用与条款变更)。

## 开始使用

选择「一键开启」可以应用当前账号可用的常规优化；柏宝库／柏宝箱的接管项可在确认前取消勾选。若要手动调整，打开 TavernSprint 扩展设置，按下表选择优化项。等待保存成功，再按提示刷新或重启。

| 使用场景 | 建议开启 |
| --- | --- |
| 角色卡、历史聊天多 | 角色索引与按需读取、聊天列表索引、世界书名称精简读取 |
| 预设、快速回复正文大 | 预设正文按需加载、快速回复正文按需加载 |
| 角色列表图片多 | 列表头像按需加载、缩略图本地缓存 |
| 经常重复加载世界书、扩展或卡片资源 | 「缓存管理」中的正文与扩展资源缓存；MVU、Silence、小白X 预热 |
| 长聊天或大型 HTML 切卡卡顿 | 聊天历史分批加载、聊天格式化计算优化；使用助手时按需开启 HTML 预处理与事件回收 |

缓存期限、单项更新和清理在「缓存管理」中操作。在[传输压缩](docs/compression.md)里，账号可以调整保存请求的上传压缩；全站下载压缩和 CDN 由管理员配置。实验性优化默认关闭；依赖完整预设或快速回复集合的同步扩展，应将对应按需项保留为「酒馆默认」。[加载模式](docs/data-loading.md) · [扩展兼容性](docs/compatibility.md)

### 界面与加载进度

「维护 → 界面设置」集中管理布局、语言、主题和角色切换进度：

- **布局**：默认卡片布局，可切换为页内平铺。
- **语言与主题**：支持简体／繁体中文、英语等 12 种语言；默认跟随酒馆，也可单独选择。
- **切卡进度**：开启聊天历史分批加载后，可选 A 输入框上方进度条、B 原生提示、C 聊天区占位，或关闭显示。默认 C，详情默认收起；C 完成后显示绿色「加载成功 · 本次用时」提示。

[进度阶段与计时说明](docs/startup-experiments.md#切换角色时查看真实加载进度) · [界面设置与运行详情](docs/maintenance.md#界面布局与运行详情)

### 查看状态与反馈问题

顶部显示前后端版本与连接状态。「运行详情」展示功能接管、缓存命中和 MVU 加载来源，可手动刷新或导出调试 ZIP。

反馈问题时，请提供版本、复现步骤、预期与实际结果。调试 ZIP 默认包含诊断元数据，可另选聊天、角色卡和生成请求；分享前检查所选内容。[调试包说明](docs/maintenance.md#导出调试包) · [提交问题](https://github.com/SanQianQVQ/tavern-sprint/issues)

## 更新与卸载

管理员在「维护」选择「更新前后端」，待更新暂存后按原方式重启酒馆并刷新页面。默认走正式版；需要验证修复时，可手动切换测试版并在验证后返回正式版。有效的条款确认会继续保留。资源 Worker 提示等待更新时，保存工作，关闭本站旧页面后重新打开。[面板更新与通道说明](docs/maintenance.md#在维护里一起更新前后端)

更新提示历史分叉或无法快进时，按[重新安装流程](docs/maintenance.md#历史分叉或无法快进时重新安装)处理。**手动更新或卸载前，先停止酒馆并用旧版本还原源码适配。** [更新与卸载步骤](docs/maintenance.md#手动更新与卸载) · [版本发布说明](https://github.com/SanQianQVQ/tavern-sprint/releases)

## 使用文档

- [缓存与资源预热](docs/cache-and-cdn.md) · [CDN](docs/cdn.md) · [传输压缩](docs/compression.md)
- [角色索引与两阶段启动](docs/character-catalog.md) · [预设与快速回复加载模式](docs/data-loading.md)
- [实验性优化与切卡进度](docs/startup-experiments.md) · [扩展兼容性](docs/compatibility.md)
- [性能实测](docs/benchmarks.md) · [更新、恢复与卸载](docs/maintenance.md)

## 开发与贡献

欢迎提交问题、修复和翻译。开发环境运行 `npm ci --ignore-scripts`、`npm test`；宿主集成测试与语言包说明见[开发与测试](docs/maintenance.md#开发与测试)。

## 许可证

[AGPL-3.0-only](LICENSE) · [第三方声明](NOTICE)。项目免费开源，官方版本发布于[本仓库 Releases](https://github.com/SanQianQVQ/tavern-sprint/releases)。
