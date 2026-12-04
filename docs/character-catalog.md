# 角色索引与按需读取

在 TavernSprint 设置中显式选择「角色索引与按需读取（原生 shallow 契约）」后，启动只收集原生浅层角色目录。选择角色时，酒馆原有 `unshallowCharacter` / `/api/characters/get` 读取完整角色。全局 `performance.lazyLoadCharacters` 配置和原公开 `/api/characters/all` 返回契约不改变。

此项默认使用酒馆原生读取。依赖启动时同步访问所有完整角色字段的插件，应保持原生选项；索引模式没有把缺少的正文伪装成完整卡。设置与预设分帧、角色分帧是独立的完整兼容通道，默认关闭，不代表按需读取。

## 与柏宝库选择读取方

安装可切换角色加速的柏宝库后，此项可选 TavernSprint、柏宝库或「酒馆默认（不接管）」。TavernSprint 使用上述浅层目录；柏宝库继续使用自己的角色读取实现，不代表采用 TavernSprint 的按需契约。「酒馆默认」只撤销 TavernSprint 的选择，不修改柏宝库现有开关。

保存 TavernSprint 选择时，只将柏宝库 `characterListAccelerationEnabled` 设为 `false`；选择柏宝库则设为 `true`。交接通过其 `/api/plugins/baibaoku/v1/fast-config` 保存，核对返回值后调用实际 Early Bridge 的 `setCharacterListAccelerationEnabled()`，再检查当前页面的开关。设置加速、主题和其他功能不随角色选择改变。退出页面或成功切换账号后，本次配置提交即失效；晚到的回包不会继续切换当前页面开关、提交后续配置或报告保存成功。

已有的 TavernSprint 角色目录或角色分帧选择，也会在启动首次角色读取前完成这一交接。接口不可用、保存被拒绝或开关未确认时，角色读取明确报错，不会静默改读全量角色。有效计划已选择 TavernSprint 后，目录、构建状态或角色分帧端点返回 404/503 也保持明确失败；只有计划本身不可用、未安装服务器插件或选择原生时才保留原生入口。修复接口或在设置中调整读取方后刷新重试。柏宝库角色读取与 TavernSprint 角色分帧不能同时选择；角色目录与分帧均选择 TavernSprint 时，目录优先。

## 准备与首次构建

停服后运行 `node tools/prepare-startup.js /absolute/path/to/SillyTavern`，再正常启动服务。在线安装源码适配后，服务器已经载入的模块不会自动获得新导出，需要重启。能力状态检查实际载入的 fresh reader 与直接消费者，而不是仅检查源码标记。

首次请求索引会逐张读取 PNG，构建完整的原生 `toShallow` 摘要，返回 HTTP 202 和 `{state:'building',progress:{done,total,failed}}`。这是一次实际的全目录构建成本。浏览器等待索引完成后逐页收集摘要，完成前不提交空目录。坏卡按原生无名称卡过滤规则排除，并在状态的 `errors` 中报告文件名和错误码。

索引保存在服务专用 `DATA_ROOT/_cache/tavern-sprint/characters/<用户目录键>`，而非用户可改写的目录。`CharacterCatalog` 构造时必须传入已存在、由管理员控制的 `cacheRoot`；目录键按规范化用户根路径隔离。旧实验索引不迁移，首次切换需要重新构建。索引内容为：小型清单保存文件名、版本、排序字段；每张卡的完整浅层摘要单独保存，包括完整 `creator_notes` 和 `tags`，不截断正文。摘要文件名使用原文件名的 SHA-256 作固定长度索引键，支持长文件名，不用于完整性校验。

每次新查询核对文件名及 `dev/ino/size/mtimeNs/ctimeNs` 元数据，后续页复用同一查询的排序快照，未变 PNG 不读正文。文件监听提供提前失效提示；监听不可用时降级为完整元数据扫描，状态显示 `full-scan`。每页读取摘要前后仍核对对应卡版本。新增、删除、原子替换、同大小且恢复 mtime 的编辑都会失效对应条目；游标版本变化返回 409，客户端最多从第一页重新收集一次。

索引 schema 或影响摘要含义的原生转换、解析及依赖变化会重建；单纯复制源码或改变 mtime 不会。当前清单 schema 为 2，旧实验索引需重建一次。写入采用同目录临时文件及原子替换；每次索引读写检查用户目录边界及符号链接，不只在初始化时检查。临时 I/O 错误允许重试，不会永久记成坏卡。

## 私有 API

全部位于 `/api/plugins/tavern-sprint`，沿用酒馆登录、CSRF 和用户目录，响应 `Cache-Control: private, no-store`。关闭该功能或能力不可用时返回 503；原公开端点保持独立。

- `GET /catalog/characters/status`：状态、构建进度、generation、坏卡列表。
- `POST /catalog/characters/query`：`{limit:50,cursor:null,sort:{field:'id',direction:'asc'},search:{mode:'name',text:''},filters:{fav:null}}`。
- 成功页：`{generation,total,items:[{id,revision,summary}],nextCursor,failed}`；`id` 是 avatar 文件名，`generation`、`revision` 均为字符串。
- `POST /catalog/characters/get`：`{id:'Avatar.png'}`，返回 `{revision,character}`，只读这一张完整卡，无需先建完目录。
- `POST /catalog/characters/search`：`{query, tags:[{id,names}]}`，按宿主的 Fuse 字段、权重及选项搜索完整正文，返回 `{generation,query,items:[{id,score}]}`。标签使用当前页面实际名称，保留尚未保存的标签修改。

页大小为 1–100，正常页摘要目标上限 8 MiB；单条完整摘要超过该值时仍完整返回，不能以截断改变字段语义。游标绑定筛选、排序、页大小及 generation，版本失效返回 `409 {code:'CATALOG_CHANGED'}`。名称查询去除音调符号并忽略大小写，不等同原生全文 fuzzy 搜索。排序支持 id、name、date_added、create_date、date_last_chat、chat_size、data_size；id 使用文件名代码点序，稳定身份不依赖数组下标。

聊天大小和最后聊天时间直接读取原聊天目录元数据，避免因聊天追加使 PNG 正文重读。需要按聊天统计排序时会统计匹配目录；不读取聊天正文。

## 原生功能如何读取完整卡

主角色列表、群候选与成员列表的模糊搜索先等待服务端正文搜索，再使用原生筛选和排序。浏览器只收到匹配 ID 与分数，不为搜索装载所有完整卡。输入改变会取消旧查询，旧结果不会覆盖新查询。正文搜索仍需遍历全部候选正文；目录分页本身不能把全文搜索变成仅搜当前页。

`/char-get` 和角色转 Persona 在读取正文字段前等待原生 `unshallowCharacter()`，再按 avatar 找回更新对象。这些补全不改变酒馆默认读取模式。第三方同步遍历全部完整卡的接口仍需逐个适配，不能由这些原生调用点的修复推断所有插件都支持浅卡。

## 验证范围

单测覆盖构建进度、页游标、跨实例 warm 0 PNG reader 调用、文件编辑/改名/删除、长文件名、用户隔离、符号链接逃逸、坏卡与损坏摘要、适配升级、读取中变化及精确安装/撤销。另用 1.19.1 原生函数对 3 张实际 PNG 做了浅层及完整卡各 3 次逐字段等价对照，重建实例后的目录读取为 0 次 PNG reader 调用。

完整摘要仍可能很大，浏览器为保持现有列表与插件接口会收集整个浅层目录；内存需求仍随目录规模增长。大库内存、第三方组合与交互测量见[性能实测](benchmarks.md)和[兼容说明](compatibility.md)。
