# Baidi Edge API

本文描述内网 Edge 的管理、播放、录像和第三方直播接口。Server 的 Changfeng 接口见[集成 API](integration/API.md)。旧级联接口已随双服务拆分移除，Edge 到 Server 的推流协议见[PushProtocol.md](integration/PushProtocol.md)。

REST、播放页面和 WebSocket 使用同一个 HTTP 或 HTTPS 源。以下路径以服务根路径为基准。除无正文响应外，REST 请求和响应使用 JSON。

## 身份认证

管理接口、录像文件和管理播放器 WebSocket 使用管理员会话。浏览器使用 HttpOnly、SameSite=Strict Cookie。管理接口的状态变更请求校验 Origin，并在需要会话时校验 `X-CSRF-Token`。首次初始化和登录校验 Origin。第三方直播使用应用凭据。子路径部署时，在下列路径前加 `WEBRTSP_BASE_PATH`。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/health` | 返回进程健康状态。 |
| `GET /api/auth/status` | 返回 `initialized` 和 `bootstrapAvailable`。会话有效时也返回 `user` 和 `csrfToken`。 |
| `POST /api/auth/bootstrap` | 提交 `username` 和 `password` 创建首个管理员。返回 `201`、`user` 和 `csrfToken`，同时设置会话 Cookie。 |
| `POST /api/auth/login` | 提交 `username` 和 `password` 登录。返回 `user` 和 `csrfToken`，同时设置会话 Cookie。 |
| `POST /api/auth/logout` | 撤销当前会话。 |
| `GET /api/auth/users`、`POST /api/auth/users` | 查询或创建管理员账号。 |
| `PATCH /api/auth/users/:id` | 启用或停用账号。停用后撤销该账号的会话。 |
| `POST /api/auth/users/:id/reset` | 重置其他管理员的密码并撤销会话。 |
| `GET /api/auth/audit?limit=100` | 查询最近安全审计事件，单次最多 500 条。记录保留 180 天。 |

新账号密码须为 12 至 1024 个 UTF-8 字节。账号或密码错误返回 `401 LOGIN_FAILED`。字段格式无效返回 `400 INVALID_INPUT`。15 分钟内，已登记账号第 3 次失败时冻结 15 分钟，后续冻结延长到 30 分钟、60 分钟。请求来源在 15 分钟内第 20 次失败时冻结 15 分钟。触发冻结的当次请求及冻结期间的请求均返回 `423 LOGIN_LOCKED`。会话有效期为 12 小时。

重置密码同时清除该账号的登录失败记录和冻结等级。请求来源的冻结独立计算。并发提交首次初始化时，创建首个管理员的请求返回 `201`。其余有效请求返回 `409 BOOTSTRAP_CLOSED`。

## 视频源

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/streams` | 查询本机视频源。服务先按在线、离线、未知、停用分组。各组按收藏优先、名称升序排列，再按页返回 `items`、`total`、`page`、`pageSize`。默认每页 20 条。 |
| `GET /api/streams/config/export` | 导出可迁移的 RTSP 源配置，跳过 MP4 和删除中的源，返回 `{version: 1, streams}`。 |
| `POST /api/streams` | 创建视频源。 |
| `GET /api/streams/:token` | 查询视频源。 |
| `PUT /api/streams/:token` | 更新视频源。只传需要修改的字段。 |
| `GET /api/streams/:token/deletion` | 返回当前源的 `createdAt`、确认值 `confirmation`、关联文件数 `count` 和总字节数 `sizeBytes`。 |
| `DELETE /api/streams/:token` | 提交本次预览的 `{"confirmation":"…"}`。确认缺失或过期返回 `409`。清理完成返回 `204`，此时可以重用 Token。 |
| `POST /api/streams/:token/test` | 对 RTSP 源执行一次连接测试。可选传入 `rtspUrl` 或 `transport`，测试编辑中的地址。 |
| `GET /api/streams/:token/status` | 查询状态与当时可获取的媒体信息。执行查询不会开始拉流。 |
| `GET /api/system/status` | 查询管理状态、宿主机指标、录像盘容量和软件版本。 |

导出条目包含 `token`、`name`、`rtspUrl`、`enabled`、`transport`、`pullMode` 和可选的 `rollingEnabled`。其中 `rtspUrl` 保留认证信息。管理端在校验 JSON 格式后逐条调用创建接口。重复 Token 返回 `409 TOKEN_EXISTS`，其他条目继续处理。

