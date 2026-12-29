# 双服务部署

Baidi 由 Edge 和 Server 两个独立服务组成。Edge 部署在内网，Server 部署在可公网访问的环境。两端分别构建、配置、存储和升级。

| 服务 | 部署位置 | 职责 | 数据目录 |
| --- | --- | --- | --- |
| Edge | 摄像机可达的内网 | 本地源管理、播放、录像、第三方直播和向 Server 推流 | `edge/deploy/data/db/`、`edge/deploy/data/recordfiles/`、`edge/deploy/data/media/` |
| Server | 公网或 Changfeng ACK | 接收 Edge 上传的 HLS fMP4、节点和源管理、HLS 播放、远程录像回放和第三方 API | `server/deploy/data/db/` |

Server 不连接摄像机，不录像，也不向其他节点推流。每个 Edge 可连接多个 Server，分别配置凭据、证书验证和源权限。先升级 Server，再逐个升级 Edge。媒体格式和控制协议见 [推流协议](../integration/PushProtocol.md)。

## 本地 Compose

首次安装时，复制对应环境模板并填写本端凭据。已有实例沿用原密钥。

- Edge 使用 [`edge/deploy/compose.yaml`](../../../edge/deploy/compose.yaml) 与 [`edge/deploy/.env.example`](../../../edge/deploy/.env.example)
- Server 使用 [`server/deploy/compose.yaml`](../../deploy/compose.yaml) 与 [`server/deploy/.env.example`](../../deploy/.env.example)

开发或本机联调时，分别构建 `baidi-edge:local` 和 `baidi-server:local`，然后在各自部署目录运行 Compose。Edge 默认管理端口为 8080，对外 RTSP 分发为 TCP 8554，WebRTC 媒体为 TCP/UDP 8555，录像与 MP4 文件分别保存在 `data/recordfiles/` 和 `data/media/`。Server 默认管理端口为 8080。生产环境请分别限制管理入口和持久化目录权限。Edge 使用 `AUTH_ENCRYPTION_KEY`。Server 通过 HTTPS 提供管理界面，使用 Changfeng 的 TOTP，Compose 只读挂载宿主用户的 `~/.config/totp/secret`。运行用户 UID 1000 须能读取该文件。缺失、不可读或格式错误时启动失败。

从 Server 工程目录运行以下构建命令。排除开发数据、依赖、密钥和证书。两端默认占用相同的宿主机管理端口。同机联调使用[独立验收配置](../../tests/README.md)。

```sh
docker build -f ../edge/deploy/Dockerfile -t baidi-edge:local ../edge
docker build -f deploy/Dockerfile -t baidi-server:local .
```

在所选的 `edge/deploy/` 或 `server/deploy/` 目录执行以下命令。Edge 首次启动时初始化管理员。Server 输入 Changfeng 验证码。

```sh
docker compose config --quiet
docker compose up -d --pull never --wait
docker compose ps
```

## 运行日志

服务端以 JSON 输出到标准输出或标准错误。Compose 使用 Docker 的 `json-file` 驱动，设置 `max-size=20m` 和 `max-file=5`。每个容器最多保留约 100 MB 日志。轮转由 Docker 管理。应用无需额外的日志目录。已有容器需重建才能使用新的轮转配置。ACK 的容器日志由集群管理。

在本端部署目录执行以下命令。第一条跟踪最近 15 分钟的运行状态。第二条在最近一小时内检索推流失败。第三条检查容器实际使用的日志驱动和轮转参数。

```sh
docker compose logs --since 15m --follow
docker compose logs --since 1h --no-log-prefix | grep '"event":"push.failed"'
docker inspect --format '{{json .HostConfig.LogConfig}}' "$(docker compose ps -q)"
```

默认级别为 `info`。需要调整时，在本端 `.env` 写入 `LOG_LEVEL=debug` 等设置，再执行 `docker compose up -d --pull never --wait`。排查结束后删除临时设置并重新执行启动命令。

| 等级 | 适用情况 |
| --- | --- |
| `fatal` | 服务无法继续运行 |
| `error` | 操作失败、未预期异常或进程异常退出 |
| `warn` | 可恢复的故障、授权失败、慢请求 |
| `info` | 启动与停止、业务操作、状态变化和恢复 |
| `debug` | 单次重试和诊断细节 |
| `trace` | 高频协议和执行细节 |

日志使用 `time`、`level`、`service`、`module`、`event` 和 `message`。时间为 Unix 毫秒。脚本匹配英文事件标识。中文描述用于人工排查。

