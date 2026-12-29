# Baidi

Baidi 由两个可以独立运行的工程组成。

- `edge/` 运行内网服务，负责 ONVIF、RTSP 和 MP4 视频源、视频墙、RTSP 分发、录像、设备监控和向多个 Server 推流。
- `server/` 运行公网服务，负责 Edge 节点、直播上传、HLS 播放、远程录像回放和第三方 API。跨端验收测试和部署辅助配置也由 Server 工程管理。

## Edge

```sh
cd edge
cp deploy/.env.example .env
pnpm run setup
pnpm run typecheck
pnpm run build
pnpm run dev
```

Edge 的 Docker 镜像和 Compose 配置位于 `edge/deploy/` 与 `edge/compose.yaml`。运行数据保存在 `edge/data/`。

## Server

在 `server/` 执行 `pnpm run setup` 和 `pnpm run dev`。开发模式只监听 127.0.0.1，打开 Vite 输出的地址即可进入管理页，默认端口 5174。API 使用 18182。

生产模式默认 `BAIDI_MODE=server`。执行 `pnpm run build` 后用 `pnpm exec node --env-file-if-exists=.env server/dist/index.js` 启动时，请从工程目录运行。生产入口使用 HTTPS，运行用户须能读取现有的 `~/.config/totp/secret`。使用 Changfeng 的六位验证码登录，七天后需重新登录。会话摘要与防重放记录保存在数据目录的 `.baidi-auth.json`。

部署见[部署说明](server/docs/design/Deployment.md)。从旧版 WebRTSP 升级时，先按 [1.1.0 升级步骤](server/docs/design/Deployment.md#升级到-110)迁移 Cloud，再逐个升级 Edge。Edge 节点继续使用节点密钥，第三方应用继续使用独立凭据。