使用 `q` 搜索本地源的名称、Token 和 RTSP 地址。使用 `favorite` 筛选收藏状态。启用、拉流和录像状态参数 `enabled`、`state`、`recordingState` 用于本地源。使用 `page` 和 `pageSize` 分页。

列表项包含 `connected`、`playable` 和 `favorite` 等状态字段。视频源 ID 为本机源 Token。

向 `PUT /api/streams/:token` 单独提交布尔字段 `favorite` 即可更新共享收藏。响应返回更新后的 `favorite`。

创建示例。将地址替换为实际 RTSP 视频源。

```json
{
  "token": "CAM01",
  "name": "北门摄像头",
  "rtspUrl": "rtsp://viewer:example-password@camera.example.test:554/live",
  "enabled": true,
  "transport": "tcp",
  "pullMode": "on-demand"
}
```

`token` 由 1 至 64 个字母、数字、下划线或连字符组成，在创建后固定。更新启用状态时传入 `{"enabled":false}`。更新时可省略 `rtspUrl` 以保留原地址。视频源资源返回完整的 RTSP 地址，包括认证信息和查询参数。创建时，`enabled` 默认为 `true`，`transport` 默认为 `tcp`。

资源字段包括 `token`、`name`、`rtspUrl`、`enabled`、`transport`、`pullMode`、`createdAt`、`updatedAt` 和 `status`。时间为 ISO 8601 字符串。

`pullMode` 取值为 `on-demand` 或 `always`。按需拉流在有播放、录像或连接测试时打开上游。常拉流在源启用期间保持上游连接。创建时省略该字段会使用 `on-demand`。旧数据迁移后也使用 `on-demand`。只更新拉流方式时，已有播放和录像会话继续运行。

`status` 包含 `state`、`clients`、`videoCodec`、`audioCodec`、`width` 和 `height`。状态取值为 `disabled`、`idle`、`pulling`、`unavailable`。媒体值不可用时返回 `null`。连接测试返回 `ok`、`message` 和可获取的媒体信息。RTSP 连接测试与浏览器实际播放分别验证。

视频源的引擎状态数据格式异常时，该源显示为 `unavailable`，其他源仍可查询。连接测试最多接受 4 项在途请求。超出上限时返回 `200` 且 `ok` 为 `false`，提示稍后重试。

系统状态保留 `uptimeSeconds`、`totalStreams`、`activeStreams`、`clients`、`recordingCount`、`cpuPercent`、`memoryBytes`、`engineOnline` 和 `publicUrl`。顶层的运行时间、CPU 和常驻内存仍取自管理进程。Dashboard 使用以下新增数据。

| 对象 | 字段和口径 |
| --- | --- |
| `runtime` | `sampledAt` 为 Unix 毫秒。`cpuPercent` 为管理进程的 CPU 使用率，单个逻辑核心满载为 100%。`memoryBytes` 为管理进程常驻内存。 |
| `runtime.network` | `uploadMbps` 为容器所有非回环网卡的发送速率。`downloadMbps` 为接收速率。 |
| `recordingDisk` | `totalBytes`、`usedBytes`、`availableBytes` 和 `minimumFreeBytes`。不可供服务使用的文件系统保留块不计入可用空间。可用空间小于或等于录像阈值时，`lowSpace` 为 `true`。 |
| `software` | `appVersion` 为 Baidi 构建版本或本地应用包版本。`engineVersion` 为 go2rtc 实际报告的版本。 |

服务每 3 秒采样。CPU 和网卡速率需两次有效采样。首轮采样时，`runtime.cpuPercent` 和网卡速率为 `null`，顶层 `cpuPercent` 使用兼容值 0。直接运行管理进程时，`runtime.network` 为 `null`。启用容器采集后，没有流量时速率返回 0。无法读取录像文件系统时，`recordingDisk` 为 `null`。错误正文为 `{"error":{"code":"…","message":"…"}}`。

管理服务返回 HTTP `500` 时附带 `X-Request-Id`。可用此值在服务日志中查找对应请求。

视频源列表及详情的 `recordingCount` 包含该源全部有效会话。`manualRecordingId` 为有效手动会话的 ID，无手动会话时为 `null`。系统状态的 `recordingCount` 只统计正在写入媒体的会话。录像会话可使源进入拉流状态，`clients` 只统计浏览器实时播放客户端。

