# 传输压缩

在 **性能优化 → 传输压缩** 选择策略，再点 **保存设置**。上传设置只影响当前账号的保存请求；下载设置由管理员统一管理，对全站新响应生效。没有配置过的方向默认沿用酒馆原有行为。

## 上传：当前账号的保存请求

- **跟随酒馆默认**保留酒馆的原生请求压缩设置；如果原生已启用 Gzip，选择此项仍可能发送 Gzip。
- **自动（优先 Gzip）**是建议起点。也可选择 **优先 Brotli** 或 **优先 Zstd**。这只处理酒馆保存单聊、群聊和设置的 JSON 请求，不改变保存内容和权限。
- 档位按 **Gzip / Brotli / Zstd** 排列：**更快** 1 / 1 / 1，**均衡（默认）** 6 / 4 / 3，**更小** 9 / 6 / 6。选 **高级自定义** 可分别填入整数：Gzip 1–9、Brotli 0–11、Zstd 1–9。较高等级可能更省流量，但会占用更多浏览器 CPU。

优先编码不可用时尝试 Gzip；如果也不适用，就发送原请求正文。TavernSprint 仅尝试压缩 16 KiB 至 32 MiB 的原始 JSON，节省至少 1 KiB 且至少 5% 才发送压缩结果。已发出的保存请求只在服务器明确表示**尚未写入且不支持该编码**时更换编码再试；断线、超时或其他保存错误不会触发自动重发。

上传压缩需要匹配的前端、服务端和酒馆源码适配，以及支持模块 Worker 的浏览器环境；Brotli 和 Zstd 还需要 WebAssembly 与服务端对应的解码器。不满足条件时仍可走原生保存。首次安装解码入口而运行中的酒馆尚未载入它时，请按原方式重启酒馆，再刷新页面；重启前仍可尝试 Gzip。Node.js 未提供原生 Zstd 时，不会启用 Zstd。浏览器或部署策略限制 Worker、WebAssembly 或模块加载时，所选编码也可能不可用。

柏宝箱已存在时，可勾选 **接管柏宝箱的聊天上传压缩**，让 TavernSprint 处理单聊和群聊；不接管则沿用柏宝箱原设置。该选项不切换设置保存的提供方；柏宝库设置加速仍启用时，设置保存继续沿用柏宝库。

## 下载：管理员控制全站响应

- **跟随酒馆默认**：沿用 SillyTavern 原有压缩中间件。
- **关闭源站压缩**：关闭此部署的响应压缩入口和 TavernSprint 静态资源接口的压缩。不改动反向代理或 CDN 的压缩规则。
- **自动协商 Brotli / Gzip**：根据客户端声明协商编码，初始等级为 Brotli 4、Gzip 6。
- **自动 · 静态资源优先 Zstd**：在自动协商基础上，为符合条件的静态资源尝试 Zstd，初始等级为 6。只有 Node.js 提供原生 Zstd 时才可启用。
- **仅 Gzip**：本策略只用 Gzip 压缩响应；客户端不接受时不压缩。

下载同样使用 Gzip 1–9、Brotli 0–11、Zstd 1–9 的整数等级，等级只影响使用相应编码的模式。建议从默认值开始。动态 JSON 每次都要压缩，最高等级通常不适合实时请求。自动与仅 Gzip 模式保留原生阈值、`Vary: Accept-Encoding` 和 `no-transform`；跳过 SSE、Range/206 和已编码的响应。Silence 的静音音频仍可走单独的收益型 Gzip 压缩。

下载 Zstd 只用于 TavernSprint 静态资源读取接口提供的公开 JavaScript、CSS、HTML 和 SVG。比如，启用「通用扩展资源缓存」后，受支持的公开脚本和样式才可能走这条路径；浏览器须明确接受 Zstd，且压缩值得采用。普通页面导航、动态 JSON、私有扩展文件、媒体、Webpack 生成的 `/lib.js` 和动态 `/css/user.css` 不走这条 Zstd 路径，仍按各自的原有方式加载或使用自动协商。小文件或客户端不接受首选编码时，没有 `Content-Encoding` 是正常的。

反向代理或 Cloudflare 可以独立重新编码。若要全链路关闭压缩，还需调整相应的代理或 CDN 规则。安装入口与恢复原生行为见[维护指南](maintenance.md)，资源范围见[本地缓存与 CDN](cache-and-cdn.md)。

首次一键开启常规优化时，符合条件且尚未配置的账号会采用 **上传 Gzip 6**；只有管理员才能为尚未配置的全站下载启用 **自动协商 Brotli / Gzip**。已有传输策略保持原设置。

## 原生基线与等级实验

下面是先前 1.19.1 基线的测量，说明为什么默认仍保留 Brotli 4 / gzip 6，而不是一律提高等级。

SillyTavern 1.19.1 已启用响应压缩。浏览器基线测量中 `/script.js`、`/lib.js` 的响应为 `Content-Encoding: br`，同时具有 `Cache-Control: public, max-age=0`、`Vary: Origin, Accept-Encoding` 和弱 ETag。不能把“开启 gzip”当作新增优化。

