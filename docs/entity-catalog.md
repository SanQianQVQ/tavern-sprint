# 预设与快速回复按需实体目录

此模块为显式按需模式提供元数据目录和单实体读取。原生公开 settings、QR 接口不变。消费者必须区分描述符与完整正文，不能把未加载的字段当空值保存或执行。

## 服务端接线

```js
import { EntityCatalogRegistry } from './entity-catalog.js';
// 由服务启动代码创建；不得由普通酒馆用户写入或替换父目录。
const entities = new EntityCatalogRegistry({
    cacheRoot: serviceEntityCacheRoot, concurrency: 2,
    qrSaveId: projection.qrSaveId, projectionRevision: projection.revision,
});
const catalog = await entities.forUser(req.user, req.params.collection);
const { status, body } = await catalog.query(req.body);
res.status(status).json(body);
// 退出时 await entities.dispose()
```

`loadEntityProjectionAdapter(stRoot)`（`server/entity-projection.js`）核对原生 QR save/delete 规则，并从酒馆实际依赖加载文件名处理函数，返回 `{supported,reason,qrSaveId,revision,files}`。`files` 用于能力缓存的源码元数据监视；已加载依赖在磁盘变更时还返回 `requiresRestart`。适配不可用只关闭 QR 按需能力，其他八类仍可用。

允许的 collection：`novelai`、`openai`、`textgen`、`koboldai`、`instruct`、`context`、`sysprompt`、`reasoning`、`quickreplies`。

建议私有路由 `/catalog/entities/:collection/status`、`/query`、`/get`，沿用插件鉴权、CSRF、`private, no-store`。模块不安装路由。

- `status()` 返回 `{state,generation,progress,error,metrics,lastBuild,invalidationMode}`。状态是 `idle/building/ready/error`。首次构建读取每个实体一次；`lastBuild` 单独记录耗时、正文读取次数与字节，`metrics` 是当前实例累计计数。
- `query({limit=50,cursor=null})` 返回 `{status,body}`。`limit` 为 1–100。构建中为 202；临时构建失败为 500，下次查询可重试。200 正文为 `{generation,total,items,nextCursor,failed}`。`failed` 明确列出坏 JSON 或无法投影的 QR 集合，消费者应显示这些错误。
- 每项为 `{id,name,revision,metadata}`。`id` 是原 `.json` 文件名，重复名称保留为不同实体。前四类按原生 `localeCompare` 文件顺序，其余按原生代码点文件顺序。分页有 8 MiB 软预算，单个过大元数据不截断。
- `get({id,revision?}, {signal}?)` 返回 `{id,revision,body}`，总是读取该文件的最新正文，不缓存正文。指定旧 revision 抛出 409 `ENTITY_CHANGED`；缺文件为 404 `ENTITY_NOT_FOUND`。前四类 body 是原 JSON **字符串**，其他类是原解析值。它不迁移、不填充、不删除原字段。
- 分页变化抛出 409 `ENTITY_CATALOG_CHANGED`，消费者应丢弃未完成的目录并从第一页重新获取；不能拼接不同 generation。

`instruct` 的 metadata 另保留 `activation_regex`，缺省时不添加该字段，显式 null 原样保留。自动匹配模型时只需读取目录元数据，匹配成功后再加载对应正文。

模型的 name 来自文件名。高级模板的 name 来自正文；缺少 name 时为 null，并以 `metadata.namePresent` 明确区分。非对象但有效 JSON 仍符合原读取契约，不擅自删掉。

## QR 描述符是元数据，不是 QuickReply 对象

`metadata.version: 1` 是描述符协议版本，`sourceVersion` 才是源文件版本。set 的 name 在 item 顶层；metadata 包含 `scope`、`disableSend`、`placeBeforeInput`、`injectInput`、`color`、`onlyBorderColor`、`idIndex` 和 `qrList`。已接入原生保存投影时，`nativeSaveId` 精确对应原生 ``sanitize(`${name}.json`)`` 的目标文件名；它可能不同于目录原 id，保存后的单实体读取须使用这个身份，不能按同名条目猜测。投影 revision 改变会重建 QR 元数据。

每个 QR 描述符包含 id、icon、label、showLabel、title、preventAutoExecute、isHidden、七个 execute 标志、automationId，以及 `contextList: [{set,isChained}]`；不含 message。旧版集合的投影遵循原 loadSets 迁移，原正文仍由 get 原样返回。显式 null 与缺省值的语义保留。

正文消费者需要先加载实体：执行、编辑、序列化、导出，以及原本使用 `title || message` 的 tooltip。只读标签和自动执行条件判断无需正文。同步第三方扩展必须经过单独适配，不能将此模式视为对所有插件透明。

## 索引与失效

构造时必须传入已存在的服务专用 `cacheRoot`。生产使用 `DATA_ROOT/_cache/tavern-sprint/entities`，它及其父目录由服务管理员控制，不在任何用户 handle 的根目录中。各用户按规范化用户根路径派生的不透明目录键隔离，再分 collection。旧用户目录下的实验索引不读取、不迁移、不删除，首次使用新的服务缓存会重新构建。清单只存身份、文件版本、有效性和元数据大小；名称与 QR 描述符位于逐实体 sidecar，正文不进入索引。暖启动重新校验文件元数据，不读取未变化的正文。

新首查询完整校验目录及文件 inode/size/mtime/ctime；cursor 使用不可变排序快照、目录变化及 watch 提示、当前页读取前后版本栅栏。watch 不可用时退回完整元数据扫描，没有 TTL 一致性窗口。原子替换、删除、同大小且恢复 mtime 的写入仍可失效。坏 JSON 可持久记录；EIO 等临时错误不持久变成坏实体。

所有用户共享读取队列，默认最多两项并发和 32 个等待中的外部正文请求（`maxQueuedRequests` 可设为 0–256）。超限返回 429 `ENTITY_QUEUE_FULL`。每个目录的后台构建一次只排队一项，仍可按 FIFO 逐项推进，不受外部等待名额限制。`get` 的可选 signal 会移除已取消的等待项，也传递给实际文件读取；路由应把客户端断开连接传入该 signal。退出中止活动和等待请求、关闭 watchers，并等待任务清理完成。正文源仍位于原生用户根目录，只读并进行边界与版本检查。所有派生写入、发布和清理只发生在受信任服务缓存树；普通用户可替换的目录不参与缓存路径。运行期路径检查和 no-follow 仍保留作为附加检查；它们不是消除同权限进程对目录置换竞态的手段。部署方必须保证服务缓存树及父目录不受普通用户控制。

`status/query/get` 在首次 await 前登记完整请求生命周期。退出等待已经开始的请求完成清理，关闭后不再启动新的缓存变更，也不返回迟到的成功结果。
