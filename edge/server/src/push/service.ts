import { randomUUID } from 'node:crypto';
import { startHeartbeat } from '../core/heartbeat.js';
import { Faults, diagnostic } from '../core/logger.js';
import type { FastifyBaseLogger } from 'fastify';
import { WebSocket } from 'ws';
import { ApiError } from '../core/http.js';
import type { Reachability } from '../streams/reachability.js';
import type { Recordings } from '../recordings/service.js';
import { RemoteRecordings } from './recordings.js';
import type { Engine } from '../streams/engine.js';
import { engineName, type Stream, type StreamStore } from '../streams/store.js';
import { PushStore, defaultTarget, emptyConfig, secret, uuid, type PushConfig, type PushTarget } from './store.js';
import { messages, upload, type Failure } from './media.js';

interface Job {
  sourceId: string;
  uploadToken: string;
  cancel: AbortController;
  running: boolean;
  retention?: NodeJS.Timeout;
}

class TargetConnection {
  private config: PushConfig = { ...emptyConfig };
  private socket?: WebSocket;
  private legacy = false;
  private manifest = '';
  private readonly remote: RemoteRecordings;
  private retry?: NodeJS.Timeout;
  private readonly faults = new Faults();
  private delay = 1000;
  private error?: string;
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, Failure>();

  /** 创建单个 Cloud 的连接状态和任务集合。 */
  constructor(private readonly id: string, private readonly store: PushStore,
    private readonly streams: StreamStore, private readonly engine: Engine,
    private readonly rtspUrl: string, private readonly logger: FastifyBaseLogger,
    recordings?: Recordings, private readonly camera?: Reachability) {
    this.remote = new RemoteRecordings(id, recordings, () => this.config,
      (token, version) => this.store.exports(this.id).grants.some(item => item.token === token && item.playback && item.playbackVersion === version) && Boolean(this.streams.get(token) && !this.streams.get(token)?.deleting),
      message => this.send(message));
  }

  /** 恢复目标配置，解密失败时保留其他目标和 Edge 本地功能。 */
  start() {
    try {
      const { id: _id, name: _name, ...config } = this.store.target(this.id) ?? { ...emptyConfig, id: this.id, name: this.id };
      this.config = config;
      if (this.config.enabled) this.connect();
    } catch {
      this.error = 'Could not read the publishing configuration. Check the instance key or reconfigure publishing.';
      this.logger.error({ event: 'push.config.failed', targetId: this.id }, this.error);
    }
  }

  /** 返回不含节点密钥的连接和任务状态。 */
  status() {
    const { token, ...settings } = this.config;
    const active = [...this.jobs.values()].filter(job => job.running).map(job => job.sourceId);
    const [failure] = this.failures;
    const error = this.error ?? (failure && failure[0] + '：' + messages[failure[1]]);
    return { ...settings, hasToken: Boolean(token), connected: this.connected, active, error };
  }

  /** 保存推流连接参数并按新配置重连。 */
  configure(next: PushConfig) {
    this.disconnect();
    this.config = next;
    this.legacy = false;
    this.error = undefined;
    this.failures.clear();
    this.logger.info({ event: 'push.config.updated', enabled: next.enabled, nodeId: next.nodeId }, 'Publishing configuration updated');
    if (next.enabled) this.connect();
    return this.status();
  }

  /** 判断已识别的视频编码是否无法直接推流。 */
  private unsupported(stream: Stream) {
    const video = this.engine.status(stream).videoCodec;
    return video && !/^H\.?264$/i.test(video);
  }

  /** 获取可发布的视频源和清单版本。 */
  exports() {
    const { grants, version } = this.store.exports(this.id);
    const selected = new Map(grants.map(item => [item.token, item]));
    const items = this.streams.all().map(/** 整理可发布视频源的状态。 */ stream => ({
      token: stream.token, name: stream.name, enabled: stream.enabled, exported: selected.get(stream.token)?.live ?? false, playback: selected.get(stream.token)?.playback ?? false,
      unsupported: this.unsupported(stream) || this.failures.get(stream.token) === 'UNSUPPORTED_VIDEO' || undefined,
    }));
    return { version, items };
  }

