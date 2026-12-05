# CDN 管理

在「缓存管理 → CDN 连接与公共资源」选择 Cloudflare、阿里云、EdgeOne 或自定义供应商。只有管理员可以修改全局配置、保存或删除凭据、查询站点及清除边缘缓存。选择供应商本身不会公开任何资源。

配置、连接凭据和清除资源使用独立分组与操作按钮，切换分组不会提交或清空尚未保存的内容。

## 先授权公共文件，再启用缓存

1. 填写 HTTPS 站点来源，例如 `https://tavern.example`，不含末尾 `/`、路径、端口或查询参数。
2. 每行填写一个确定可对所有访问者公开的静态文件路径，例如 `/script.js`。不接受通配符、URL 编码或查询参数；文件必须真实位于酒馆 `public` 目录中，符号链接和用户扩展回退文件不适用。
3. 设置边缘有效期：1 分钟至 30 天。无版本的入口建议短有效期；长有效期应配合内容版本 URL 和更新后清除。
4. 确认这些文件可公开共享缓存，然后启用。首次安装或升级凭据保护入口后需要重启酒馆；保护入口生效前不能录入新凭据。

只对匹配来源 Host 的 GET / HEAD 设置 `Cache-Control: public, max-age=0, s-maxage=…`、`CDN-Cache-Control` 与 `X-TavernSprint-CDN` 标志。Authorization、Range、Set-Cookie、身份相关 Vary、私有响应和带查询参数的请求不启用共享缓存。带 Basic Auth 凭据的源站响应不会被提升为公共缓存；这类站点优先使用浏览器本地缓存，已有边缘规则仍需单独检查。

**不要把世界书、聊天、角色卡、预设、设置或账户数据公开缓存。** `/api/`、HTML、Webpack 的 `/lib.js` 和动态 `/css/user.css` 不在可授权范围。CDN 控制台规则可能覆盖源站头；不要配置整站强制缓存。停用本插件的 CDN 策略只影响后续源站响应，已有边缘副本仍需清除或等待过期。[Cloudflare 缓存控制说明](https://developers.cloudflare.com/cache/concepts/cache-control/)

## Cloudflare 查询与清除

填入目标站点的 Zone ID。推荐使用仅限此 Zone、具有 **Cache Purge** 权限的 API Token；Global API Key 也可使用，但必须同时填写账户邮箱，且权限更宽。凭据保存成功后输入框清空，之后只能替换或删除，不能查看。[Cloudflare 清除接口与认证](https://developers.cloudflare.com/api/resources/cache/methods/purge/)

「连接凭据 → 验证连接」是可选操作，需要相应 Zone 读取权限；查询被拒绝不代表只有 Cache Purge 权限的 Token 不能清除。清除无需先查询，每次只提交已保存白名单中的 1–30 个路径。成功表示 CDN 接受了请求，不代表已核实每个边缘节点完成失效。此功能不支持整站清除、自定义缓存键、标签或请求头变体清除。

阿里云、EdgeOne 和自定义供应商可使用通用缓存头与供应商标志；当前没有这些供应商的账户 API 集成，清除须在相应控制台完成。

## 凭据备份与恢复

凭据采用 AES-256-GCM 认证加密，随机 256 位服务端密钥与密文分开保存：

- `DATA_ROOT/tavern-sprint-cdn.json`：配置与密文，文件权限 `0600`。
- `DATA_ROOT/_secrets/tavern-sprint-cdn.key`：独立密钥，目录权限 `0700`、文件权限 `0600`。

备份时将两者分开保护；不要放进公开目录、Git 或前端备份。只有密文而丢失密钥时无法解密，插件不会自动生成替代密钥。恢复匹配备份并重启；若放弃旧凭据，可先删除已保存凭据再重新填写。若密钥文件本身损坏，停止酒馆后移走该损坏文件，再启动并录入新凭据。服务器管理员或取得进程权限的攻击者仍能访问运行时密钥。

bcrypt 是不可逆密码哈希，不能保存后续调用 API 所需的秘密。AES-256 为对称加密提供较大的量子攻击安全余量，但这不等于浏览器、TLS、服务器和 CDN 的整条链路已经实现后量子安全。[OWASP 密钥与加密存储](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html)、[NIST 后量子 FAQ](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs)