列表查询可组合 `enabled`、`state` 与 `recordingState`。省略字段可取消对应筛选。`enabled` 可取 `true` 或 `false`。`state` 可取 `disabled`、`idle`、`pulling` 或 `unavailable`，也可用 `not-pulling` 匹配未拉流的全部状态。`recordingState` 可取 `idle`、`pending` 或 `recording`，也可用 `not-recording` 匹配 `idle` 和 `pending`。`pending` 表示存在会话，且当前没有会话写入媒体。服务先筛选，再计算分页和总数。

## 设备发现

扫描由 Baidi 服务端发起。`startIp` 和 `endIp` 指定包含首尾的 IPv4 地址范围，范围须完全落在一个 RFC 1918 私有地址段内，且起始地址不能大于结束地址。兼容旧请求字段 `cidr`，此时扫描整个 CIDR 地址段。扫描开始时跳过已登记 RTSP 地址中的 IPv4 主机。比较时只使用 IP，端口、码流路径和启用状态不影响结果。`port` 指定 ONVIF 端口，省略时探测 HTTP 80 和 HTTPS 443。`rtspPort` 指定 RTSP 端口，省略时探测 554 和 8554。

| 方法和路径 | 请求正文 | 成功结果 |
| --- | --- | --- |
| `POST /api/onvif/scans` | `startIp`、`endIp`、可选 `port` 和 `rtspPort`。兼容旧字段 `cidr` | `202`，扫描状态 |
| `GET /api/onvif/scans/:scanId` | 无 | `200`，扫描状态 |
| `DELETE /api/onvif/scans/:scanId` | 无 | `204`，取消任务并释放结果 |
| `POST /api/onvif/scans/:scanId/profiles` | `deviceId`、可选 `credentials` | `200`，`requiresAuth`、`profiles` |
| `POST /api/onvif/scans/:scanId/auto-preview` | `deviceId` | `200`，默认凭据认证结果及主码流预览 |
| `POST /api/onvif/scans/:scanId/verify` | `deviceId`、`transport`、`profileId` 或 `rtspUrl` 二选一、可选 `rtspCredentials` | `200`，`verificationId`、建议 `name` 和 `token`、`rtspAddress`、`previewJpeg`、`verifiedRtspPorts` |
| `POST /api/onvif/scans/:scanId/streams` | `verificationId`、`token`、`name`、`enabled`、`pullMode` | `201`，视频源 |

- 扫描状态包含 `id`、`status`、`completed`、`total`、`currentHost` 和 `devices`。`status` 为 `running` 或 `completed`。`currentHost` 是仍在探测的地址中最早开始扫描的 IPv4 地址。没有正在探测的地址时返回 `null`。跳过的 IP 计入进度。查询结果时，过滤当前已有视频源的 IP。
- 运行中的任务从启动时起计 30 秒空闲期限。每次 `GET /api/onvif/scans/:scanId` 读取运行进度时重新计时。到期取消任务并释放结果。任务完成后从完成时起另保留 10 分钟，查询已完成任务时不续期。
- 每个 IP 对应一条设备记录，字段为 `id`、`host`、`port`、`name`、`status`、`rtspPorts` 和 `verifiedRtspPorts`。设备的 `port` 为 ONVIF 端口。ONVIF 响应标记为 `confirmed`，ONVIF 协议认证错误标记为 `auth-required`。仅发现 RTSP 服务时，`port` 和 `name` 为 `null`，`status` 为 `not-detected`。`rtspPorts` 包含响应匿名探测的端口。`verifiedRtspPorts` 包含本次会话中成功取帧的端口。
- `credentials` 和 `rtspCredentials` 包含 `username` 和 `password`。读取码流需要认证且请求未提供凭据时，接口返回 `requiresAuth: true`。码流包含 `id`、`name`、`encoding`、`width`、`height` 和 `addedToken`。设备名称或码流字段不可用时返回 `null`。`addedToken` 有值时指向已有视频源。
- `auto-preview` 先尝试匿名读取。需要认证时依次尝试 `admin/admin`、`admin/shgbit1234`、`admin/password` 和 `admin/Admin123`。均失败时返回 `requiresAuth: true`。成功时返回使用主码流取得的预览和保存标识。该接口不返回或记录密码。
- `transport` 为 `tcp` 或 `udp`。使用 `profileId` 且省略 `rtspCredentials` 时，沿用读取码流时提交的账号。直接填写的 `rtspUrl` 须使用 `rtsp://` 及所选设备的 IP 和已探测端口。账号和密码通过 `rtspCredentials` 提交。
- `rtspAddress` 省略 URL 中的用户信息。`previewJpeg` 为 JPEG 的 Base64 编码。响应禁止缓存。`verificationId` 绑定已验证的地址和传输方式。变更连接配置后，重新验证再保存。
- 错误包含 `ONVIF_AUTH_FAILED`、`ONVIF_RTSP_AUTH_FAILED`、`ONVIF_TIMEOUT`、`ONVIF_NO_VIDEO`、`ONVIF_DUPLICATE` 和 `ONVIF_VERIFICATION_REQUIRED`，沿用 `{ error: { code, message } }` 格式。