  /** 按清单版本更新允许推流的视频源。 */
  setExports(sources: unknown, version: unknown, preservePlayback: boolean) {
    this.store.setExports(sources, version, /** 确认视频源存在且编码受支持。 */ grant => {
      const stream = this.streams.get(grant.token);
      if (!stream || stream.deleting) throw new ApiError(400, 'INVALID_INPUT', 'Select a local stream.');
      if (grant.live && this.unsupported(stream)) throw new ApiError(400, 'UNSUPPORTED_VIDEO', messages.UNSUPPORTED_VIDEO);
    }, this.id, preservePlayback);
    this.refresh();
    return this.exports();
  }

  /** 在视频源变更时刷新清单及相关任务。 */
  sourceChanged(token: string, deleted: boolean, mediaChanged = false) {
    if (deleted || mediaChanged) this.failures.delete(token);
    this.refresh(mediaChanged ? token : undefined);
  }

  /** 释放推流配置模块持有的资源。 */
  close() {
    this.disconnect();
  }

  /** 判断控制连接是否已经打开。 */
  private get connected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** 建立节点控制通道并监听心跳和任务指令。 */
  private connect() {
    const { url, nodeId, token, ignoreCertificateErrors } = this.config;
    const address = url.replace(/^http/, 'ws') + '/api/push/streams/control' + (this.legacy ? '' : '/v2');
    const socket = this.socket = new WebSocket(address, {
      headers: { 'X-WebRTSP-Node': nodeId, 'X-WebRTSP-Token': token },
      rejectUnauthorized: !ignoreCertificateErrors, handshakeTimeout: 5000, maxPayload: 16384, perMessageDeflate: false,
    });
    socket.on('open', /** 连接成功后重置退避并上报清单。 */ () => {
      if (this.socket !== socket) return;
      this.error = undefined;
      this.manifest = '';
      this.delay = 1000;
      const restored = this.faults.recover('control');
      this.logger.info({ event: restored ? 'push.control.recovered' : 'push.control.connected', nodeId, ...restored },
        restored ? 'Publishing control connection restored' : 'Publishing control connection established');
      this.refresh();
      const heartbeat = startHeartbeat(socket, 15_000);
      socket.once('close', () => clearInterval(heartbeat));
    });
    socket.on('message', /** 只接受当前连接的文本控制消息。 */ (data, binary) => {
      if (this.socket !== socket || !this.connected) return;
      if (binary) return socket.terminate();
      let input;
      try { input = JSON.parse(data.toString()); } catch { return; }
      if (input && typeof input === 'object') {
        if (!this.legacy && this.remote.handle(input, socket)) return;
        this.control(input);
      }
    });
    let reason: string | undefined;
    socket.on('error', /** 记录本次断线原因并处理认证拒绝。 */ error => {
      if (this.socket !== socket) return;
      if (!this.legacy && error.message === 'Unexpected server response: 404') {
        reason = 'V2_NOT_FOUND';
        return;
      }
      const denied = /Unexpected server response: 40[13]/.test(error.message);
      this.error = denied ? 'Edge authentication failed. Check the Edge ID and secret.' : 'Could not connect to the publishing server. Check its URL, the network, and the certificate.';
      if (denied) this.stopAll();
      // error 后必有 close。保留原因，由 close 统一上报，避免同一次断线重复报警。
      reason = denied ? 'AUTH_DENIED' : diagnostic(error).code;
    });
    socket.on('close', /** 保留运行中的任务并按退避时间重连。 */ code => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.remote.disconnect();
      if (reason === 'V2_NOT_FOUND') {
        this.legacy = true;
        this.connect();
        return;
      }
      if (code === 4003 || code === 1008) this.stopAll();
      this.error ??= 'Publishing control connection dropped. Reconnecting…';
      const report = this.faults.fail('control', reason ?? String(code));
      if (report) this.logger.warn({ event: 'push.control.failed', nodeId, code, reason, ...report }, this.error);
      // 只有 Cloud 明确确认复用同一个任务时才能取消保留期限。
      for (const [id, job] of this.jobs) {
        if (!job.running) this.stop(id);
        else job.retention ??= setTimeout(() => this.stop(id), 60000).unref();
      }
      this.retry = setTimeout(/** 重新连接时优先协商新版协议。 */ () => { this.legacy = false; this.connect(); }, this.delay).unref();
      this.delay = Math.min(this.delay * 2, 15000);
    });
  }

  /** 取消重连定时器并终止旧连接和任务。 */
  private disconnect() {
    this.faults.recover('control');
    clearTimeout(this.retry);
    this.stopAll();
    this.remote.disconnect();
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
    this.delay = 1000;
  }

  /** 同步独立权限和媒体状态，停止已失效的任务。 */
  refresh(changed?: string) {
    this.remote.revalidate();
    const { grants } = this.store.exports(this.id);
    const sources = grants.flatMap(/** 合并授权和当前源状态并过滤失效项。 */ ({ token, live, playback, playbackVersion }) => {
      const stream = this.streams.get(token);
      if (!stream || stream.deleting) return [];
      if (this.legacy && (!stream.enabled || !live)) return [];
      return [{ id: token, name: stream.name, live, playback, playbackVersion, enabled: stream.enabled,
        camera: this.camera?.status(stream) ?? 'unknown', media: this.engine.status(stream).state }];
    });
    const selected = new Set(sources.filter(source => source.enabled && source.live).map(source => source.id));
    for (const [id, job] of this.jobs) {
      if (!selected.has(job.sourceId)) this.stop(id);
      else if (job.sourceId === changed) {
        this.stop(id);
        this.report(job.sourceId, id, 'SOURCE_UNAVAILABLE');
      }
    }
    for (const token of this.failures.keys()) if (!selected.has(token)) this.failures.delete(token);
    if (!this.connected) return;
    if (this.legacy) {
      this.send({ type: 'sources', sources: sources.map(({ id, name }) => ({ id, name })) });
      return;
    }
    const snapshot = JSON.stringify(sources);
    if (snapshot === this.manifest) return;
    this.manifest = snapshot;
    const revision = randomUUID();
    const size = 64;
    for (let start = 0; start < Math.max(1, sources.length); start += size) {
      this.send({ type: 'sources.v2', revision, part: start / size, final: start + size >= sources.length,
        sources: sources.slice(start, start + size) });
    }
  }

  /** 将控制消息发送给当前连接。 */
  private send(message: object) {
    if (this.connected) this.socket!.send(JSON.stringify(message));
  }

  /** 校验控制消息并执行推流任务的启动、恢复或停止。 */
  private control(input: Record<string, unknown>) {
    const { type, sourceId, streamId, uploadToken, resume } = input;
    if (typeof streamId !== 'string' || !uuid.test(streamId)) return;
    if (type === 'stop') return this.stop(streamId);
    if (type !== 'start' || typeof sourceId !== 'string' || typeof uploadToken !== 'string' || !secret.test(uploadToken)) return;
    const existing = this.jobs.get(streamId);
    if (existing) {
      if (existing.sourceId !== sourceId || existing.uploadToken !== uploadToken) return;
      clearTimeout(existing.retention);
      existing.retention = undefined;
      if (existing.running) this.report(sourceId, streamId);
      return;
    }
    if (resume) return this.report(sourceId, streamId, 'TASK_MISSING');
    const stream = this.streams.get(sourceId);
    if (!stream?.enabled || !this.store.exports(this.id).tokens.includes(sourceId)) return this.report(sourceId, streamId, 'SOURCE_UNAVAILABLE');
    for (const [id, job] of this.jobs) if (job.sourceId === sourceId) this.stop(id);
    const job: Job = { sourceId, uploadToken, running: false, cancel: new AbortController() };
    this.jobs.set(streamId, job);
    const url = new URL(engineName(stream), this.rtspUrl.replace(/\/?$/, '/'));
    void upload(this.config, streamId, uploadToken, url.href, job.cancel.signal, /** 当前任务开始上传后清除故障。 */ () => {
      if (this.jobs.get(streamId) !== job) return;
      job.running = true;
      this.failures.delete(sourceId);
      this.report(sourceId, streamId);
    }).catch(() => 'UPLOAD_FAILED' as const).then(/** 忽略过期任务的退出通知。 */ code => {
      if (this.jobs.get(streamId) !== job) return;
      this.stop(streamId);
      this.failures.set(sourceId, code);
      this.report(sourceId, streamId, code);
    });
  }

  /** 向 Cloud 上报任务状态并合并重复失败。 */
  private report(sourceId: string, streamId: string, code?: Failure) {
    const key = 'source:' + sourceId;
    if (code) {
      const report = this.faults.fail(key, code);
      if (report) this.logger.warn({ event: 'push.failed', sourceId, streamId, code, ...report }, messages[code]);
    } else {
      const restored = this.faults.recover(key);
      this.logger.info({ event: 'push.started', sourceId, streamId, ...restored }, restored ? 'Publishing resumed' : 'Publishing job started');
    }
    this.send({ type: 'status', sourceId, streamId, state: code ? 'error' : 'running', code });
  }

  /** 取消指定上传任务并清理保留期限。 */
  private stop(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);
    clearTimeout(job.retention);
    job.cancel.abort();
    if (job.running) this.logger.info({ event: 'push.stopped', streamId: id }, 'Publishing job stopped');
  }

  /** 结束全部推流任务。 */
  private stopAll() {
    for (const id of this.jobs.keys()) this.stop(id);
  }
}


