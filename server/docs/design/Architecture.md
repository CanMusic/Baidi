# 架构说明

系统由内网 Edge 和公网 Server 组成。两者是独立部署的 Node.js 服务，各自拥有 SQLite 数据库、认证和管理界面。

本文记录现有架构。多 Cloud、RTSP 分发和录像回放等七项变更见[媒体服务技术设计](MediaServices.md)。产品范围见[产品需求](Requirements.md)。

## 代码边界

仓库保留两套可独立构建和运行的应用。每套应用在本端目录内管理 `server/`、`web/`、pnpm 工作区和锁文件。原公共目录中的认证、会话、HTTP、第三方集成和界面组件由使用方分别维护。Server 管理节点、应用授权、直播和回放会话。Edge 保留本地账号管理、MSE 和 WebRTC 逻辑。

两端可以独立调整功能和界面。协议兼容性由跨端验收验证。修复认证、凭据处理和其他安全问题时，需检查两端对应实现。仓库级工具只负责工程检查、批量操作和测试。目录及依赖约定见[开发规范](Development.md)。

服务端入口处理进程生命周期，应用装配模块初始化业务服务。各业务模块维护状态和故障计数，按资源记录首次异常、重试汇总与恢复。运行日志由容器接收。业务审计仍由本端数据库保存。

## Edge

Edge 负责本地 ONVIF、RTSP 和 MP4 视频源、浏览器实时播放、视频墙、RTSP 分发、手动和滚动录像、第三方直播 API，以及向 Server 推流。Edge 内置 go2rtc 和 FFmpeg。H.264 视频采用 stream copy，音频按协议转换为 AAC，需要时也可不带音频。

Edge 管理员在「推流管理」中按目标分别授予直播和回放权限。Edge 主动建立 WSS 控制连接。Server 按观看需求发出任务，Edge 启动 FFmpeg，将 HLS fMP4 初始化段、媒体分片和播放列表通过 HTTP PUT 上传。

## Server

Server 负责 Edge 节点登记、上传鉴权、流清单、媒体缓存、HLS 播放和第三方应用 API。Server 不接入本地摄像机、不录像、不再次推流。Server 使用内存缓存接收媒体，并限制单路及全局缓存容量。回放按需从 Edge 分块读取，Server 不保存录像文件。详见[媒体服务](MediaServices.md)。

Changfeng 后端使用 client credentials 申请令牌，查询源并创建播放会话。播放器获取播放 URL 和令牌后，通过 iframe 或自己的 HLS 播放器请求播放列表及分片。会话和播放器标识用于限定访问范围。

## 协议与部署

控制连接使用 WebSocket JSON 消息和原生 Ping/Pong。媒体传输使用 FFmpeg 原生 HLS PUT，数据采用 fMP4 文件。HTTP/HTTPS 均支持。HTTPS 默认验证证书，Edge 提供显式忽略证书错误配置。

对外路径、请求头、消息结构、缓存行为及失败状态见 [推流协议](../integration/PushProtocol.md)、[API 文档](../integration/API.md) 和 [播放集成](../integration/Playback.md)。部署边界与运维方式见 [双服务部署](Deployment.md)。
