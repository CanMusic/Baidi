# 播放接入

业务页面只需嵌入直播时，使用 iframe。需要自定义播放控件时，使用 hls.js。两种方式共用[会话接口](API.md)。每个窗口单独申请会话。第一个播放器占用会话后，其他播放器无法接管。

[查看播放时序图](https://qgd5xm63s9.feishu.cn/docx/HyyndDODCoPyioxa5ykc5HyrnGe)

## iframe

业务后端只向前端返回播放地址 `url` 和业务侧的会话标识。将 `url` 原样赋给 iframe 的 `src`。内置播放页处理播放凭据、重试和播放器身份。HTTPS 业务页面使用 HTTPS 播放地址。

```html
<iframe title="直播" allow="autoplay; fullscreen" referrerpolicy="no-referrer"></iframe>
```

见 [iframe 页面](examples/iframe/index.html)。页面配置了内容安全策略时，允许 `frame-src` 加载 Server 域名。反向代理应允许业务页面嵌入 Server 播放页。

## 录像回放

1. 后端调用[回放接口](API.md#录像回放)查询已授权源和文件。日期按 Edge 返回的时区解释。
2. 每个窗口创建一个会话。指定 `startAt` 定位滚动录像，或指定 `fileId` 单独播放文件。iframe 使用返回的 `url`，允许自动播放和全屏。保留地址中的片段标识。
3. 自有播放器通过后端申请指定文件的播放地址。将返回的 `url` 直接赋给 `video.src`。切换文件时重新申请地址。下载时单独申请下载地址。
4. 后端负责续期和结束会话。撤权、节点断线或会话失效时停止读取。重新检查权限后再创建会话。

## 自有播放器

业务后端只向前端返回 `hlsUrl`、`playbackToken` 和业务侧的会话标识。播放器须能为每个媒体请求设置请求头。仅设置 `video.src` 无法携带所需请求头。

1. 用 `crypto.getRandomValues` 生成 32 个随机字节。使用无填充 Base64URL 编码为 43 个字符，作为 `X-Player-Id`。每个播放器独立生成。在内存中保存，重试时沿用。
2. 用 hls.js 加载 `hlsUrl`。用 `xhrSetup` 为清单、初始化段和每个分片添加以下请求头。只向 Server 发送这些头。直接使用清单中的相对地址，保留任务标识。
3. 允许跨域预检。无需发送 Cookie。业务页面的 `connect-src` 应允许访问 Server。按需允许 `media-src blob:` 和 `worker-src blob:`。
4. 处理 `503` 时，等待 `Retry-After` 指定的秒数，再用原身份请求清单。网络恢复后也使用原身份。收到 `401`、`403` 或 `410` 后停止请求，通知业务后端。

```http
Authorization: Bearer <playbackToken>
X-Player-Id: <播放器身份>
```

见 [hls.js 页面](examples/hls/index.html)和[播放器代码](examples/hls/player.js)。请在桌面 Chrome、Edge 和 Safari 上验证自动播放、静音、全屏及恢复。浏览器阻止自动播放时，由用户点击播放。

## 续期与停止

- [业务后端](examples/backend/cloud.mjs)负责续期和结束会话。示例用[页面定时器](examples/session.js)每 30 秒通知本机后端。生产环境由后端定时续期，并根据业务登录状态、观看心跳和权限变更停止续期。浏览器后台标签页可能限制定时器。
- 30 秒无有效媒体请求时，Server 释放该观众。最后一位观众离开后，Server 停止该路上行，清理缓存。授权清单重试计入观看活动。播放端短暂断网时，原播放器可在 90 秒内凭有效会话重新请求。
- 用户停止时，销毁播放器或移除 iframe 地址，停止重试和定时器，通知后端结束会话。关闭页面时通知可能丢失，后端应对心跳超时的会话执行清理。

播放地址、播放凭据和播放器身份都应保密。完整凭据泄露后存在复用风险。禁止记录带凭据的 URL、请求头或响应正文。代理关闭媒体缓存，访问日志去掉查询字符串。
