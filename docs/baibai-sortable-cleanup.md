# 柏宝箱（BBTools）预设列表的资源回收

在「界面与内存」中将「预设列表资源回收」选择为 TavernSprint，保存并刷新后，会回收柏宝箱（BBTools）已移出页面、但仍留在 Sortable 注册表中的预设列表。当前页面上的拖拽、分组和编辑功能仍由柏宝箱（BBTools）负责。

兼容层只观察静态 `#completion_prompt_manager` 容器的节点移除，检查顶层预设列表、组内列表及预设全局库列表。它通过 Vue 组件暴露的 Sortable 构造器调用 `get(element)`，验证原始实例、`destroy` / `option` 接口及精确分组名 `bai-bai-preset-prompts` 或 `bai-bai-global-library` 后才回收。重插页面的节点、上游已销毁的实例和接口不匹配的列表均跳过。同一 Sortable 库有选中或正在拖动的条目时，整批回收推迟到拖拽结束事件后的任务，避免破坏其他列表的拖拽状态。

“运行详情”的 `runtime.metrics` 包含：

- `baibaiSortableCleanupStatus`：`observing` 为观察中，`unavailable` 为未找到容器或浏览器接口，`disposed` 为已关闭。面板只在检测到柏宝箱及对应容器后启用观察。
- `baibaiSortablesDestroyed`：本次运行成功回收的实例数。统计不保存旧 DOM 引用。

关闭运行环境会停止观察、撤销事件与待执行任务、释放待处理节点；不会销毁仍连接在页面上的列表。关闭后不会补处理此前遗留的 detached DOM；检验修复效果应从刷新后的新页面开始。

## 回归与实际页面验收

0.1.1 已在真实 BBTools 页面完成下列交互与内存检查：两轮返回原预设后的 DOM／监听器不再增长，当前列表的排序、编辑和保存重开正常；正则拖拽期间延迟清理也已实际验证。[数值与结果](startup-memory.md#柏宝箱旧预设列表)

自动回归使用固定 `sortablejs@1.14.0` 的真实实例和 jsdom，覆盖顶层、嵌套及全局库列表、重插、上游销毁、接口拒绝、实际鼠标拖拽期间的延后回收、关闭和运行环境接线：

```sh
node --test tests/baibai-sortable-cleanup.test.js tests/runtime-dom.test.js tests/runtime-transport.test.js
```

复现实际 BBTools 页面验收：

1. 刷新页面，确认统计为 `observing`，建立一次强制 GC 后的 DOM、监听器和堆基线。
2. 连续两轮在 8 MiB 预设与普通预设间往返，每轮等待渲染结束再强制 GC。确认回收计数增长，旧预设及全局库列表不再被 Sortable 全局数组保留；同时记录 DOM、监听器和堆变化。
3. 在当前预设内完成顶层排序、组内排序、跨组移动；锁定后确认不能拖动。确认全局库列表的排序及分组移动仍正常，再完成编辑、复制、删除和保存后刷新，核对内容及顺序。
4. 保持一个正则列表的真实拖拽操作，同时触发预设旧列表卸载；拖拽过程中旧实例仍存在，松开或取消后才回收，正则拖拽结果正常。

BBTools 的 `vue-draggable-next` 2.3.0 包装层使用 Sortable 1.14.0；其挂载创建实例而未对称销毁，是本兼容层针对的资源生命周期缺口。未来上游增加销毁后，本层会自然跳过已回收实例。