- 启动时先检查 `database.ready` 和 `system.ready`。后者包含版本和监听端口。启动失败时搜索 `startup.failed`。
- 请求失败时，按 `requestId` 关联响应和 `http.failed`。结合路由模板、错误码及脱敏后的文件名、行号和列号定位异常。脚本和子进程不得输出密码、密钥、认证令牌、完整会话凭据或带凭据的 RTSP 地址。
- 在 Edge 中，按 `sourceId` 关联 `stream.created`、`stream.updated` 和 `stream.deleted`。删除事件不记录 RTSP 地址或认证令牌。
- 第三方申请令牌、查询视频源或操作直播会话时，授权失败记录 `integrations.denied`，其他客户端错误记录 `integrations.failed`。服务端错误由 HTTP 错误处理器记录。管理端预览和 HLS 分片不计入这组事件。
- 两端分别按 HTTP 方法和路由模板汇总第三方接口故障。连续相同的 4xx 状态每五分钟汇总一次。状态码变化时立即记录。下一次 2xx 响应产生 `integrations.recovered` 并清除计数。恢复事件表示该接口已有成功请求，不代表每个调用方都已恢复。
- 推流异常时，按 `nodeId`、`sourceId` 或 `streamId` 检索 `push.auth.denied`、`push.disconnected` 和 `push.failed`。恢复后检查 `push.manifest` 和 `push.receiving`。录像异常时按 `recordingId` 和 `attemptId` 查找故障，同时检查 `recording.disk.low`。
- 对持续重试的同类故障，首次失败立即记录。后续失败达到五分钟间隔时汇总累计重试次数。原因变化时立即记录。恢复时记录 `durationMs` 和 `retries`，再清除计数。计数只在本次进程内有效。
- 正常请求、心跳、分片和周期检查默认不逐条输出。推流模块已报告的离线故障不会在每次 HLS 轮询时重复告警。管理页控制台仅保留必要警告和错误。业务审计独立保存。

## Changfeng ACK

Server ACK 清单位于 [`server/deploy/ack/ingress.yaml`](../../deploy/ack/ingress.yaml)。当前清单使用 `changfeng` 命名空间、Server 镜像、20 GiB 数据 PVC 和现有 Nginx Ingress。Ingress 对外路径为 `/webrtsp`，公网基础地址为 `https://changfeng.space365.cc/webrtsp`。

发布前将镜像推送到清单指定的 ACR 地址，并确认节点上现有的 TOTP 文件路径与清单的 hostPath 一致。登录后，在 Server 管理界面创建节点并安全保存节点 ID 和节点密钥。Server API 与 Changfeng 接入流程见 [API 文档](../integration/API.md) 和 [播放集成](../integration/Playback.md)。

## Edge 到 Server 推流

Edge 使用 Server 基础地址、节点 ID 和节点密钥建立出站 WebSocket 控制连接。Changfeng 地址生成的控制 URL 为 `wss://changfeng.space365.cc/webrtsp/api/push/streams/control/v2`。公网使用 HTTPS/WSS。HTTPS 默认验证服务端证书。只有在受控环境排查证书问题时，才开启忽略证书错误选项。

管理界面的「推流管理」用于选择需要发布的本地源。Server 根据观看需求启动 Edge 侧 FFmpeg 原生 HLS PUT 上传。上传内容使用 H.264 和可选 AAC 的 fMP4 分片，不额外转码 H.264 视频。详细消息、鉴权和文件格式见 [推流协议](../integration/PushProtocol.md)。

## 运维与回滚

升级前分别备份 Edge 与 Server 的数据库。Edge 还要备份录像目录。保留两端环境变量和原镜像标签。先确认新镜像能独立启动并通过健康检查，再开放流量。回滚时恢复对应服务的旧镜像和数据备份。Edge 和 Server 的数据库不共享，也不复制账号或配置。

Edge 录像盘、摄像机网络和 WebRTC 端口由内网部署负责。Server 需要持久化 SQLite，媒体缓存使用受容量限制的内存。Server 反向代理须关闭上传请求缓冲，并允许 WebSocket 长连接和 HLS GET 请求。回放代理关闭响应缓冲和缓存，允许 Range、HEAD 和最大 1 MiB 的文件块上传。Edge 代理按磁盘容量设置 MP4 上传上限并关闭请求缓冲。部署验收脚本见 `server/tests/acceptance/`。
