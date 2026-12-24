# Changfeng ACK Server

Changfeng 使用 Baidi Server 接收内网 Edge 推送并向业务系统提供直播集成。ACK 清单位于 [`server/deploy/ack/ingress.yaml`](../../server/deploy/ack/ingress.yaml)。服务使用现有 Nginx Ingress 和 ClusterIP，不创建独立公网负载均衡。

公网地址为 `https://changfeng.space365.cc/webrtsp`。推流控制地址为 `wss://changfeng.space365.cc/webrtsp/api/push/streams/control`。媒体由 Edge 使用 HTTPS PUT 上传。Ingress 对上传关闭请求缓冲并允许长连接。

部署、节点登记、凭据管理和 Changfeng API 使用方式见[双服务部署](Deployment.md)、[推流协议](../integration/PushProtocol.md)、[API 文档](../integration/API.md)和[播放集成](../integration/Playback.md)。
