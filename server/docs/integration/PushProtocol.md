# 推流协议 v1

Edge 只需配置 Server 基础地址、节点 ID 和节点密钥。保留地址中的路径前缀。例如，基础地址为 `https://changfeng.space365.cc/webrtsp` 时，控制地址为 `wss://changfeng.space365.cc/webrtsp/api/push/streams/control`。可信网络可使用 HTTP 和 WS。公网使用 HTTPS 和 WSS，默认校验证书。HTTP 会明文传输凭据和视频。忽略证书错误时无法可靠确认接收方身份。

## 控制连接

Edge 主动连接 `/api/push/streams/control`，握手请求头为 `X-WebRTSP-Node` 和 `X-WebRTSP-Token`。使用 WebSocket 原生 Ping/Pong 心跳。每条文本消息包含一个 JSON 对象。媒体数据单独上传。

| 方向 | 消息 | 字段 |
| --- | --- | --- |
| Edge 发出 | sources | sources 为完整数组，元素含 id（本地 Token）、name |
| Server 发出 | start | sourceId、streamId、uploadToken |
| Server 发出 | stop | streamId |
| Edge 发出 | status | sourceId、streamId、state（running 或 error），故障时附 code |

`sourceId` 在控制连接上是本地 Token，第三方 API 使用 `cascade:<节点 UUID>:<本地 Token>`。任务标识 `streamId` 是 UUID。重连时 Edge 重新发送完整清单。Server 对仍有需求的任务重发 start，任务标识相同时 Edge 复用已有进程并回复 status。重复 stop 不产生副作用。检测到断线后最多保留 60 秒，已有流可继续分发，禁止启动新任务。超过保留期、授权撤销或无人观看时终止任务。

## 媒体上传

FFmpeg 向同一基础地址下的 `/api/push/streams/{streamId}/{file}` 发送 PUT。请求头为 `Authorization: Bearer <uploadToken>`。请求体直接使用文件字节。文件包括 `init.mp4`、数字序号命名的 `.m4s` 分片和 `index.m3u8`。采用 H.264 和可选 AAC，目标时长 2 秒，列表最多 6 段。先上传初始化段和分片，再发布引用它们的清单。旧任务的上传权限随任务结束失效。
