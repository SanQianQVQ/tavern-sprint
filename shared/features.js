export const FEATURES = {
    mvuPreload: { label: 'MVU 框架资源预热', description: '识别酒馆助手中启用的 MagVarUpdate 脚本，以低优先级准备实际框架地址，复用浏览器 HTTP 缓存；聊天变量始终实时读取。', server: false, providers: ['tavern', 'native'], default: 'native' },
    worldCache: { label: '世界书本地缓存', description: '把用过的世界书保存在当前浏览器；生成和编辑前批量确认版本，未改正文不再重复下载。', server: true, providers: ['tavern', 'native'], default: 'native' },
    presetCache: { label: '预设本地缓存', description: '按需模式下复用已确认版本的预设正文，减少刷新后的重复下载；只缓存实际使用的内容。', server: true, providers: ['tavern', 'native'], default: 'native' },
    assetCache: { label: '通用扩展资源缓存', description: '缓存扩展的 JavaScript、CSS 和媒体资源；先核实版本清单，同一页面保持代码版本一致。', server: true, providers: ['tavern', 'native'], default: 'native' },
    silencePreload: { label: 'Silence 音频加速', description: '提前准备 Silence 的静音音频，使用压缩传输和本地缓存，保留播放及 Range 请求行为。', server: true, providers: ['tavern', 'native'], default: 'native' },
    littleWhiteBoxPreload: { label: '小白X 资源预加载', description: '利用小白X构建清单提前准备所需资源，不提前执行扩展代码。', server: true, providers: ['tavern', 'native'], default: 'native' },
    externalAssetCache: { label: '外部静态资源缓存', description: '缓存允许跨域读取且声明 public、immutable 的版本化静态资源；其他外链保留浏览器原生验证。', server: true, providers: ['tavern', 'native'], default: 'native' },
    presetMemoryCleanup: { label: '预设列表资源回收', description: '清理柏宝箱切换预设后遗留的拖拽列表引用，不影响当前列表与正在进行的拖拽。', server: false, providers: ['tavern', 'native'], default: 'tavern' },
    startupParallel: { label: '启动模板并发预取', description: '并发下载启动所需模板，仍按酒馆原有顺序渲染和初始化；不改变扩展执行顺序。', server: true, providers: ['tavern', 'native'], default: 'tavern' },
    presetLazy: { label: '预设正文按需加载', description: '启动只读取目录和当前命名预设；选择、生成及导出前补全正文。旧同步扩展未适配时请选择酒馆默认，保留完整集合。', server: true, providers: ['tavern', 'native'], default: 'native' },
    quickReplyLazy: { label: '快速回复正文按需加载', description: '按钮和自动执行条件使用目录；执行、编辑及跨集合引用时补全正文。旧同步扩展未适配时请选择酒馆默认。', server: true, providers: ['tavern', 'native'], default: 'native' },
    worldNames: { label: '世界书名称精简读取', description: '刷新名称列表时只列文件名，不再次读取全部设置、预设与快速回复。', server: true, providers: ['tavern', 'native'], default: 'native' },
    characterCatalog: { label: '角色索引与按需读取（原生 shallow 契约）', description: '首次后台解析全部卡片并保存进度，当前角色与群成员优先；目录完整后自动初始化扩展。完整角色正文仍按需读取；依赖同步完整正文的插件请选择酒馆默认。', server: true, providers: ['tavern', 'baibaoku', 'native'], default: 'native' },
    chatIndex: { label: '聊天列表索引', description: '缓存聊天行位置，只读取首末行生成列表摘要；全文搜索保持原生扫描。', server: true, providers: ['tavern', 'native'], default: 'native' },
    settingsStreaming: { label: '设置与预设分项传输', description: '完整兼容模式逐项传输设置、预设和快速回复，仍保留完整正文；启用对应按需模式后改为读取目录和所需正文。', server: true, providers: ['tavern', 'baibaoku', 'native'], default: 'native' },
    characterStreaming: { label: '角色列表分帧读取', description: '逐张读取完整角色，保留原生字段与列表行为；首次安装需重启服务器。', server: true, providers: ['tavern', 'native'], default: 'native' },
    corePreload: { label: '核心模块预加载', description: '提前下载核心静态依赖，执行仍交给酒馆。', server: true, providers: ['tavern', 'native'], default: 'tavern' },
    extensionPreload: { label: '扩展模块预加载', description: '提前下载已启用扩展的入口与静态依赖。', server: true, providers: ['tavern', 'native'], default: 'tavern' },
    quickReplyRead: { label: '快速回复精简读取', description: '只读取快速回复预设，避免再次下载整份设置。', server: true, providers: ['tavern', 'baibaoku', 'native'], default: 'tavern' },
    readCoalescing: { label: '重复世界书读取合并', description: '合并同时进行的相同读取，不保存过期响应。', server: false, providers: ['tavern', 'native'], default: 'tavern' },
    saveQueue: { label: '设置保存队列', description: '按调用顺序提交设置，保留每次保存与真实结果。', server: false, providers: ['tavern', 'baibaoku', 'native'], default: 'native' },
    lazyAvatars: { label: '列表头像按需加载', description: '屏外头像延后下载，保留完整角色和 Persona 列表。', server: false, providers: ['tavern', 'baibaixiang', 'native'], default: 'tavern' },
    chatRendering: { label: '屏外消息绘制优化', description: '保留完整 DOM，仅减少屏外布局和绘制。', server: false, providers: ['tavern', 'baibaixiang', 'native'], default: 'tavern' },
    parallelBackgrounds: { label: '背景资料并发读取', description: '并行读取背景与文件夹，元数据等待背景索引生成后读取。', server: false, providers: ['tavern', 'native'], default: 'tavern' },
};
export function defaultProviders() {
    return Object.fromEntries(Object.entries(FEATURES).map(([key, feature]) => [key, feature.default]));
}
