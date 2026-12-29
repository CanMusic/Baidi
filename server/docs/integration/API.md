# Server 直播和录像回放 HTTP API

基础地址为 `https://changfeng.space365.cc/webrtsp`。联调时使用 `http://127.0.0.1:18082`。以下路径均追加到基础地址后。保留 `/webrtsp` 等路径前缀。接口定义见 [OpenAPI](openapi.yaml)。

## 直播和应用令牌

服务只返回 Edge 和应用同时授权的源。Changfeng 后端根据登录用户过滤列表，创建会话前再次校验权限。后端保存用户与会话的对应关系。应用密钥和应用令牌仅保存在后端。

### 1. 获取应用令牌

向 `POST /api/live/token` 发送表单。用 HTTP Basic 传入应用 ID 和密钥。

```http
Authorization: Basic <Base64(client_id:client_secret)>
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials
```

成功返回 `200` 和以下字段。令牌有效期为 300 秒。后端可在到期前 30 秒重新获取令牌。

```json
{"access_token":"<应用令牌>","token_type":"Bearer","expires_in":300}
```

以下四个后端接口均使用 `Authorization: Bearer <access_token>`。同一应用的新令牌可以续期和结束已有会话。

### 2. 查询视频源

`GET /api/live/sources` 成功返回 `200`。使用返回的完整 `id` 创建会话。源名称可以重复。

```json
{"items":[{"id":"cascade:786e73b2-26dd-469d-83d1-c8186b37d1d3:CAM001","name":"CAM001","available":true}]}
```

`available` 表示当前是否允许申请播放。摄像机的实际出流情况在播放时确认。节点离线后仍能查到上次清单。撤回的源从列表移除。

### 3. 创建播放会话

向 `POST /api/live/sessions` 发送 `application/json` 正文。

```json
{"sourceId":"cascade:786e73b2-26dd-469d-83d1-c8186b37d1d3:CAM001"}
```

成功返回 `201`。下表列出全部响应字段。

| 字段 | 含义 |
| --- | --- |
| `id` | 会话 ID。后端用它续期和结束会话。 |
| `url` | 可直接嵌入 iframe 的完整地址，包含播放凭据。 |
| `hlsUrl` | 播放清单的完整地址。 |
| `playbackToken` | 此会话的播放凭据。自有播放器将它放入请求头。 |
| `expiresAt` | 当前会话的过期时间，Unix 毫秒。 |

一次观看创建一个会话。按[播放方式](Playback.md)向浏览器返回必要字段。创建会话后，Server 等到首次授权清单请求才触发推流。

### 4. 续期

每 30 秒调用 `POST /api/live/sessions/{id}/keepalive`，不发正文。成功返回 `200` 和 `{"expiresAt":1797844800000}`。从创建或最近一次续期成功起，90 秒未续期则会话失效。媒体请求无法替代续期。

### 5. 结束

停止播放、切换视频源、退出登录或失去观看权限时，调用 `DELETE /api/live/sessions/{id}`。成功返回 `204`，无正文。会话已结束时可能收到 `404 SESSION_NOT_FOUND`，可直接清理本地记录。

## 播放器接口

用 `GET` 访问 `hlsUrl` 和清单引用的文件。每个请求均须携带 `Authorization: Bearer <playbackToken>` 和 `X-Player-Id`。具体规则见[自有播放器](Playback.md#自有播放器)。清单成功返回 `application/vnd.apple.mpegurl`，初始化段返回 `video/mp4`，分片返回 `video/iso.segment`。HLS 和回放内容路径允许跨域访问。预检 `OPTIONS` 返回 `204`。

## 录像回放

Cloud 提供按节点授权的回放接口。第三方应用必须同时拥有应用回放权限和 Edge 对应 Token 的回放权限。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/playback/sources` | 返回已授权回放源和 Edge 在线状态。 |
| `GET /api/playback/files?sourceId=...&date=YYYY-MM-DD` | 查询指定 Edge 当地日期的完成文件，包含时间轴起止和时区。 |
| `POST /api/playback/sessions` | 创建固定源的回放会话。可选 `fileId` 或 `startAt`。 |
| `POST /api/playback/sessions/:id/keepalive`、`DELETE /api/playback/sessions/:id` | 续期或结束回放会话。 |
| `POST /api/playback/sessions/:id/files/:fileId/access` | 为当前会话签发短时播放或下载地址。 |
| `GET /api/playback/content/:ticket`、`HEAD /api/playback/content/:ticket` | 读取带 Range 的 MP4。Cloud 按块从 Edge 取回内容。 |
| `GET /api/playback/player/files` | iframe 播放器按日期查询当前会话文件。 |
| `POST /api/playback/player/files/:fileId/access` | iframe 播放器换取当前文件短时地址。 |

后端使用与直播相同的应用令牌。创建会话时提交 `sourceId`。传 `fileId` 可锁定一个已完成的文件。按时间轴起播时传带时区的 `startAt`。响应包含 `id`、`url` 和 `expiresAt`。将完整的 `url` 用作 iframe 地址。

后端每 30 秒续期一次。90 秒未续期时会话失效。当前播放地址随会话续期，支持拖动时再次请求 Range。下载时提交 `{"download":true}`。下载地址最长有效 90 秒，续期不延长下载地址的有效期。播放器绑定首个 `X-Player-Id`。切换文件会撤销上一文件的读取。撤权、节点断线、源删除和会话结束会取消在途回传。

## 错误处理

令牌接口的授权方式错误返回 `400 {"error":"unsupported_grant_type"}`，应用凭据错误返回 `401 {"error":"invalid_client"}`。其他业务错误的格式为 `{"error":{"code":"INVALID_TOKEN","message":"访问令牌无效或已过期"}}`。按状态码和 `code` 处理。

| 状态码和错误码 | 处理 |
| --- | --- |
| 400 INVALID_INPUT / INVALID_REQUEST | 检查字段、正文格式和大小。 |
| 401 INVALID_TOKEN | 后端重新获取应用令牌，重试一次。 |
| 403 PLAYBACK_DENIED | 停止播放器，检查会话、播放凭据和播放器身份。 |
| 404 STREAM_NOT_FOUND / SESSION_NOT_FOUND | 刷新视频源列表或在用户仍有权限时重建会话。 |
| 404 MEDIA_NOT_FOUND | 放弃旧分片，重新获取当前清单。 |
| 429 TOKEN_CAPACITY / SESSION_CAPACITY | 复用应用令牌，关闭闲置会话，稍后重试。 |
| 503 STREAM_PENDING / SOURCE_OFFLINE / SOURCE_UNAVAILABLE | 按 `Retry-After` 指定的秒数等待。会话有效且用户仍在观看时持续重试清单。 |
| 503 CACHE_FULL / UNSUPPORTED_VIDEO | 按[故障排查](Troubleshooting.md)检查缓存和摄像机编码。 |
| 500 INTERNAL_ERROR | 记录响应头 `X-Request-Id` 和请求时间，联系 Server 管理员。 |
