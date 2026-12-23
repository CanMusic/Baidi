# WebRTSP

WebRTSP 由两个独立服务组成。内网 Edge 负责 RTSP 视频源管理、浏览器实时播放、录像和推流。公网 Cloud 接收 Edge 发布的流并提供 HLS 播放和 Changfeng 集成。Edge 使用 go2rtc 与 FFmpeg，Cloud 不连接摄像机、不录像、不再次推流。

## 启动

需要 Docker Engine 和 Docker Compose。

构建会从镜像仓库获取 Node.js 和固定版本的 FFmpeg，并从 npm 安装应用依赖。运行镜像内置 `ffmpeg` 和 `ffprobe`，用于录像和视频预览。

```sh
cp deploy/edge/.env.example deploy/edge/.env
chmod 600 deploy/edge/.env
openssl rand -hex 32
# 将随机值填入 AUTH_ENCRYPTION_KEY
docker compose -f deploy/edge/compose.yaml config --quiet
docker build -f deploy/edge/Dockerfile -t webrtsp-edge:local .
docker compose -f deploy/edge/compose.yaml up -d --pull never --wait
```

首次安装才复制模板。已有实例时保留原 `AUTH_ENCRYPTION_KEY`。普通本地启动只需实例加密密钥。Compose 通过 `env_file` 读取 `.env`。Edge 和 Cloud 使用独立配置。见 [双服务部署](docs/design/Deployment.md)。

Edge 的 SQLite 和录像分别存放在 `deploy/edge/data/db/` 和 `deploy/edge/data/recordfiles/`。在原生 Linux 上首次启动前，确保这两个目录可由容器用户 UID 1000 写入。Cloud 的 SQLite 位于 `deploy/cloud/data/db/`。

在浏览器中打开 `http://localhost:8080/setup`。首次打开系统时输入管理员账号和密码。后续使用账号和密码登录。RTSP 地址必须能从应用容器访问。TCP 为默认传输方式，UDP 可按源选择。首次排查时，可先运行连接测试，再打开预览。

## 管理界面

桌面端使用左侧导航。选择顶栏的导航按钮可收起侧栏。窄屏使用抽屉导航。顶栏可切换浅色和深色主题，浏览器会记住选择。

Edge 的「视频源管理」只显示本地视频源。视频源名称可打开预览，管理端默认优先使用 MSE，失败时自动回退 WebRTC。Cloud 独立管理已连接节点和已发布的视频源。点击本地 RTSP 地址旁的复制按钮，可复制含认证信息和查询参数的完整地址。打开「更多操作」可预览、开始或结束本地源手动录像。

视频源管理支持导出全部本机视频源为 JSON，也可以导入同格式文件。文件包含完整 RTSP 地址和认证信息，请妥善保管。导入先校验文件格式，再逐条新增。已有 Token 的条目失败，其他条目继续处理。页面显示成功和失败数量。

视频源和录像管理表格默认每页显示 20 条。表格填满页面可用高度。内容超出时，在表格内滚动，表头和分页控件保持可见。

要搜索内网视频源，选择「发现设备」并填写 IPv4 起止地址，例如 `172.16.10.0` 到 `172.16.254.254`。起止地址都包含在扫描范围中。「Web 端口」默认使用 80 和 443 探测 ONVIF。「RTSP 端口」默认使用 554 和 8554。设备使用其他端口时，填写对应的端口。扫描可以取消。扫描跳过已有视频源的 IP，包括已禁用的源。结果显示返回 ONVIF 或 RTSP 协议响应的设备。确认设备未返回可用的 ONVIF 媒体服务后，界面将它从本次扫描的列表和计数中移除。

发现 ONVIF 设备后，系统会自动逐台尝试匿名读取和默认凭据。设备要求登录时，按顺序尝试用户名 `admin` 和密码 `admin`、`shgbit1234`、`password`、`Admin123`。认证成功后，系统选择主码流、获取 RTSP 地址并抓取一帧，成功结果显示在设备列表中。默认凭据均失败时，可手动输入设备账号。系统优先选中名称明确标注为主码流的配置，其次按分辨率选取。设备有 RTSP 响应时，也可以直接填写完整的 RTSP 地址。

取得画面后，设备列表显示缩略图、RTSP 地址和端口。可以切换设备，再从列表点击「添加」，确认名称和拉流方式后保存。保存成功后，该 IP 从列表移除。重新扫描、取消扫描或关闭窗口时，清除待添加的预览。拉流需要独立账号时，在 RTSP 凭据栏手动填写。

跨 VLAN 发现使用单播。WebRTSP 服务须能访问设备的 ONVIF 和 RTSP 服务。go2rtc 须能访问设备的 RTSP 服务。请在受信的管理网内使用该功能。

新增或编辑视频源时可选择拉流方式。按需拉流在播放、录像或连接测试时打开上游。最后一个使用方退出后，go2rtc 释放上游。常拉流在视频源启用期间保持上游连接。新建和原有视频源默认使用按需拉流。

