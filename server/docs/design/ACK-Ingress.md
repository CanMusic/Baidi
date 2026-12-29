# Changfeng Server Ingress

Server 使用仓库中的 `server/deploy/ack/ingress.yaml`。清单包含 Server Deployment、ClusterIP Service、数据 PVC 和 Nginx Ingress。它配置 `/webrtsp` 前缀、上传请求体上限、关闭请求缓冲和长连接超时。

部署前完成以下准备：

1. 构建并推送 Server 镜像到清单使用的 ACR 地址，更新镜像标签。
2. 将清单中的 hostPath 指向部署节点上现有的 Changfeng TOTP 文件，确保 UID 1000 可读。
3. 确认 TLS 域名 `changfeng.space365.cc` 已由现有 Ingress 控制器配置。
4. 应用清单并检查 `/webrtsp/api/health` readiness。
5. 使用 Changfeng 验证码登录，在 Server 管理界面登记 Edge 节点。
6. 在内网 Edge 配置 Server 基础地址、节点 ID 和节点密钥，验证节点在线并发布一路源。
7. 按 [播放集成](../integration/Playback.md) 验证 iframe 和 HLS 播放器。

Edge 使用出站 WSS 控制连接和 HTTPS PUT 上传，因此内网侧不需要公网入站端口。公网 HTTPS 证书默认必须通过 Edge 验证。推流协议细节见 [PushProtocol.md](../integration/PushProtocol.md)。

## Server 启动时的 TOTP 故障

原 `1.1.0` 镜像在 `database.ready` 后退出，若 `startup.failed` 堆栈从 `auth.js:52:19`、`auth.js:96:5` 开始，表示读取或校验 Changfeng TOTP 文件失败。先在 ACK 上下文检查实际部署和 Pod 所在节点。以下命令只输出节点、卷来源和容器挂载位置。

```sh
kubectl -n changfeng get pods -l app=webrtsp -o wide
kubectl -n changfeng get deploy webrtsp -o jsonpath='{range .spec.template.spec.volumes[*]}{.name}{"\t"}{.hostPath.path}{"\n"}{end}'
kubectl -n changfeng get deploy webrtsp -o jsonpath='{range .spec.template.spec.containers[?(@.name=="app")].volumeMounts[*]}{.name}{"\t"}{.mountPath}{"\n"}{end}'
```

1. 核对 `totp` 卷。仅替换旧 Cloud 镜像时，需补齐[部署清单](../../deploy/ack/ingress.yaml)中的 `volumes` 和 `volumeMounts`。`hostPath.path` 指向工作节点上的实际文件，`mountPath` 固定为 `/home/node/.config/totp/secret`。原镜像还需确认容器的 `HOME` 为 `/home/node`。
2. 在 Pod 所在的工作节点执行 `sudo stat -Lc '%F uid=%u gid=%g mode=%a' /home/node/.config/totp/secret`。按实际 `hostPath.path` 替换路径。确认它是普通文件，UID 1000、GID 1000 具备读取权限。所有可调度节点均需提供同一份文件。
3. 文件使用已绑定的 Changfeng TOTP Base32 密钥。去掉首尾空白和末尾填充后至少 26 个字符，字符集为 `A–Z`、`2–7`，大小写均可。请勿打印或发送密钥。六位动态验证码、二维码地址和旧 Cloud 的 `AUTH_ENCRYPTION_KEY` 均不能用作该文件。
4. 修改清单后按[部署说明](Deployment.md#先升级-server)应用。若只修正了节点文件，执行 `kubectl -n changfeng rollout restart deployment/webrtsp` 以重新挂载文件。检查 `kubectl -n changfeng rollout status deployment/webrtsp` 和 `system.ready`，再用原验证码验证登录。

包含诊断修复的镜像在 `startup.failed` 的 `exception.code` 中区分 `ENOENT`（文件缺失）、`EACCES`（权限不足）、`EISDIR`（挂载成目录）和 `TOTP_SECRET_INVALID`（密钥格式无效）。
