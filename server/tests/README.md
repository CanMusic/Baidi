# 集成验收

## Edge 与 Server 联调

需要 Docker Compose 2.24.4 或更新版本、Python 3.10 或更新版本。使用普通 Python 模式。优化模式会关闭脚本中的断言。

先导入 `baidi-edge:1.1.0` 和 `baidi-server:1.1.0`。也可在 Server 工程目录（`server/`）构建两个镜像。首次使用还要获取 `bluenviron/mediamtx:1.21.3`。两个模拟摄像机直接使用 Edge 镜像中的 FFmpeg。

```sh
docker build -f ../edge/deploy/Dockerfile -t baidi-edge:1.1.0 ../edge
docker build -f deploy/Dockerfile -t baidi-server:1.1.0 .
```

在 Server 工程目录（`server/`）执行以下命令。也可单独复制 `tests/acceptance/integration/`，排除 `data/` 和 `__pycache__/`，在复制后的目录执行 `python3 lab.py up`。

```sh
python3 tests/acceptance/integration/lab.py up
python3 tests/acceptance/integration/verify.py
```

首次启动时按提示输入 Changfeng 验证码，Server 只读挂载现有 TOTP 文件。脚本创建 Edge 管理员、Server 节点和第三方应用，登记并发布两路视频源。终端显示登录地址、管理员凭据、节点 ID 和第三方应用凭据。凭据保存在 `tests/acceptance/integration/data/lab/credentials.json`。请勿分享文件或终端输出。重复启动会复用现有数据。仅在可信本机运行此 HTTP 环境。

| 服务 | 本机访问地址 |
| --- | --- |
| Edge | http://localhost:18081 |
| Server | http://127.0.0.1:18082 |
| MediaMTX 控制接口 | http://127.0.0.1:18083 |

`CAM001` 提供 720p、2 Mbps、H.264 和 AAC。 `CAM002` 提供 1080p、4 Mbps、H.264 和 G.711 μ-law。两路均为 25 帧/秒。验收前关闭其他观众。脚本核对首个授权清单请求前没有推流，校验跨域预检、每个文件的播放凭据和播放器占用，使用 Edge 内的 ffprobe 解码 HLS，核对分辨率、帧率和 AAC 音轨。两个会话应共享一个推流任务和一个 RTSP 上游。第一位观众离开后，第二位应继续收到新分片。最后一位离开后应释放上游。

### 浏览器及故障恢复

在 Server 工程目录（`server/`）执行。需要本机安装对应浏览器和驱动。可用 `CHROMEDRIVER` 和 `EDGEDRIVER` 指定路径。Safari 需要启用远程自动化。

```sh
python3 tests/acceptance/cloud.py
python3 tests/acceptance/cloud.py --browser chrome --fault cam001 edge player
```

第一条命令分别在桌面 Chrome、Edge 和 Safari 的跨域 iframe 中核对两种分辨率的解码帧数、播放进度和停止后回收。第二条命令将模拟摄像机和 Edge 各停机 600 秒，在原页面检查 60 秒内提示离线、重连后 120 秒内恢复出帧。后端每 30 秒续期。最后中断 Chrome 网络 40 秒，检查从断网起 90 秒内原播放器恢复。短时排查可加 `--outage-seconds 20`。验收时至少保留一次完整的 600 秒断流。

`python3 tests/acceptance/integration/lab.py down` 停止并移除容器，保留数据卷和凭据。改用 `reset` 会同时删除本联调项目的数据卷和凭据。需要并行联调时，在新终端先设置 `export WEBRTSP_LAB_PORT=18131`。后续命令会使用独立数据目录和从该端口起的三个回环端口。

### 升级兼容性测试

在 `server/` 执行。除上述三个镜像外，提前导入[升级脚本](acceptance/integration/upgrade.py)中 `REGISTRY` 指向的 `webrtsp-cloud:1.0.0` 和 `webrtsp-edge:1.0.0`。旧镜像需要 `linux/amd64` 支持。脚本使用回环端口 18901 至 18903、独立卷和临时验证码密钥。

```sh
pnpm --dir server run build
node --test tests/server/cloud-migration.test.mjs
python3 -u tests/acceptance/integration/upgrade.py
```

