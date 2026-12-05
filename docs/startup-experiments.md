# 实验性启动优化

在「性能优化 → 实验性功能（默认关闭）」逐项选择 TavernSprint，保存成功后刷新。新装和已有配置都不会自动启用这些功能。若扩展依赖原有读取时机或启动时已存在的背景 DOM，请关闭对应项。

## 各项功能改变什么

- **酒馆助手 HTML 预处理优化**：在创建 iframe 前减少视口高度样式检查的重复扫描，适合含大量行内 `style` 的 HTML。保留助手原有 CSS／JavaScript 高度转换、脚本执行和渲染事件，与事件回收独立开关；不是把 DOM 或脚本移到工作线程。
- **聊天历史分批加载**：在历史消息之间让出主线程，加载时可继续切换聊天、打开设置和输入草稿；发送、编辑、删除及切换回复等操作等待完整消息 DOM 就绪。切换到新聊天后，旧加载任务不能覆盖新聊天。单条消息的格式化、净化与扩展回调仍同步执行；单个大型脚本或布局仍可能阻塞。加载中同步改写聊天的扩展需要等待 `CHAT_CHANGED`，否则请选择酒馆默认。
- **酒馆助手事件回收**：修复已识别助手构建中停止监听、一次性事件和旧前端实例的事件清理，减少父页面持有已退出前端的引用。按实例保留事件顺序与消息 ID 转换；不暂停卡内脚本。首次安装资源入口需要重启服务器，之后按用户选择保存并刷新。面板只有观察到实际使用修复接口后才显示已启用。

- **Markdown 行内 HTML 还原优化**：减少长 Markdown 中大量行内 HTML 占位符的重复扫描；保留 Showdown 的扩展回调以及后续净化。递归占位符、特殊替换字符等情况仍走原生还原流程，不缓存格式化结果。这项优化针对行内 HTML 较多的文本，不会省去大型 HTML 代码块中 iframe 的加载和脚本执行。
- **聊天格式化计算优化**：每次格式化仅统计该消息之后的非系统消息，不再为整个聊天创建中间数组。对只显示历史末尾的长聊天更有帮助；所有消息仍按原生顺序同步格式化，不分帧，不缓存聊天变量、正则结果或 HTML，净化和扩展事件保持原样。与屏外消息绘制优化独立开关。
- **启动读取预取**：取得 CSRF 后，提前读取版本、密钥状态、语言目录和设置。状态赋值、预设激活与启动事件仍留在原来的消费点。柏宝库已接管设置读取时，不预取其设置。预取不会并行执行扩展。
- **背景图库按需构建**：继续读取背景、文件夹和元数据并应用当前背景；隐藏的系统图库推迟到首次打开或 `/autobg` 使用时构建。首次构建及后续排序、筛选仍使用原生同步渲染，耗时不会消失。需要启动时查询图库 DOM 的扩展不适用。
- **完整角色工作线程读取**：原生单角色接口和 TavernSprint 完整角色接口使用同一个角色工作线程，解析与序列化留在线程内，主线程接收字节。原生权限、文件名检查和响应结构保留。大卡片请求可能更慢，但主线程可继续响应其他请求。
- **重任务并发预算**：启用用户的角色工作线程、实体目录/正文及世界书缓存正文读取共享一个重任务槽位。前台任务优先，每连续四个前台任务后让等待的后台任务运行一次。不会抢占已在执行的任务，也不是给所有 Node I/O 加锁。只开启本项不会自动开启角色索引、按需读取或正文缓存；未接入这些路径的原生读取不受它调度。
- **扩展注册任务调度**：注入 `globalThis.tavernSprintInit` 注册接口。开发者主动交出的面板可推迟挂载，历史消息任务可分批执行；没有注册的扩展保持原初始化过程。

工作线程是服务器现有的一个共享线程，不按角色数或 CPU 数创建线程池。512 MiB 的线程堆限制不是整个进程或容器的内存上限。线程实现更新会改变角色索引的解析版本，已有摘要可能需要重新构建；后台进度与完整目录状态仍按角色索引面板显示。

## 扩展开发者：把可延迟的界面交给插件

早期入口安装后，扩展可检测 `globalThis.tavernSprintInit?.version === 1`。API 不改写扩展源码，也不寻找压缩包中的内部函数。注册发生在工作执行**之前**；已经渲染完的面板不会因补注册而自动省掉启动工作。

保留配置读取、迁移、生成监听、TTS 自动播放和实时消息监听的原始初始化时机。仅注册不影响这些行为的 UI 工作。现有柏柏工具、小白X不会自动变成已接入状态。

### 面板首次打开时挂载

下面假设扩展已有 `renderSettingsPanel`、打开按钮和错误提示函数：

```js
const api = globalThis.tavernSprintInit;
const panel = api?.version === 1
    ? api.registerPanel({
        id: 'my-extension/settings',
        mount: renderSettingsPanel,
    })
    : null;

if (!panel) await renderSettingsPanel();
openSettingsButton.addEventListener('click', async () => {
    try {
        await panel?.open();
        showSettingsPanel();
    } catch (error) {
        showSettingsError(error);
    }
});
```

关闭优化时，注册会正常触发挂载；开启时等待 `open()`。并发或重复 `open()` 只挂载一次，并返回同一个工作结果。重复注册同一面板 ID 会报错；卸载扩展时调用 `panel.dispose()`，之后可重新注册。

`mount({signal})` 可返回清理函数或返回该函数的 Promise。异步挂载须检查 `signal`，避免扩展已卸载后再追加节点。挂载失败可通过 `open()` 的拒绝和 `onError(error)` 观察；重试应先销毁旧句柄再注册。

### 历史消息分批增强

实时新消息监听保持原样。只将已有历史记录的扫描交给批任务：

```js
const controller = new AbortController();
const items = [...document.querySelectorAll('#chat .mes')];
const api = globalThis.tavernSprintInit;
const task = api?.version === 1
    ? api.runBatch({
        id: 'my-extension/history',
        items,
        signal: controller.signal,
        run: (element, { signal }) => {
            signal.throwIfAborted();
            enhanceMessage(element);
        },
        onError: showHistoryError,
    })
    : null;

if (task) await task.done;
else for (const element of items) enhanceMessage(element);
```

开启优化时，每处理至多 16 项或累计约 8 ms 就让出执行权；单个回调自身的长任务不能被强制切断。关闭时不插入分帧等待。`done` 成功表示全部完成，错误和取消均会拒绝，调用方应处理 Promise。

切换聊天或禁用功能时调用 `controller.abort()` 或 `task.cancel()`。同一 ID 提交新任务也会取消旧任务；已执行的 DOM 修改由扩展自己清理。若回调内部有异步等待，等待后再次检查 `signal`，再写入 DOM。API 不改变 `APP_READY`，也不代替扩展管理自己的就绪条件。

`api.snapshot()` 返回启用状态、已注册面板及当前批任务计数/状态，不包含聊天正文。面板显示「等待扩展注册」表示接口已就绪、当前没有已注册任务，并非注册失败。
