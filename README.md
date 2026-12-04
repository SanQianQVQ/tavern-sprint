# 酒馆性能优化 · TavernSprint

通过索引、按需加载、请求调度和屏外绘制，减少 SillyTavern 的加载时间与内存占用。包含**服务器插件 + 前端扩展**。

以 **SillyTavern 1.19.1** 为基线，按实际功能检查兼容性；不支持的单项关闭并置灰。

## 安装

推荐同时安装两个组件。

### 1. 服务器插件

先停止酒馆，在 `config.yaml` 中设置 `enableServerPlugins: true`，然后从 **SillyTavern 根目录**运行：

```sh
git clone https://github.com/sanqianqvq/tavern-sprint.git plugins/tavern-sprint
cd plugins/tavern-sprint
npm ci --omit=dev
node tools/prepare-startup.js ../..
```

完成后启动酒馆。准备命令会安装可卸载的源码适配。

### 2. 前端扩展

在酒馆的 **扩展 → 安装扩展**粘贴：

```text
https://github.com/sanqianqvq/tavern-sprint
```

刷新后打开扩展设置中的 **酒馆性能优化 · TavernSprint**。只装前端也能使用请求调度和绘制优化，服务器功能会置灰。

## 怎么开启

- **大量角色和历史聊天**：将「角色索引与按需读取」「聊天列表索引」「世界书名称精简读取」选为 TavernSprint。角色索引后台构建，当前角色优先，重启后继续已保存的进度。
- **大量预设和快速回复**：分别开启「预设正文按需加载」「快速回复正文按需加载」，用到时才读取正文。
- **网络慢或世界书大**：在「本地缓存」分别开启世界书、预设和扩展资源缓存；Silence、小白X预加载有独立开关。[缓存与 CDN](docs/cache-and-cdn.md)
- **调整传输压缩**：管理员在「性能优化 → 传输压缩」选择默认、关闭源站压缩、自动 Brotli/gzip 或仅 gzip；可调整等级。
- **需要兼容旧扩展**：若扩展同步读取全部正文，保留对应按需项的「酒馆默认」。预设和快速回复仍可使用「设置与预设分项传输」「快速回复精简读取」。[两种加载模式](docs/data-loading.md)

面板会区分本页实际状态、尚未保存与待刷新。**保存并等待成功浮屏提示，再刷新应用接管方式。**全局压缩保存后用于新请求。首次角色索引期间可先使用已准备角色；扩展在目录完整后自动初始化，不处理此前的聊天事件。[两阶段启动](docs/character-catalog.md#两阶段启动与扩展时机)

### 与柏宝库／柏宝箱一起用

重叠功能可选择对应提供者。选择 TavernSprint 会关闭对方的重叠优化，不关闭整个扩展；「酒馆默认（不接管）」不修改第三方开关。

预设／快速回复按需模式与柏宝库设置加速互斥；切换时也会关闭依赖该加速的主题懒加载，主题功能仍保留。[兼容范围与已知限制](docs/compatibility.md)

版本与更新可手动检查／下载，也可分别关闭自动检测与自动更新。服务端更新准备后需重启酒馆。[更新方式](docs/maintenance.md)

## 实验性启动优化

启动读取预取、背景图库按需构建、完整角色工作线程、重任务预算及扩展注册任务调度均**默认关闭**，可在性能优化中的实验性分组逐项启用。更改初始化时机可能影响依赖旧行为的扩展。[功能边界与开发者注册接口](docs/startup-experiments.md)

## 更多说明

- [更新与卸载](docs/maintenance.md)——**手动更新前先停服并用旧版本还原源码适配**。
- [性能实测](docs/benchmarks.md)——大数据冷／暖加载、内存、首次索引与完整操作验证。
- [压缩设置与实验](docs/compression.md) · [开发与测试](docs/maintenance.md#开发与测试)

AGPL-3.0-only · [NOTICE](NOTICE)
