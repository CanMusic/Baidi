# 开发与目录规范

## 独立开发

使用 Node.js 24 或兼容的较新版本。在各自工程目录执行以下命令。

```sh
pnpm run setup
pnpm run quality
pnpm test
pnpm run coverage
pnpm run build
```

只开发一端时，进入当前工程目录，执行 `pnpm run setup`。安装和构建只需要本端目录。使用 `pnpm --dir server add 包名` 或 `pnpm --dir web add 包名` 修改依赖。提交本端的清单和锁文件。

Server 的 `pnpm run dev` 使用回环免登录模式。Edge 在本端目录创建仅本机可读的 `.env`。首次运行时用 `openssl rand -hex 32` 生成独立的 `AUTH_ENCRYPTION_KEY`。复用开发数据库时保留原密钥。执行 `pnpm run dev`，从 Vite 地址打开管理页。

| 应用 | Vite 默认地址 | 本机 API | 开发数据 |
| --- | --- | --- | --- |
| Edge | `http://localhost:5173` | `127.0.0.1:18181` | `edge/data/` |
| Server | `http://127.0.0.1:5174` | `127.0.0.1:18182` | `server/data/` |

在 `server/` 目录启动时，若 `data/server/server.sqlite` 不存在，服务自动从 `data/cloud/cloud.sqlite` 导入。旧工作区的数据在其他位置时，先停机并将完整旧库目录复制到 `server/data/cloud/`。容器路径见[升级说明](Deployment.md#升级到-110)。

开发命令先编译后端，再启动 API 和 Vite。修改后端后重新启动。Vite 代理 `/api`。Edge 需要本机 go2rtc、FFmpeg 和对应的推流程序才能运行完整媒体链路。外部 RTSP 和 MP4 需要应用 `edge/deploy/go2rtc/` 中补丁的固定版本。配置见 `edge/deploy/go2rtc.yaml`。裸机运行时将 `exec.webrtsp_media` 指向 `edge/data/media/` 的绝对路径。内部监听 127.0.0.1:8554，外部分发监听 8556。使用容器将宿主 8554 映射到 8556。媒体联调优先使用[隔离验收环境](../../tests/README.md)。生产镜像的管理端口仍为 8080。

## 目录与职责

| 位置 | 职责 |
| --- | --- |
| `<端>/server/src/index.ts` | 校验启动参数，监听端口，处理退出 |
| `<端>/server/src/app.ts` | 初始化服务，注册模块，管理资源释放 |
| `<端>/server/src/core/` | 数据库、HTTP、异常和日志基础能力 |
| `<端>/server/src/` 下的业务目录 | 认证、第三方应用和推流等功能。Edge 另有本地视频源、设备发现、录像、设置和监控 |
| `<端>/web/src/main.tsx` | 管理端入口 |
| `<端>/web/src/` 下的业务目录 | 页面、组件、业务 Hooks 和请求。多个模块使用的布局、组件、工具和 Hooks 分别放入 `layout/`、`ui/`、`lib/` 和 `hooks/` |
| `edge/deploy/`、`server/deploy/` | 本端 Dockerfile、Compose 与部署资源 |
| `scripts/`、`tests/`、`docs/` | 仓库工具、全部测试和项目文档 |

按职责拆分路由、存储、服务、调度和进程管理。简单模块保留单文件。只提取本端已存在的重复逻辑。删除失效路径时，检查现有数据升级、外部接口、测试和文档。两端禁止相互引用产品代码。协议变更须核对两端兼容性。安全修复须检查两端对应实现。

## 注释与检查

- 用中文 JSDoc 说明函数、方法、组件、Hook、事件处理函数和包含业务逻辑的回调。说明必要的入参约束、返回值、副作用和失败条件。简单集合回调和 JSX 内联事件可以省略。
- 在关键调用前解释执行顺序、资源归属、异常处理和设计原因。新增或修改的工程脚本和测试辅助函数也遵守此规则。保留原样的第三方源码和生成文件除外。
- 构造函数的注释要说明实际职责，例如校验实例密钥、兼容旧表或启动回收任务。`tests/tooling/quality.test.mjs` 检查已清理的模板注释和内部导出。修改模块边界时，先核对两端源码、测试和动态加载入口，再同步对应的断言。
- `pnpm run quality` 执行两端类型检查。TypeScript 检查未使用的局部变量、参数和导入。脚本检查应用源码的静态路径边界和中文函数注释。确定性违规使命令失败。
- 文件超过 300 行有效代码、函数超过 50 行或条件嵌套超过 3 层时，检查脚本列出复核位置。统计排除空行和注释。按职责判断拆分价值，复核长组件、回调豁免、无引用文件、导出、依赖和重复逻辑。
- 日志使用稳定的英文 `event` 和中文 `message`。由处理故障的模块记录原因与恢复。自动化脚本按事件标识检索。等级、脱敏和降噪规则见[部署规范](Deployment.md#运行日志)。

## 测试目录

| 目录 | 内容 |
| --- | --- |
| `edge/server/tests/`、`edge/tests/web/` | Edge 服务端与管理端行为测试 |
| `server/tests/`、`server/tests/web/` | Server 服务端与管理端行为测试 |
| `tests/tooling/` | 仓库检查、清理和容器生命周期测试 |
| `server/tests/acceptance/` | 模拟视频源、播放录像、跨端联调、断线恢复和容量验收 |

测试代码、辅助工具、夹具和验收配置统一放在根目录 `tests/`。单端运行测试时，保留 `<端>/` 和 `tests/<端>/` 的相对位置。两端分别维护认证、会话和集成测试。

两端均支持 `pnpm run typecheck`、`pnpm run build`、`pnpm test`、`pnpm run coverage` 和 `pnpm run clean`。在本端目录用 `pnpm test -w server` 或 `pnpm test -w web` 单独执行一组测试。Server 工程的 `pnpm test` 运行 Server 测试。

服务端按本端编译后的 `dist/**/*.js` 统计行、分支和函数覆盖率。行覆盖率门槛为 80%。新增日志、脱敏和降噪处理的行覆盖率目标为 90% 以上。使用可控时钟验证汇总边界，使用模拟视频源验证实际断线和恢复。前端执行行为测试、浏览器操作和视觉检查。

## 清理

`pnpm run clean` 清理构建产物、覆盖率和工具缓存。保留依赖、配置、数据库、录像、证书和 Docker 资源。在仓库根目录执行时同时清理两端。
