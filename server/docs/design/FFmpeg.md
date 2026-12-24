# Edge 的 HLS 直推

Edge 启动独立的 `ffmpeg-push` 进程。进程读取本地 RTSP，直接向 Server 发起 HTTP 或 HTTPS PUT。管理服务只负责启动、停止和处理失败。原版 `ffmpeg` 和 `ffprobe` 继续负责录像、预览和探测。

## 选型依据

在旧版 Baidi 0.5.0 镜像中，FFmpeg 8.0.1 使用 OpenSSL。给 HLS 输出加上 `-tls_verify 1` 后，未知 CA 和主机名不匹配的服务端仍各收到 7 次带令牌的 PUT。服务端返回 401、403 或 503 时，进程没有报告对应状态码。分片连接中断时，进程仍返回 0。

检查本机 FFmpeg 9.1 和上游 HLS 封装器，均未发现可将校验选项传给所有子请求的配置。仅更换 TLS 库也无法修正上传失败反馈。Edge 用[构建脚本](../../edge/deploy/ffmpeg/build.sh)校验 FFmpeg 8.0.1 源码包的 SHA-256，启用 GnuTLS，并应用[补丁](../../edge/deploy/ffmpeg/hls-put.patch)。

## 运行规则

- HLS 输出默认开启 `-hls_tls_verify 1`。GnuTLS 检查证书链和主机名。容器使用 `/etc/ssl/certs/ca-certificates.crt`。使用私有 CA 时，须将根证书加入上传进程和 WSS 客户端的信任库。
- 管理员明确忽略当前目标的证书错误时，HTTPS 输出使用 `-hls_tls_verify 0`。此时无法可靠确认服务端身份。HTTP 不传此选项。HTTP 会明文发送凭据和媒体。
- 每次 PUT 都携带 `Authorization: Bearer <upload_token>`。上传地址保留服务地址的路径前缀。不要记录完整命令、请求头或调试级日志。限制对容器进程参数的访问。
- 每次 PUT 等到服务端返回 2xx 后才上传下一份文件。禁止自动跟随重定向。连接中断、超时或服务端拒绝时，进程以非零状态退出。遇到 `HTTP error 401` 或 `HTTP error 403`，Edge 停止该任务。
- HLS 输出的 `-timeout 10` 表示 10 秒。RTSP 输入的 `-timeout` 使用微秒。fMP4 直推不启用 `-http_persistent`。

## 复验

在仓库根目录使用 Docker 和 OpenSSL 运行以下命令。将镜像名换成实际构建的 Edge 镜像。

```sh
sh server/tests/acceptance/ffmpeg/run.sh baidi-edge:latest
```

脚本创建一次性 CA 和服务器证书。测试容器只启用回环网络。容器先合成 5 秒 H.264 和 AAC，再启动本地接收端并执行真实 PUT。测试逐次检查上传方法、路径、令牌、初始化段、分片和清单内容。可设置 `UPLOADER=ffmpeg` 对照原版行为。对照运行预期失败。

## 本次结果

在 Linux arm64 的 Node 24.22.1 Bookworm slim 容器中，推流专用构建通过 15 项测试。

| 验证项 | 结果 |
| --- | --- |
| HTTP、可信 HTTPS | 每次收到初始化段、3 个分片和 3 次清单更新。全部请求使用正确的 Bearer 令牌。 |
| 未知 CA、主机名不匹配 | 拒绝连接。接收端未收到 HTTP 请求。显式忽略后，全部文件上传成功。 |
| 音轨 | AAC 直接复制。G.711 A 律转为 AAC。无音轨时只传视频。 |
| 401、403、503、307 | 记录响应码，进程失败退出。服务端未收到后续请求。 |
| 无响应、连接中断 | 无响应时按设定的 3 秒超时退出。连接中断时失败退出。重新启动后上传成功。 |

另用 MediaMTX 1.21.3 提供 H.264 和 AAC 的 RTSP 输入，验证了 TCP 拉流和按时间戳编号的分片上传。上述结果只覆盖媒体进程和本地接收端。WSS 重连、Server 授权和完整 Edge 镜像需要单独验收。

覆盖率按本次补丁新增的可执行行统计。用 GCC 的 `--coverage -O0` 重新编译 `libavformat/hlsenc.o` 和 `libavformat/http.o`，以 `--coverage` 重新链接，执行同组测试。根据 gcov 与补丁行号核对，21 行中 21 行已执行。此统计不包括未改动的 FFmpeg 代码，也不表示分支覆盖率。