## 系统设置

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/settings` | 返回当前 `values` 和内置 `defaults`。 |
| `PATCH /api/settings` | 更新提交的字段。校验失败时返回 `400`，整批更新不生效。成功时返回设置快照。 |
| `POST /api/settings/reset` | 恢复并保存所有内置默认值。返回设置快照。 |

设置字段为 `publicUrl`、`timeZone`、`segmentSeconds`、`minFreeBytes`、`perSourceLimit`、`totalLimit` 和 `retentionDays`。`publicUrl` 接受 HTTP 或 HTTPS 源地址，也可用 `null` 清除。`timeZone` 接受 IANA 时区名称。其余字段为整数。`minFreeBytes` 和 `totalLimit` 最小为 0。新实例的 `totalLimit` 默认值为 0，表示全局不限路数。升级保留已保存的上限。`retentionDays` 范围为 1 至 36500 天，默认 1 天。`segmentSeconds` 只控制手动录像分段。手动分段秒数和单源路数最小为 1。

`publicUrl` 用于生成对外播放链接。管理端的反向代理认证地址由部署变量 `PUBLIC_URL` 配置。系统首次创建设置记录时，可以用部署地址初始化 `publicUrl`。

## 录像管理

以下路径相对于 `/api/recordings`。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /sessions?token=CAM01` | 返回有效会话的 `items`。可省略 `token`。 |
| `POST /sessions` | 提交 `{"token":"CAM01"}` 开始手动录像。返回 `201`。该源已有有效手动会话时返回 `409 MANUAL_RECORDING_EXISTS`。达到并发上限时返回 `409 RECORDING_CAPACITY`。源已禁用时返回 `403`。 |
| `POST /sessions/:id/stop` | 停止一路录像。停止滚动会话时同时关闭该源的滚动开关。返回 `204`。 |
| `PUT /rolling` | 提交 `{"tokens":["CAM01","CAM02"],"enabled":true}`。一次最多选择 1000 路。全部通过校验后一起保存。 |
| `POST /files/:id/hold` | 首次传空对象，随后用返回的 `owner` 每 30 秒续期，保护使用中的文件。 |
| `DELETE /holds/:owner` | 释放本地回放占用。 |
| `GET /files?q=&token=CAM01&kind=manual&from=2026-01-02T03:00:00Z&to=2026-01-02T04:00:00Z&page=1&pageSize=20` | 按显示名称、源名称或 Token 搜索。可组合视频源、录像类型及时间范围。返回 `items`、`total`、`page` 和 `pageSize`。 |
| `PATCH /files/:id` | 提交 `{"name":"早班录像"}` 修改显示名称。返回更新后的文件。 |
| `DELETE /files/:id` | 删除录像文件及索引。返回 `204`。 |
| `GET /files/:id/content`、`HEAD /files/:id/content` | 以 `video/mp4` 提供文件。加 `?download=true` 下载。支持单个字节范围，有效范围返回 `206`，无效范围返回 `416`。 |

会话包含 `id`、`token`、`sourceName`、`createdAt`、`kind`、`status` 和可选的 `reason`。`kind` 为 `manual` 或 `rolling`。`status` 为 `starting`、`recording`、`waiting`、`retrying` 或 `paused`。

会话和滚动开关变更的成功响应表示目标状态已写入 SQLite。服务会尝试立即调度。调度失败时，已保存的操作仍返回成功，由周期调度继续处理。使用会话状态确认实际录像进度。

每个视频源可新建一路有效手动会话。连接中、等待、重试和暂停的手动会话也占用该源的手动录像名额。滚动录像和手动录像可以并行，受单源与全服务录像路数限制。升级前已启动的手动会话仍可在会话列表中逐路停止。

