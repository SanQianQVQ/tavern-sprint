# 大文本宏兼容修复

服务器插件启动或运行 `node tools/prepare-startup.js /absolute/path/to/SillyTavern` 时，会检查并适配 SillyTavern 1.19.1 的两个前端宏处理点。安装完成后刷新页面即可使用，无需为这项修复再次重启服务器。

- `MacroLexer.js`：纯文本 token 使用 `indexOf('{{', offset)` 查找下一宏边界并切片，避免重复正则在多 MiB 文本上触发 `RangeError`。保留同步返回、token 边界、UTF-16 偏移与行列信息。
- `MacroEngine.js`：旧式 `{{trim}}` 后处理先定位标记，再扫描两侧 LF／CRLF；保留大小写不敏感行为、孤立 CR 和 Unicode 行分隔符。

这是一项兼容修复，没有提供者开关。`/api/plugins/tavern-sprint/status` 与 `/config` 的顶层 `macroText` 返回检查结果；只有两个片段都完整安装且源码匹配时，`supported` 才为 `true`。不兼容时仅此修复不可用，其他优化继续独立检查。源码被外部修改后，状态会重新检查。

准备记录为酒馆根目录的 `.tavern-sprint-macro-text-patch.json`。安装前验证两个目标，使用保留权限的原子写入；中断后的部分安装可以重新运行准备工具。卸载工具只还原自己的精确片段，保留其他修改；片段被改动时停止并要求人工检查。

## 回归验证

```sh
npm ci --ignore-scripts
node --test tests/macro-text-patch.test.js
```

测试将完整的原版 Lexer、Parser、Engine fixture 复制到临时目录，对接真实 Chevrotain 11.2.0。覆盖 2021 组 token／CST／错误与 UTF-16 位置对照、5008 组 trim 对照，以及完整 8 MiB 大文本和换行串。宏参数中的逐字符 `Unknown` token 内存开销属于另一条处理路径，不在本修复范围内。

实际浏览器也已完成 8 MiB 角色自动 token 统计及总计核对、完整 MacroEngine 的 LF／CRLF 与 trim 处理，未出现原有栈溢出。[数值与完整内容检查](startup-memory.md#大文本宏保持功能替换耗尽栈的正则)
