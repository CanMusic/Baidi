# Changfeng Server Ingress

Server 使用仓库中的 `server/deploy/ack/ingress.yaml`。清单包含 Server Deployment、ClusterIP Service、数据 PVC 和 Nginx Ingress。它配置 `/webrtsp` 前缀、上传请求体上限、关闭请求缓冲和长连接超时。

部署前完成以下准备：

1. 构建并推送 Server 镜像到清单使用的 ACR 地址，更新镜像标签。
2. 将清单中的 hostPath 指向部署节点上现有的 Changfeng TOTP 文件，确保 UID 1000 可读。
3. 确认 TLS 域名 `changfeng.space365.cc` 已由现有 Ingress 控制器配置。
4. 应用清单并检查 `/webrtsp/api/health` readiness。
5. 使用 Changfeng 验证码登录，在 Server 管理界面登记 Edge 节点。
6. 在内网 Edge 配置 Server 基础地址、节点 ID 和节点密钥，验证节点在线并发布一路源。
7. 按 [播放集成](../integration/Playback.md) 验证 iframe 和 HLS 播放器。

Edge 使用出站 WSS 控制连接和 HTTPS PUT 上传，因此内网侧不需要公网入站端口。公网 HTTPS 证书默认必须通过 Edge 验证。推流协议细节见 [PushProtocol.md](../integration/PushProtocol.md)。
