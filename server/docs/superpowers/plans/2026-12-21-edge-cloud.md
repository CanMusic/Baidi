# Edge 和 Cloud 拆分实施计划

依据 [产品需求](../../design/Requirements.md) 和 [接口约定](../../integration/PushProtocol.md)。使用 Node.js、TypeScript、Fastify、SQLite、React 和 FFmpeg。各模块先补行为测试，再实施并复验。分支不自动合并。

- [x] 记录拆分前基线。执行 `pnpm test`，确认工具 6 项、后端 106 项、前端 59 项通过。
- [ ] 验证原生上传。在 `server/tests/acceptance/ffmpeg/` 对实际镜像测试可信证书、错误域名、自签和忽略校验。三类文件均须使用同一策略。构建变更限于 `edge/deploy/ffmpeg/`。
- [ ] 迁移工作区。将两个包移入 edge，提取 packages/shared 和 packages/ui。将回归测试迁入 edge/tests，执行 `pnpm install --frozen-lockfile && pnpm run build`。
- [ ] 在 edge/server 实现推流配置、设备编码检查、控制重连和 FFmpeg 生命周期。使用 edge/server/tests 对照本地播放和录像回归结果。
- [ ] 在 server/server 实现节点、清单、缓存、播放会话和媒体鉴权。使用 server/tests/server 验证首播、多人共享、撤销、过期与旧任务隔离。
- [ ] 在 edge/web 和 server/web 实现两套管理入口及播放器。执行 `pnpm run typecheck` 和浏览器检查，核对三个 Cloud 菜单与 Edge 本地功能。
- [ ] 分别构建 edge/deploy 和 server/deploy 镜像。用 server/tests/acceptance 中的独立 Compose 启动两端及模拟摄像机。分别验证 iframe 和自有播放器实际出帧、断流及资源回收。
- [ ] 运行 `pnpm test && pnpm run coverage`。检查新增代码覆盖率、镜像隔离和容量。对照 docs/integration 示例和 OpenAPI 逐条验证接口，记录未实测环境。