export class PushService {
  private readonly store: PushStore;
  private readonly connections = new Map<string, TargetConnection>();

  /** 打开目标存储，并保留旧版管理接口使用的默认连接。 */
  constructor(path: string, key: Buffer, private readonly streams: StreamStore, private readonly engine: Engine,
    private readonly rtspUrl: string, private readonly logger: FastifyBaseLogger, private readonly recordings?: Recordings,
    private readonly camera?: Reachability) {
    this.store = new PushStore(path, key);
  }

  /** 独立启动每个已配置目标。 */
  start() {
    for (const id of new Set([defaultTarget, ...this.store.targetIds()])) this.connection(id).start();
  }

  /** 返回默认目标状态。 */
  status() { return this.connection(defaultTarget).status(); }

  /** 更新旧版接口对应的默认目标。 */
  configure(input: Record<string, unknown>) {
    let current = emptyConfig;
    try { current = this.store.read(); } catch { /* 新凭据可恢复无法解密的旧配置。 */ }
    return this.connection(defaultTarget).configure(this.store.save(input, current));
  }

  /** 返回目标名称和连接状态，省略凭据。 */
  targets() {
    return this.store.targetIds().map(id => this.targetStatus(id));
  }

  /** 新建或修改指定目标，独立重启其控制连接。 */
  configureTarget(id: string | undefined, input: Record<string, unknown>) {
    let current: PushTarget | undefined;
    if (id) {
      this.requireTarget(id);
      current = this.store.target(id);
    }
    const next = this.store.saveTarget(input, current);
    const { id: targetId, name: _name, ...config } = next;
    this.connection(targetId).configure(config);
    return this.targetStatus(next.id);
  }