滚动录像以 1800 秒为目标，按关键帧切分。时间轴只使用已完成的滚动片段。自动清理按片段结束时间计算保留期。手动文件、历史文件和使用中的文件不参与自动清理。

文件包含 `id`、`token`、`sourceName`、`name`、`kind`、`createdAt`、`endedAt`、`durationSeconds` 和 `sizeBytes`。新增文件带有 `linked: true`。升级前的文件可能带有 `scheduled` 或未识别的类型。删除源时清理新版关联文件和录制尾段，保留升级前历史文件。

修改名称时，名称须为有效的 Unicode 字符。下载历史文件时，服务将名称中的无效字符转换为替换字符后写入下载头。

当 `ffprobe` 无法确认片段有效性时，服务保留文件并重试索引。各路录像独立索引，同一录像任务按录制顺序处理。断流后，首个有效续录文件带有 `gapBefore`。`gapBefore.startedAt` 是断流前最后一个有效片段的结束时间。`gapBefore.endedAt` 是续录片段的开始时间。两者均为 UTC ISO 8601 时间。

使用 `history=true` 只查历史文件，使用 `history=false` 只查新版关联文件。省略时查询两类文件。`kind` 可选 `manual`、`rolling` 或 `scheduled`。使用 `date=YYYY-MM-DD` 按 Edge 时区查询整日，响应包含 `from`、`to`、`timeZone`。

省略 `date` 时可通过 `from` 和 `to` 指定时间范围。时间使用带秒和时区的 ISO 8601 格式，可带毫秒。两者同时存在时，`from` 必须早于 `to`。服务返回在 `to` 之前开始且在 `from` 之后结束的片段。服务先筛选，再分页。

## 媒体源和推流目标

