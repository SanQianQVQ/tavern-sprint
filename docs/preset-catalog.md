# 预设按需模式

完整兼容模式是默认值：原生同步预设集合保持完整。显式选择预设按需模式后，启动取得八类名称目录，只预热各类当前命名预设；切换、导出和非当前预设读取时再取得正文。首次建立索引仍需逐个读取文件，后续目录读取复用持久元数据。

覆盖 NovelAI、OpenAI、Text Generation、KoboldAI、Instruct、Context、System Prompt、Reasoning。能力检查要求全部原生消费者补丁安装成功；未知或被修改的补丁不启用该模式。

## 当前参数仍来自 settings.json

预热当前命名预设仅用于兼容原生和柏宝箱的同步读取。它不会应用该文件、覆盖尚未保存的温度、提示词、扩展字段或其他当前运行参数。`getPresetSettings()` 继续表示当前设置快照。缺少预设名称字段的旧设置由原生加载器确定默认当前项，再补充驻留；已经加载的当前项不会重复读取。

Instruct 的自动选择直接使用目录里的 `activation_regex`，同步返回值仍是布尔值。Reasoning 旧配置迁移仅取默认模板；System Prompt 旧配置确需按内容匹配时才逐项读取并释放正文。无效 JSON 被跳过，并以纯文本告警说明类别和数量；暂态读取故障作为错误返回，不记为永久无效条目。

## 正文应用后生成，/preset 等待选择完成

八类原生选择处理器在取得完整正文后运行原本的应用逻辑。生成入口和普通命令等待正文及运行参数写入；`PresetManager.selectPreset()`、聊天绑定选择和 `/preset` 还等待原生预设通知事件完成。通知事件中由正则授权引起的聊天重载和自动快速回复不会反过来等待父选择，避免循环等待。

快速连续选择会取消旧选择的正文请求；迟到结果不修改数组或运行参数。当前选择加载失败时，后续生成和命令不会使用半份预设；重新成功选择预设后可继续。

## 扩展使用异步接口读取非当前预设

按需模式下，数组中未加载项是带 `__tavernSprintPreset` 的目录声明，不是可用的预设正文。当前命名正文保持驻留，柏宝箱 1.2.0 的同步回退读取、当前扩展字段及直接缓存更新路径已适配。其他扩展如果读取任意未加载预设，应改为：

```js
const manager = getPresetManager('openai');
const preset = await manager.getCompletionPresetByNameAsync('My preset');
const field = await manager.readPresetExtensionFieldAsync({
    name: 'My preset',
    path: 'my_extension',
});
```

格式化提示词时，`TextCompletionService.constructPrompt()` 和 `ConnectionManagerRequestService.constructPrompt()` 保持同步返回值。按名称读取尚未加载的 Instruct 模板或连接配置时，使用对应的 `constructPromptAsync()`；原生 `processRequest()` 会先等待完整模板和模型预设，再执行格式化和请求。

`readPresetExtensionField()` 对当前预设仍同步读取当前运行设置；`writePresetExtensionField()` 仍是异步写入，并在编辑期间保留完整正文。未加载项的旧同步 getter 会明确报错，而不是返回空正文。Reasoning 提供 `getReasoningTemplateByNameAsync()` 对应入口。

## 正文驻留和账号生命周期

LRU 使用“序列化字符数 × 4”的 32 MiB 估算预算，覆盖正文及比较基线；这不是浏览器 heap 的硬上限。当前选中、正在应用/编辑以及未保存的正文不会因预算被丢弃。其他干净正文可以恢复成目录声明，下次读取取得新正文。首次确认脏修改后，普通读取不再反复序列化该正文；成功保存会更新比较基线并恢复回收检查。第三方直接把修改还原到原值时，也保留正文直到下一次成功保存。

柏宝箱保存快照后再 `Object.assign` 原生缓存的行为，由原生成功保存钩子登记预期基线。它不会把未包含在保存快照中的其他修改误判为已保存。

账号切换或页面离开会关闭运行时、取消请求，并阻止旧账号的迟到正文、选择和保存响应提交到新状态。异步格式化、请求、迁移和扩展字段访问会在等待后复查发起操作的同一运行时；即使正文刚兑现就切换账号，也不输出旧正文、提交旧参数或发送请求。关闭后的异步入口要求刷新页面，不会静默恢复旧缓存。

## 集成与测试

- `activatePresetCatalog(data, options)` 在原生八类 `load*` 前运行；仅接受轻设置响应标记 `data.tavernSprintLazyPresets`。
- `disposePresetCatalog()` 释放当前运行时。
- `installPresetCatalogPatches()`、`presetCatalogPatchStatus()`、`removePresetCatalogPatches()` 安装、核验和精确撤销原生消费者补丁。
- `PRESET_CATALOG_PATCH_FILES` 是能力缓存需要监视的完整文件清单；安装包须包含 `server/preset-catalog-records.json`。

运行预设按需模式测试：

```sh
node --test tests/preset-catalog-client.test.js \
  tests/preset-catalog-integration.test.js \
  tests/preset-catalog-patch.test.js \
  tests/preset-native-consumers.test.js \
  tests/preset-custom-request.test.js
```

测试执行从 SillyTavern 1.19.1 和柏宝箱 1.2.0 提取的实际消费者，覆盖八类选择、异步事件完成、当前参数保留、旧配置迁移、非当前扩展字段编辑、账号关闭及完整 8 MiB 预设导出。服务端索引→共享分页客户端→预设运行时的整链测试同时覆盖有效项和坏 JSON。

完整 SillyTavern 1.19.1 源码以压缩 fixture 提供，用于补丁回归。测试使用 `node --input-type=module --check` 检查各模块语法，确保临时目录中的 `.js` 按 ES 模块解析。