  /** 终止目标任务并删除连接配置和发布清单。 */
  removeTarget(id: string) {
    this.requireTarget(id);
    this.store.removeTarget(id);
    this.connections.get(id)?.close();
    this.connections.delete(id);
  }

  /** 获取默认或指定目标的发布清单。 */
  exports(id = defaultTarget) {
    if (id !== defaultTarget) this.requireTarget(id);
    return this.connection(id).exports();
  }

  /** 更新指定目标的清单并刷新其任务。 */
  setExports(sources: unknown, version: unknown, id?: string) {
    if (id) this.requireTarget(id);
    return this.connection(id ?? defaultTarget).setExports(sources, version, id === undefined);
  }

  /** 撤销被删除源的发布权限并刷新所有目标。 */
  sourceChanged(token: string, deleted: boolean, mediaChanged = false) {
    if (deleted) this.store.remove(token);
    for (const connection of this.connections.values()) connection.sourceChanged(token, deleted, mediaChanged);
  }

  /** 上报当前探测和拉流状态。 */
  refresh() {
    for (const connection of this.connections.values()) connection.refresh();
  }

  /** 关闭控制连接和共享存储。 */
  close() {
    for (const connection of this.connections.values()) connection.close();
    this.store.close();
  }

  /** 读取已配置目标的状态。 */
  private targetStatus(id: string) {
    return { id, name: this.store.targetName(id) ?? id, ...this.connection(id).status() };
  }

  /** 拒绝访问不存在的目标。 */
  private requireTarget(id: string) {
    if (!this.store.targetIds().includes(id)) throw new ApiError(404, 'PUSH_TARGET_NOT_FOUND', 'Publishing target not found.');
  }

  /** 为每个目标复用独立的连接和任务集合。 */
  private connection(id: string) {
    let connection = this.connections.get(id);
    if (!connection) {
      connection = new TargetConnection(id, this.store, this.streams, this.engine, this.rtspUrl, this.logger, this.recordings, this.camera);
      this.connections.set(id, connection);
    }
    return connection;
  }
}
