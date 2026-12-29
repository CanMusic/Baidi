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

开发或本机联调时，分别构建 `baidi-edge:1.1.0` 和 `baidi-server:1.1.0`，然后在各自部署目录运行 Compose。Edge 默认管理端口为 8080，对外 RTSP 分发为 TCP 8554，WebRTC 媒体为 TCP/UDP 8555，录像与 MP4 文件分别保存在 `data/recordfiles/` 和 `data/media/`。Server 默认管理端口为 8080。生产环境请分别限制管理入口和持久化目录权限。Edge 使用 `AUTH_ENCRYPTION_KEY`。Server 管理入口由反向代理提供 HTTPS，使用 Changfeng 的 TOTP。Compose 只读挂载宿主用户的 `~/.config/totp/secret`。运行用户 UID 1000 须能读取该文件。缺失、不可读或格式错误时启动失败。

从 Server 工程目录运行以下构建命令。排除开发数据、依赖、密钥和证书。两端默认占用相同的宿主机管理端口。同机联调使用[独立验收配置](../../tests/README.md)。

```sh
docker build -f ../edge/deploy/Dockerfile -t baidi-edge:1.1.0 ../edge
docker build -f deploy/Dockerfile -t baidi-server:1.1.0 .
```

在所选的 `edge/deploy/` 或 `server/deploy/` 目录执行以下命令。Edge 首次启动时初始化管理员。Server 输入 Changfeng 验证码。

```sh
docker compose config --quiet
docker compose up -d --pull never --wait
docker compose ps
```

## 升级到 1.1.0

适用于 `webrtsp-cloud:1.0.0`、`webrtsp-edge:1.0.0` 和已拆分的 Baidi 实例。先准备与目标主机架构匹配的镜像。使用私有仓库时，在 `image` 中填写完整仓库地址并提前拉取。下列命令使用本机已有镜像。

### 备份

1. 记录原镜像标签、Compose 项目名、卷和挂载路径，保存原清单、`.env`、证书和密钥。核对两端数据目录的实际位置。换目录时将相对挂载改为原目录的绝对路径。
2. 依次在每端升级前停止该端写入。Compose 在原目录用原清单执行 `docker compose stop`。旧 Cloud 服务名为 `cloud`，新版为 `server`。备份完成后用原清单执行 `docker compose down`，保留数据卷。ACK 将旧 Deployment 缩到 0，等旧 Pod 退出，再为 PVC 创建快照。
3. 备份完整 `data/db/`，包括 SQLite 事务文件。Edge 另备份 `data/recordfiles/` 和已有的 `data/media/`。确认 Server 数据卷可写、支持硬链接，且有足够空间容纳完整数据库副本。

### 先升级 Server

- Compose 沿用原 `./data/db:/data`，参照[新版清单](../../deploy/compose.yaml)和[环境模板](../../deploy/.env.example)配置 `BAIDI_MODE=server`、TOTP 文件、原公网地址和路径前缀。旧版账号密码登录改为 Changfeng 验证码登录。保留原 Cloud 密钥供回滚使用。
- ACK 使用 `linux/amd64` 的 `baidi-server:1.1.0`。核对 `webrtsp-cloud-data` PVC 和节点上的 TOTP 文件。应用[完整清单](../../deploy/ack/ingress.yaml)，其中包含挂载、`Recreate` 策略、启动探针和回放代理配置。首次启动探针允许约 5 分钟。大库按演练耗时调整。

Compose 在新版部署目录执行以下命令。

```sh
docker compose config --quiet
docker compose up -d --pull never --wait --wait-timeout 300
docker compose logs --since 10m server
```

ACK 在 `server/` 目录执行以下命令。

```sh
kubectl apply -f deploy/ack/ingress.yaml
kubectl -n changfeng rollout status deployment/webrtsp --timeout=6m
kubectl -n changfeng logs deployment/webrtsp --since=10m
```

| `/data` 中的文件 | 启动行为 |
| --- | --- |
| 只有 `cloud.sqlite` | Server 读取已提交数据，校验副本后创建 `server.sqlite`，保留原库。成功记录 `database.migrated`。 |
| 已有 `server.sqlite` | 始终使用现有 Server 库。两库同时存在时不合并。若此前误启过空库，先停机备份并核对两库，再将确认无业务数据的空库及配套事务文件一并移出数据目录。 |
| 两库均不存在 | 正常初始化新实例。升级时若遇到空清单，先检查挂载路径。 |
| 旧库损坏、结构不符、目标库只剩事务文件或快照写入失败 | 记录 `database.migration.failed` 并停止启动。保留现场文件，修复后重启。 |

核对 `database.ready` 和 `system.ready`，版本应为 `1.1.0`。使用验证码登录，核对原节点和第三方应用。使用原应用凭据重新申请令牌，确认旧 Edge 可通过 v1 播放直播。已有应用默认仅有直播权限。

### 再逐台升级 Edge

1. 沿用原 `AUTH_ENCRYPTION_KEY`、数据库、录像目录、证书和 WebRTC 配置。按[新版清单](../../../edge/deploy/compose.yaml)增加 `./data/media:/media` 和 `8554:8556/tcp`。提前创建媒体目录并允许容器 UID 1000 写入。RTSP 默认允许匿名读取，限定可信网络访问或配置全局凭据。
2. 在 Edge 部署目录执行 `docker compose config --quiet` 和 `docker compose up -d --pull never --wait`。用 `docker compose logs --since 10m app` 核对版本和控制连接。
3. 核对原目标、节点 ID、证书设置和直播清单。检查 v2 连接和原直播。需要远程回放时，在 Edge 为目标授权对应视频源，在 Server 为第三方应用启用回放。
4. 原计划停止，滚动录像默认关闭。按需开启滚动录像。升级前的历史文件由 Edge 本地管理。原录像并发上限继续生效，在设置中将 `Total concurrent recordings` 设为 `0` 可取消上限。

### 回滚

停止写入并另存升级后新增的数据和媒体文件。先恢复已升级的 Edge，再恢复 Cloud。还原对应版本的完整备份、密钥、清单和镜像，核对原账号、清单和直播。`cloud.sqlite` 保留迁移时的数据，后续改动写入 `server.sqlite`。再次升级前，确认挂载的是回滚后实际使用的数据库目录。

本地复验步骤见[升级兼容性测试](../../tests/README.md#升级兼容性测试)。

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

操作顺序见[升级到 1.1.0](#升级到-110)。两端使用独立的数据库和备份。健康检查通过后再开放流量。

Edge 录像盘、摄像机网络和 WebRTC 端口由内网部署负责。Server 需要持久化 SQLite，媒体缓存使用受容量限制的内存。Server 反向代理须关闭上传请求缓冲，并允许 WebSocket 长连接和 HLS GET 请求。回放代理关闭响应缓冲和缓存，允许 Range、HEAD 和最大 1 MiB 的文件块上传。Edge 代理按磁盘容量设置 MP4 上传上限并关闭请求缓冲。部署验收脚本见 `server/tests/acceptance/`。