- 三份静态文件的离线 Brotli 4 合计 740,564 B，Brotli 6 为 665,210 B，减少 75,354 B（10.18%）；压缩 CPU 中位数之和从 14.828 ms 增至 34.986 ms。预压缩把这项工作移到产物构建时，不能直接宣称页面因此快相同毫秒数。
- **真实 HTTP 基线三份静态文件合计 725,901 B**，与 Brotli 6 产物相比，预压缩文件减少 60,691 B（8.36%）；在 10 Mbps 下，纯传输模型约省 48.55 ms。全缓冲区压缩与实际流式 HTTP 压缩的结果大小可能不同，本报告不混用两种基线。
- Brotli 8 比 6 再省 8,492 B，但三份静态压缩 CPU 中位数之和增至 56.382 ms；目前优先选择 6，不为更高等级增加构建成本。
- gzip 9 相比 6，三份静态仅省 2,308 B（0.31%），压缩 CPU 中位数之和从 29.470 ms 增至 47.919 ms，没有充分理由改变 gzip 默认。
- 动态 JSON 不支持统一升档：人物列表的 Brotli 5/6/8 在 10 Mbps 串行模型中分别慢约 0.75/1.29/2.99 ms；设置响应的 Brotli 6 仅约省 0.16 ms。在 100 Mbps 下，两者 Brotli 6 都更慢。保持 Brotli 4，避免把极小字节收益换成每次请求额外 CPU。

这些数值比较压缩成本与字节数，未测试静态预压缩服务的端到端效果。

## 实际 HTTP 传输核验

SillyTavern 1.19.1 的全局压缩中间件覆盖本插件接口，不需要重复增加 gzip 层。使用同一合成内容分别请求 identity、gzip、Brotli，解码后逐字节一致；浏览器式协商实际选择 Brotli。

| 响应 | 未压缩 bytes | gzip bytes | Brotli bytes |
|---|---:|---:|---:|
| lib.js | 1,947,206 | 596,856 | 578,218 |
| 合成扩展依赖 | 504,109 | 84,270 | 84,070 |
| 设置按需流 | 97,954 | 14,812 | 13,330 |
| 8 MiB 预设接口 | 8,499,272 | 1,364,693 | 1,297,937 |
| 8 MiB 快速回复接口 | 8,440,615 | 1,365,036 | 1,291,207 |

`text/x-ndjson` 流也已压缩。默认阈值为 1,024 bytes，小入口和小模板不压缩是正常行为；已经压缩的媒体及要求及时刷新的流式输出需按内容类型判断，不能用“每条请求都有 gzip”作为性能目标。

## 方法与输入

2026-12-02，在 Apple M5 / macOS arm64、Node v22.23.2、zlib 1.3.1-e00f703、Brotli 1.1.0 上运行。所有压缩操作串行执行。

每份输入比较 gzip 1/4/6/9、Brotli 4/5/6/8。每种方法一次未计入的预热，之后三次测量；每轮轮换方法顺序。记录进程 CPU 时间和单调时钟耗时，解压后逐字节比较原始 Buffer。120 次实测及 40 次预热的解压均完全一致，不使用摘要代替内容检查。

真实静态文件来自同一 1.19.1 沙盒；JSON 来自隔离沙盒的真实 `/api/settings/get` 与 `/api/characters/all` 响应，不是磁盘 `settings.json` 的替代品。大规模合成数据包括 1,000 角色、200 模型预设和 100 快速回复预设，无生产账号内容。合成内容重复度较高，JSON 压缩率不能外推到实际用户数据。

| 输入 | 未压缩字节 | 来源 |
|---|---:|---|
| script | 497,669 | `public/script.js` |
| libraries | 1,947,206 | 实际 webpack 产物 `output/lib.js` |
| stylesheet | 144,457 | `public/style.css` |
| settings | 2,091,113 | 大型合成沙盒 `/api/settings/get` |
| characters | 3,053,393 | 大型合成沙盒 `/api/characters/all` |

基线压缩版本为 `compression 1.8.1`：阈值 1,024 B、gzip 默认等级约 6、Brotli quality 4。普通静态文件目前会重新验证缓存；不能在原 URL 不变时直接添加长期 `immutable`。

## 复现

工具只读取输入，并输出指标；不会把源文件正文写进结果。先准备独立沙盒的 API 响应，再在没有其他性能采样的窗口运行：

```sh
node tools/benchmark-compression.mjs \
  --asset script=/path/to/SillyTavern/public/script.js \
  --asset libraries=/path/to/SillyTavern/data/_webpack/REV/output/lib.js \
  --asset stylesheet=/path/to/SillyTavern/public/style.css \
  --json settings=/path/to/synthetic-settings-response.json \
  --json characters=/path/to/synthetic-characters-response.json \
  --runs 3 \
  --output work/compression-results.json
```

结果 JSON 保留每一次 CPU、Wall、解压时间、字节数与一致性结果，以及 10/100 Mbps 两个模型；增加 `--runs` 可扩大样本。不要拿生产私有设置作为公开复现实验输入。

## 静态预压缩的适用边界

部署侧自行使用静态预压缩时，应只处理公共静态 JS/CSS，并维持原 URL、模块身份、权限和 `Accept-Encoding` 协商；gzip 与 identity 客户端必须仍能访问。压缩文件应随源文件更新失效，失效时返回当前原文件。保留 `Vary` 和缓存验证器，避免双重压缩；私有动态 JSON 不适合共享产物缓存。

评估部署效果时，比较原生 Brotli 4 流式响应与预压缩文件的实际 HTTP 字节、TTFB、服务端 CPU、冷／暖 `APP_READY`，并检查源文件更新和停用后的响应。离线压缩率不能替代这些端到端指标。