每个视频源只允许新建一路有效的手动录像。计划录像期间可以开始手动录像，两种录像共用配置的并发上限。点击「开始录像」后，页面会显示手动录像的启动结果，并自动刷新列表。有录像会话但尚未开始写入时显示「待录像」，开始写入后显示「录像中」。「结束录像」结束该源的手动录像，计划录像继续运行。点击有会话的视频源的录像状态，可打开会话列表。窄屏可横向滚动表格，操作列固定在右侧。

Dashboard 是管理首页。它显示流媒体引擎、视频源、播放客户端和正在录像的会话数。页面显示管理进程的运行时间、CPU 和常驻内存，以及应用容器的上下行速率。录像盘显示总容量、已用和可用空间。达到录像空间保护阈值时，页面提示空间不足。原 `/system` 地址仍可打开 Dashboard。离线镜像导入和指标验收见 [部署文档](docs/design/Deployment.md)。

在「录像管理」中，选择「进行中」可搜索会话或逐路停止录像。选择「录像文件」可按手动或计划录像、片段开始时间筛选，再回放、下载、改名或删除文件。时间使用浏览器所在时区，包含开始时间，排除结束时间。无法确认来源的历史文件显示「未知」。三个页签均显示匹配条数，可选择每页 10、20、50 或 100 条。长表格在表格区域内滚动。

选择「录像计划」可管理自动录像。新建时可搜索和多选视频源，并为每个所选源创建一条可独立管理的计划。可设置每日或每周的开始和结束时间。结束时间早于开始时间时，计划延续到次日，按开始日期的星期执行。关闭浏览器后，服务仍继续录像。

## 系统设置

打开「系统设置」。设置保存至 SQLite。选择字段旁的提示图标可查看默认值。选择「恢复默认值」并确认，可恢复下表中的默认值。

| 设置 | 默认值 | 生效时机 |
| --- | --- | --- |
| 对外播放地址 | 留空，使用管理端访问地址 | 保存后，下一次生成播放地址 |
| 录像计划时区 | `Asia/Shanghai` | 下一次调度时按新时区计算计划 |
| 分段时长 | 1800 秒 | 下一次启动录制进程，实际切点取决于关键帧 |
| 磁盘剩余空间阈值 | 1073741824 字节 | 下一次检查空间 |
| 单源并发录像上限 | 4 路 | 后续分配空位时 |
| 服务并发录像上限 | 16 路 | 后续分配空位时 |


通过 HTTPS 反向代理访问管理端时，在 `.env` 保留 `PUBLIC_URL`，填写管理端的 HTTPS 地址。服务用它校验请求来源并启用 Secure Cookie。对外播放链接的地址在「系统设置」中管理，可以填写另一个域名。

部署至 `/media` 等子路径时，在 `.env` 设置 `WEBRTSP_BASE_PATH`，并在代理中保留此前缀。根路径和子路径部署共用同一镜像。见 [部署文档](docs/design/Deployment.md)。

## 两端部署

内网 Edge 和公网 Cloud 分别部署。Changfeng ACK 使用 Cloud，内网节点主动连接并上传。镜像、配置、持久化与回滚见 [部署文档](docs/design/Deployment.md)。协议见 [推流协议](docs/integration/PushProtocol.md)。

## 双服务架构图

[打开飞书画板](https://qgd5xm63s9.feishu.cn/docx/HyyndDODCoPyioxa5ykc5HyrnGe)

## 播放与集成

- WebRTC 页面为 `/rtc.html?token=CAM01&autoplay=true`。
- MSE 页面为 `/mse.html?token=CAM01&autoplay=true`。
- 两种模式优先播放 H.264。音频取决于源音轨、协议和浏览器能力。音轨不兼容时可以继续播放画面。
- 同一视频源的播放和录像共享 go2rtc 上游连接。
- 静音自动播放受浏览器策略约束。浏览器要求用户操作时，可手动开始播放。

Edge 与 Cloud 分别提供第三方直播 API。Changfeng 接入 Cloud 的凭据、API 和播放器方式见 [集成资料](docs/integration/API.md) 与 [播放集成](docs/integration/Playback.md)。Edge API 见 [Edge API 文档](docs/API.md)。

## 开发

Edge 和 Cloud 各自维护前后端、依赖和锁文件。使用 Node.js 24 或兼容的较新版本。开发两端时，在仓库根目录运行 `npm run setup`、`npm run quality`、`npm test`、`npm run coverage` 和 `npm run build`。

只开发一端时，进入 `apps/edge/` 或 `apps/cloud/`，执行 `npm ci`。在当前目录的 `.env` 配置本端开发密钥 `AUTH_ENCRYPTION_KEY`，再执行 `npm run dev`。Edge 和 Cloud 的开发页面默认分别使用 5173 和 5174 端口。测试集中在仓库根目录的 `tests/`。

服务端默认输出 `info` 级别的结构化日志。运维人员可按事件、请求标识和资源标识排查故障。日志等级、轮转和故障定位见[运行日志](docs/design/Deployment.md#运行日志)。

一键清理使用 `npm run clean`。命令保留依赖、本地配置、SQLite、录像和证书。目录归类、构建和测试命令见 [开发与目录规范](docs/design/Development.md)。服务及媒体链路见 [架构说明](docs/design/Architecture.md)。
