# 压缩实验：保留动态默认，优先验证静态预压缩

## 结论

**不修改全局实时压缩默认。下一项值得验证的是公共静态资源预压缩 Brotli 6，gzip 回退保留 6。**

SillyTavern 1.19.1 已启用响应压缩。本次真实浏览器基线 `/script.js`、`/lib.js` 的响应为 `Content-Encoding: br`，同时具有 `Cache-Control: public, max-age=0`、`Vary: Origin, Accept-Encoding` 和弱 ETag。不能把“开启 gzip”当作新增优化。

- 三份静态文件的离线 Brotli 4 合计 740,564 B，Brotli 6 为 665,210 B，减少 75,354 B（10.18%）；压缩 CPU 中位数之和从 14.828 ms 增至 34.986 ms。预压缩把这项工作移到产物构建时，不能直接宣称页面因此快相同毫秒数。
- **真实 HTTP 基线三份静态文件合计 725,901 B**，与 Brotli 6 产物相比，候选节省实际为 60,691 B（8.36%）；在 10 Mbps 下，纯传输模型约省 48.55 ms。全缓冲区压缩与实际流式 HTTP 压缩的结果大小可能不同，本报告不混用两种基线。
- Brotli 8 比 6 再省 8,492 B，但三份静态压缩 CPU 中位数之和增至 56.382 ms；目前优先选择 6，不为更高等级增加构建成本。
- gzip 9 相比 6，三份静态仅省 2,308 B（0.31%），压缩 CPU 中位数之和从 29.470 ms 增至 47.919 ms，没有充分理由改变 gzip 默认。
- 动态 JSON 不支持统一升档：人物列表的 Brotli 5/6/8 在 10 Mbps 串行模型中分别慢约 0.75/1.29/2.99 ms；设置响应的 Brotli 6 仅约省 0.16 ms。在 100 Mbps 下，两者 Brotli 6 都更慢。保持 Brotli 4，避免把极小字节收益换成每次请求额外 CPU。

这些结果选择下一步实验，不代表已经安装预压缩服务或测得端到端收益。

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

## 静态预压缩候选的实施边界

若继续实施，只处理公共静态 JS/CSS，并维持原 URL、模块身份、权限和 `Accept-Encoding` 协商；gzip 与 identity 客户端必须仍能访问。产物需要随源文件更新失效，失效时返回当前原文件而不是旧压缩内容。保留 `Vary`、合适的缓存验证器，避免双重压缩；私有动态 JSON 不进入共享产物缓存。

验证应比较当前原生 Brotli 4 流式响应与候选预压缩文件的实际 HTTP 字节、TTFB、服务端 CPU、冷/暖 APP_READY，并检查更新与撤销。只有实际请求链证明收益后，才把它列为默认能力。
