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

# 推流协议 v2

Edge 优先连接 `/api/push/streams/control/v2`。认证请求头沿用 v1。Cloud 未提供 v2 时，Edge 仅在明确收到 404 后回退到 v1。认证失败不会降级。

## 权限清单

Edge 发送 `sources.v2` 分批完整清单。单批最多 64 项，每次清单使用 UUID `revision` 和从 0 开始的 `part`，最后一批将 `final` 设为 `true`。源元素包含 `enabled`、`live`、`playback`、`playbackVersion`、`camera` 和 `media` 字段。`live` 和 `playback` 独立控制直播与录像回放。

## 录像控制消息

Cloud 发送 `recordings.list` 查询文件，发送 `recordings.read` 请求指定文件和 Range。Edge 返回 `recordings.listed`、`recordings.opened` 或 `recordings.error`。Cloud 收到 `recordings.opened` 后发送 `recordings.accept`，Edge 才开始回传文件块。

Edge 通过配置的 Cloud 地址向 `/api/push/recordings/{requestId}/{offset}` PUT 文件块。每块最多 1 MiB，上传凭据绑定节点连接、Token、文件和允许的下一偏移。Cloud 逐块写入浏览器响应后才确认下一块。重复、越界、迟到和撤权块都会被拒绝。

播放器持续使用文件时发送 `recordings.keep`，切换或结束时发送 `recordings.release`。Edge 维护文件占用，自动清理跳过正在使用的文件。