列表返回 `sourceType`、`cameraState`、`rtspClients` 和 `rollingEnabled`。可按 `cameraState` 筛选 `online`、`offline`、`unknown` 或 `disabled`。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/streams/:token/distribution` | 返回无凭据的 RTSP 地址和外部客户端。管理员复制完整地址时传 `credentials=true`。 |
| `GET /api/streams/:token/camera-history` | 返回近 7 天的离线区间。 |
| `GET /api/settings/rtsp`、`PUT /api/settings/rtsp` | 读取或更新全局 `host`、`username` 和 `password`。读取时省略密码。同时清空两项凭据可恢复匿名拉流。 |
| `POST /api/streams/mp4` | 上传原始 MP4 字节。查询参数为 `token`、`name`、`enabled`、`pullMode` 和 `rollingEnabled`。 |
| `PUT /api/streams/:token/mp4` | 替换 MP4 文件。校验通过后切换，保留 Token 和分发地址。 |
| `GET /api/push/targets`、`POST /api/push/targets` | 列出或创建 Cloud 目标。创建时传 `name`、`url`、`nodeId`、`token`、`enabled` 和 `ignoreCertificateErrors`。 |
| `PUT /api/push/targets/:id`、`DELETE /api/push/targets/:id` | 更新或移除一个目标。更换地址或节点后重新提交密钥。 |
| `GET /api/push/targets/:id/exports`、`PUT /api/push/targets/:id/exports` | 读取或替换授权清单。保存时提交读取的 `version` 和 `sources` 数组。每项包含 `token`、`live`、`playback`。省略某源即撤销该源的全部授权。 |

MP4 上传须提供 `Content-Type: video/mp4` 和 `Content-Length`。服务按可用空间接收字节并直接写入临时文件。缺少有效长度返回 `411`，已有导入任务返回 `409`，媒体无效返回 `422`，可用空间不足返回 `507`。普通 JSON 请求仍受原大小限制。

## 第三方直播

管理员在「第三方应用」中创建应用。创建和轮换时显示一次 `client_secret`。停用、删除或轮换应用密钥会立即撤销该应用的令牌和播放会话。

| 方法和路径 | 认证和用途 |
| --- | --- |
| `POST /api/live/token` | 使用 HTTP Basic 发送 `client_id:client_secret`。正文使用 `application/x-www-form-urlencoded`，内容为 `grant_type=client_credentials`。返回 `access_token`、`token_type: Bearer` 和 `expires_in: 300`。 |
| `GET /api/live/sources` | 使用 Bearer 令牌。返回启用源的 `items`，每项包含 `id`、`name` 和 `available`。本地源的 `available` 表示已观察到有效媒体。按需源尚未拉流时可为 `false`，仍可申请会话。 |
| `POST /api/live/sessions` | 使用 Bearer 令牌。JSON 正文包含 `sourceId` 和可选的 `mode`，取值为 `rtc`（默认）或 `mse`。返回 `201` 和 `id`、`url`、`expiresAt`。 |
| `POST /api/live/sessions/:id/keepalive` | 使用同一应用的 Bearer 令牌。返回更新后的 `expiresAt`。 |
| `DELETE /api/live/sessions/:id` | 使用同一应用的 Bearer 令牌。立即结束播放，返回 `204`。 |

第三方 WebRTC 会话使用应用镜像内带媒体连接清理补丁的 go2rtc。引擎未报告该能力时，申请 WebRTC 会话返回 `503 ENGINE_PEER_CLEANUP_UNAVAILABLE`。 [部署说明](design/Deployment.md)

应用后端持有密钥与 Bearer 令牌，并每 30 秒续期。续期时可使用同一应用的新令牌。时间戳 `expiresAt` 使用 Unix 毫秒。超过 90 秒未续期时，服务关闭媒体连接。用户退出第三方系统时，应用后端结束会话。Baidi 重启后，应用后端重新取令牌和播放 URL。

将响应中的 `url` 直接用于新窗口或 iframe 的 `src`。HTTPS 宿主页使用 HTTPS 播放地址。每条 URL 绑定一路流和一种播放方式。首个播放器占用会话后，其他播放器无法凭复制的 URL 接管。会话有效时，原页面断网后可在 90 秒内续播。停止播放会结束该会话。页面关闭时，播放器尝试通知服务器。通知未送达时，服务通过保活超时或断线恢复窗口回收会话。

## 管理员独立播放页面

已登录管理员可用 `/rtc.html?token=CAM01&autoplay=true` 或 `/mse.html?token=CAM01&autoplay=true` 打开独立播放页面。`autoplay=true` 请求静音自动播放。

## WebRTC WebSocket

连接 `/api/play/:token/rtc`。连接中传输 JSON 文本消息。媒体通过客户端可达的 ICE Candidate 建立的 WebRTC 连接传输。

| 方向 | `type` | `value` |
| --- | --- | --- |
| 客户端发出 | `webrtc/offer` | SDP offer 字符串。 |
| 服务端发出 | `webrtc/answer` | SDP answer 字符串。 |
| 双向 | `webrtc/candidate` | ICE candidate 字符串。 |

客户端使用只接收的音视频 transceiver。若先收到服务端 candidate，先排队，应用远端 SDP 后再加入。保持 WebSocket 打开，用于接收 ICE 和播放结束通知。

## MSE WebSocket

连接 `/api/play/:token/mse`。设置 `binaryType = 'arraybuffer'`。根据 `MediaSource.isTypeSupported()` 或 `ManagedMediaSource.isTypeSupported()` 选择客户端支持的编码，并按如下格式提交。

```json
{"type":"mse","value":"avc1.640029,mp4a.40.2"}
```

服务端先返回 `{"type":"mse","value":"<MIME 类型>"}`。之后的二进制消息包含 fMP4 初始化片段和媒体分片。用返回的 MIME 创建 `SourceBuffer`。顺序提交分片，并在 `updateend` 后提交下一段。停止时关闭 WebSocket，清空缓存，释放媒体源和对象 URL。

两种接口均可能返回 `type=error` 的文本消息。`value=UNSUPPORTED_CODEC` 表示源和浏览器没有共同可用的编码，应提示编码不兼容。关闭码 `4001` 表示当前播放已撤销，例如禁用、删除或修改了源地址。客户端收到后须停止播放、关闭对等连接并释放播放器资源。断网后可按退避重试重新建立会话。

```js
import { playVideo } from './playback.js'

const video = document.querySelector('video')
video.controls = true
const stop = playVideo(video, window.location.origin, 'CAM01', 'rtc')
window.addEventListener('pagehide', stop, { once: true })
```

管理员同源页面可使用该模块，并按页面生命周期调用 `stop`。切换视频源或播放协议前，先停止当前会话。第三方应用使用直播接口返回的播放 URL。

管理独立播放器遇到可重试的播放失败时，会补查 `GET /api/streams/:token`。收到 `401 AUTHENTICATION_REQUIRED` 后停止重连，并提供登录入口。登录完成后返回当前播放 URL。
