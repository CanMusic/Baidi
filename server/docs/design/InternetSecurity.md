# 公网部署安全要点

公网入口使用 HTTPS。Edge 使用本地管理员账号，Server 使用 Changfeng TOTP 和七天独立会话。Server 通过节点密钥认证 Edge 的 WSS 控制连接，并为每个媒体上传任务签发独立上传令牌。Changfeng 应用使用 client credentials 获取播放 API 令牌。

- Server API 使用 HTTPS Bearer Token。浏览器管理端使用安全 Cookie 和 CSRF 校验。
- 当部署前缀为 `/webrtsp` 时，会话 Cookie 的路径为 `/webrtsp/`。访问 `/webrtsp` 时，Server 先跳转到 `/webrtsp/` 并保留查询参数，再校验会话。会话有效时，刷新首页无需重新输入验证码。
- Edge 的 HTTP/HTTPS 上传配置允许按部署选择。HTTPS 默认校验证书。忽略证书错误是显式设置，降低了发送端对接收方身份的确认能力。
- HLS 播放列表、初始化段和媒体分片都要求播放授权和播放器 ID。结束会话后撤销播放权限。
- Edge 与 Server 间控制和媒体传输使用不同凭据。任务结束或撤销后，上传令牌失效。
- Server 限制单流与全局媒体缓存大小。生产环境还需由代理限制入口速率和连接数，并监控容器内存。
- 管理入口应限制为受信网络或运维代理。节点令牌和应用密钥只在创建时安全交付，不写入公开文档或浏览器代码。

具体请求、令牌、会话状态与部署配置见 [推流协议](../integration/PushProtocol.md)、[API 文档](../integration/API.md) 和 [双服务部署](Deployment.md)。