脚本在旧版双端创建数据并检查 HLS，停机复制两端数据库卷。随后依次升级 Server 和 Edge，检查原凭据、直播分片和回放权限。重启 Server 后核对迁移次数和新版改动。最后用备份卷恢复旧版双端，验证原账号和直播。退出时清理本次项目。结果见[验收记录](MediaAcceptance.md#110-升级兼容性)。

### 容量测试

```sh
python3 tests/acceptance/integration/capacity.py
```

脚本为容量环境生成独立的临时 TOTP 密钥，使用独立的 Compose 项目和本机端口 18101 至 18112。每个真实 Edge 登记 100 路源，复用两个合成摄像机。10 个 Edge 各推送两路不同分辨率的视频。每路对应 5 个独立授权 HLS 客户端。全部首播后持续拉取 90 秒。脚本检查每个客户端的清单、初始化段、连续分片、续期和推流回收。脚本使用 cgroup v2 采样 Server 容器内存，并从停止任务的日志统计缓存字节数。退出时删除容量栈和凭据。此项测量传输和缓存。浏览器解码能力由上一节单独验证。

## Edge 本地播放

本验收使用 Docker Compose 2.24.4 或更新版本、Python 3、FFmpeg、桌面 Chrome 和 Safari。FFmpeg 需要 libx264、AAC 和 G.711 μ-law 编码。ChromeDriver 须与本机 Chrome 版本匹配。Safari 使用系统自带的 WebDriver，并须启用远程自动化。

在 Server 工程目录（`server/`）执行以下命令。每次运行创建独立的 Compose 项目、随机凭据和数据卷，退出时删除该项目的容器和卷。验收栈使用固定的回环端口，请按顺序运行各项验收。

```sh
run_acceptance() (
  set -eu
  suite="$1"
  shift
  project="webrtsp-e2e-$(openssl rand -hex 5)"
  export AUTH_ENCRYPTION_KEY="$(openssl rand -hex 32)"
  compose() {
    docker compose --env-file /dev/null -p "$project" \
      -f tests/acceptance/compose.yaml "$@"
  }
  trap 'compose down -v' EXIT
  compose up -d --build --wait
  case "$suite" in
    playback|recordings) set -- --compose-project "$project" "$@" ;;
  esac
  python3 -u "tests/acceptance/$suite.py" "$@"
)

run_acceptance playback
```

ChromeDriver 已在 PATH 中时，可直接运行。也可传入 `--chrome-driver /path/to/chromedriver`，或设置 `CHROMEDRIVER`。可用 `--browser chrome` 或 `--browser safari` 单独运行。可用 `--skip-restarts` 跳过服务重启验证。执行 `python3 tests/acceptance/playback.py --help` 查看端口和项目名参数。

脚本启动两路持续变化的 H.264 视频，分别使用 AAC 和 G.711 音轨。脚本从浏览器读取视频尺寸、时间与出帧计数，从 MediaMTX 控制 API 查询 RTSP 会话。验收范围包含以下操作。

- 新增、查询、搜索、修改、启停和删除视频源。检查查询返回含认证信息的完整 RTSP 地址。
- 在常拉流与按需拉流间切换。对照 MediaMTX 检查无人播放时常拉流使用一条 RTSP 连接，切回按需拉流后释放连接。
- TCP 和 UDP 连接探测。检查两种浏览器的实际播放。对照 MediaMTX 确认 TCP 和 UDP 传输。
- 独立页面和跨源 iframe 播放。检查混合协议观众共享单个上游。最后一个观众退出或播放中的源被禁用后，上游会话数须归零。
- 中断并恢复视频发布。分别重启应用容器和容器内的 go2rtc 进程。检查配置恢复与双协议实际出帧。

验收栈的 HTTP、WebRTC、RTSP 和 MediaMTX 控制 API 分别通过 `127.0.0.1` 的 18080、18555、18554 和 19997 端口访问。Compose 从当前终端读取随机凭据，跳过根目录的 `.env`。各脚本首次运行时创建并登录验收管理员。手动复用已有验收卷时，可通过 `WEBRTSP_ACCEPTANCE_SESSION` 提供有效的管理员会话值。

## 断流恢复验收

准备有 Chrome 和匹配 ChromeDriver 的验收主机。在定义了 `run_acceptance` 的终端执行以下命令。脚本登录后将录像分段设为 6 秒，并将最低可用空间设为 0。

```sh
run_acceptance recovery
```

脚本在 Chrome 中打开原播放器。它暂停合成源 20 秒和 600 秒，检查 60 秒内离线提示、源恢复后 120 秒内实际出帧、同一录像任务写入带缺口的片段，以及无人观看时常拉流恢复。它也在第三方播放器制造网络中断，验证原播放器 90 秒内恢复和另一个播放器无法接管。可用 `--mode rtc --pull-mode on-demand` 验证 WebRTC 按需拉流。短时联调可使用 `--outage-seconds 20`。

跨网播放的自动恢复检查见[浏览器及故障恢复](#浏览器及故障恢复)。还应在隔离网络中分别中断控制连接和媒体上传。控制断开后核对已有推流最多保留 60 秒，禁止启动新推流。检查控制恢复前后任务 ID、上传授权、清单和观看需求。确认失效任务上传被拒绝。Server 重启后检查离线清单、Edge 自动重连以及第三方后端重新申请令牌和会话。Server 故障期间检查 Edge 本地播放和录像仍然可用。

## 设备发现验收

1. 在隔离内网中准备启用 ONVIF 的摄像机，或准备返回 ONVIF Device 和 Media 响应的模拟设备。将设备与 Baidi 部署在不同 IPv4 子网。确认管理服务可访问设备的 ONVIF 服务，并确认 go2rtc 可访问 RTSP 服务。
2. 在「视频源管理」中打开「发现设备」。输入包含设备的起始和结束 IPv4 地址。核对扫描包含首尾地址、拒绝倒置的范围，并确认扫描跨越子网边界。核对「Web 端口」、设备的「web 服务响应」标记、RTSP 端口和扫描取消。发现 ONVIF 设备后，确认系统自动依次尝试配置的默认凭据。设备不接受这些凭据时，核对手动认证提示。也要核对错误账号提示及正确账号下的主码流和子码流。
3. 选择一条码流。使用错误的 RTSP 账号预览，确认无法保存。改用正确的账号，核对完整的预览截图和地址。确认左侧立即显示「RTSP 已取帧」与端口。将 RTSP 探测端口设为另一未使用的端口，重复上述验证。填写名称，选择拉流方式并保存。在独立 MSE 页面确认实际出帧。对仅有 RTSP 服务的设备，在同一窗口填写完整地址并重复检查。
4. 保存后确认该 IP 立即从发现列表移除。停用该视频源，重启管理服务并重新扫描。确认该 IP 仍不显示，且新设备可正常发现。
5. 在隔离测试网中核对大网段。确认「正在扫描」后面的 IP 随进度更新。确认完成或取消后，状态文字清除该 IP。确认可以发现范围末尾的设备。确认普通 HTTP、其他 SOAP 服务和只接受 TCP 连接的端口均不出现在列表中。
6. 选择要求认证的设备，提交该设备的账号，点击「读取并预览主码流」。确认列表出现缩略图和 RTSP 地址。切换到另一台设备，再使用第一台设备的「添加」操作完成保存。确认界面显示成功提示，且列表移除第一台设备。
7. 扫描可响应 ONVIF 设备请求且缺少可用 ONVIF 媒体服务的设备。确认识别后列表移除该设备，发现台数同步减少。只扫描该设备时，确认扫描完成显示 0 台和「未发现设备」。

## 管理界面验收

在 ego lite 浏览器中打开管理端。使用桌面视口和 390 px 宽的视口检查以下操作。

- 桌面端收起和展开侧栏。窄屏打开导航抽屉，切换页面。按 Esc 关闭抽屉，焦点应返回打开导航按钮。
- 切换浅色和深色主题。刷新页面，确认浏览器保留所选主题。检查弹窗、状态标签和图表的颜色。
- 搜索视频源。检查无匹配结果和分页。在窄屏横向滚动表格，确认更多操作按钮仍可用。
- 用键盘打开更多操作，从菜单预览合成视频源，确认画面出帧。检查开始录像、编辑、启停、连接测试、播放地址和删除。
- 检查视频编码、分辨率和音频编码分列显示。点击 RTSP 地址复制按钮，检查剪贴板中的完整地址及页面上的复制提示。
- 从更多操作开始手动录像，检查启动提示。会话尚未开始写入时，列表显示「待录像」。开始写入后，列表自动切换为「录像中」。从同一菜单结束手动录像。仅有滚动录像时仍可开始手动录像。结束手动录像后，滚动录像继续运行。
- 打开新增视频源弹窗。提交空表单，确认页面提示必填项。补全表单后保存，再在列表中查找新记录。
- 导出全部本机视频源并检查 JSON 内容。导入包含新源和重复 Token 的文件，核对成功和失败数量，确认同 Token 源的配置保持原值。导入无效 JSON，确认页面显示错误。
- 验证根路径及多级子路径下的页面、静态资源、登录跳转和独立播放器。在子路径环境中，将带前缀的入口传给验收脚本的 `--url` 参数，例如 `--url http://127.0.0.1:18080/site/media`。
- 打开 Dashboard。等待两次采样，确认管理进程 CPU、常驻内存和容器网卡上下行有读数。播放一路视频，核对流量变化。将录像硬盘总容量与容器内 `df -B1 /recordings` 对照。

## 录像验收

在定义了 `run_acceptance` 的终端执行以下命令。脚本登录后将录像分段设为 6 秒，并将最低可用空间设为 0。

```sh
run_acceptance recordings
```

脚本验证同源手动与滚动录像并行并共用一条 RTSP 上游、拒绝重复手动录像、文件按类型和时间筛选、录像时的播放客户端计数、MP4 解码、G.711 转 AAC、Range 请求、下载响应和服务重启后的续录。Chrome 和 Safari 验证 WebRTC、MSE 实时播放、录像回放及进度跳转。只验证录像接口时，执行 `run_acceptance recordings --browser`。增加 `--full-segment` 可等待 30 分钟自然分段。

在 ego lite 检查 Dashboard 的浅色和深色主题。将视口设为 390 px，检查录像管理页面的表格滚动和抽屉导航。按 Esc 后，焦点应返回导航按钮。

## 视频源筛选与系统设置验收

- 组合启用、拉流及录像状态筛选。核对匹配条数和分页。复制 RTSP 地址并核对剪贴板中的地址与认证信息。
- 筛选录像会话。结束单路录像，核对其他录像继续写入。
- 保存系统设置并重启服务。核对设置仍存在。恢复默认值并核对页面与实际行为。
- 将「对外播放地址」保存为不同于管理端的域名。重启后，从原管理地址登录，确认可继续修改设置。

## 录像管理表格与多选验收

- 准备超过一页的会话和文件。逐个检查匹配条数、前后翻页、每页条数选择及筛选后返回首页。
- 在桌面和窄屏打开长列表。滚动表格并确认表头和分页保持可见，浏览器页面无纵向滚动条。
- 在录像文件页分别设置和清除开始、结束时间。检查时间与类型筛选可组合。
- 跨搜索结果选择多个视频源。打开「仅看已选」检查选中项。批量开启或关闭滚动录像，确认其他源的开关保持原值。

## 媒体服务验收

在 `server/` 执行。使用空白 Edge 实例。脚本会创建和删除视频源。见[验收记录](MediaAcceptance.md)。

```sh
pnpm --dir ../edge/server run build
pnpm --dir server run build
node --test tests/acceptance/media-services.test.mjs
(
  set -eu
  id=$(docker run --rm -d -e AUTH_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
    -p 127.0.0.1:18881:8080 -p 127.0.0.1:18854:8556 baidi-edge:1.1.0)
  trap 'docker stop "$id"' EXIT
  curl --retry 20 --retry-delay 1 --retry-connrefused -fsS http://127.0.0.1:18881/ >/dev/null
  python3 tests/acceptance/media-engine.py --edge http://127.0.0.1:18881 --rtsp 127.0.0.1:18854
)
```

第一组使用两个 Edge 和两个 Cloud 夹具，覆盖多目标权限、直播与回放隔离、跨日查询、Range、下载、撤权和节点状态。第二组使用固定 Edge 镜像与固定 go2rtc 补丁，覆盖 MP4 兼容文件、离线转码、循环播放、替换失败回滚、外部 RTSP 认证、客户端统计和删除清理。
