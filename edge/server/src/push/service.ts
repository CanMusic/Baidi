import { startHeartbeat } from '../core/heartbeat.js';
import { Faults, diagnostic } from '../core/logger.js';
import type { FastifyBaseLogger } from 'fastify';
import { WebSocket } from 'ws';
import { ApiError } from '../core/http.js';
import type { Engine } from '../streams/engine.js';
import { engineName, type Stream, type StreamStore } from '../streams/store.js';
import { PushStore, secret, uuid, type PushConfig } from './store.js';
import { messages, upload, type Failure } from './media.js';

interface Job {
  sourceId: string;
  uploadToken: string;
  cancel: AbortController;
  running: boolean;
  retention?: NodeJS.Timeout;
}

export class PushService {
  private readonly store: PushStore;
  private config: PushConfig = { enabled: false, url: '', nodeId: '', token: '', ignoreCertificateErrors: false };
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private readonly faults = new Faults();
  private delay = 1000;
  private error?: string;
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, Failure>();

  /** 打开推流配置库，延迟到 start 时再读取凭据并连接 Cloud。 */
  constructor(path: string, key: Buffer, private readonly streams: StreamStore, private readonly engine: Engine,
    private readonly rtspUrl: string, private readonly logger: FastifyBaseLogger) {
    this.store = new PushStore(path, key);
  }

  /** 读取节点配置，在启用推流时连接 Cloud。 */
  start() {
    try {
      this.config = this.store.read();
      if (this.config.enabled) this.connect();
    } catch {
      this.error = 'Could not read the publishing configuration. Check the instance key or reconfigure publishing.';
      this.logger.error({ event: 'push.config.failed' }, this.error);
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
  configure(input: Record<string, unknown>) {
    const next = this.store.save(input, this.config);
    this.disconnect();
    this.config = next;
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
    const { tokens, version } = this.store.exports();
    const selected = new Set(tokens);
    const items = this.streams.all().map(/** 整理可发布视频源的状态。 */ stream => ({
      token: stream.token, name: stream.name, enabled: stream.enabled, exported: selected.has(stream.token),
      unsupported: this.unsupported(stream) || this.failures.get(stream.token) === 'UNSUPPORTED_VIDEO' || undefined,
    }));
    return { version, items };
  }

  /** 按清单版本更新允许推流的视频源。 */
  setExports(sources: unknown, version: unknown) {
    this.store.setExports(sources, version, /** 确认视频源存在且编码受支持。 */ token => {
      const stream = this.streams.get(token);
      if (!stream) throw new ApiError(400, 'INVALID_INPUT', 'Select a local stream.');
      if (this.unsupported(stream)) throw new ApiError(400, 'UNSUPPORTED_VIDEO', messages.UNSUPPORTED_VIDEO);
    });
    this.refresh();
    return this.exports();
  }

  /** 在视频源变更时刷新清单及相关任务。 */
  sourceChanged(token: string, deleted: boolean, mediaChanged = false) {
    if (deleted) this.store.remove(token);
    if (deleted || mediaChanged) this.failures.delete(token);
    this.refresh(mediaChanged ? token : undefined);
  }

  /** 释放推流配置模块持有的资源。 */
  close() {
    this.disconnect();
    this.store.close();
  }

  /** 判断控制连接是否已经打开。 */
  private get connected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** 建立节点控制通道并监听心跳和任务指令。 */
  private connect() {
    const { url, nodeId, token, ignoreCertificateErrors } = this.config;
    const address = url.replace(/^http/, 'ws') + '/api/push/streams/control';
    const socket = this.socket = new WebSocket(address, {
      headers: { 'X-WebRTSP-Node': nodeId, 'X-WebRTSP-Token': token },
      rejectUnauthorized: !ignoreCertificateErrors, handshakeTimeout: 5000, maxPayload: 16384, perMessageDeflate: false,
    });
    socket.on('open', /** 连接成功后重置退避并上报清单。 */ () => {
      if (this.socket !== socket) return;
      this.error = undefined;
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
      if (input && typeof input === 'object') this.control(input);
    });
    let reason: string | undefined;
    socket.on('error', /** 记录本次断线原因并处理认证拒绝。 */ error => {
      if (this.socket !== socket) return;
      const denied = /Unexpected server response: 40[13]/.test(error.message);
      this.error = denied ? 'Edge authentication failed. Check the Edge ID and secret.' : 'Could not connect to the publishing server. Check its URL, the network, and the certificate.';
      if (denied) this.stopAll();
      // error 后必有 close。保留原因，由 close 统一上报，避免同一次断线重复报警。
      reason = denied ? 'AUTH_DENIED' : diagnostic(error).code;
    });
    socket.on('close', /** 保留运行中的任务并按退避时间重连。 */ code => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      if (code === 4003 || code === 1008) this.stopAll();
      this.error ??= 'Publishing control connection dropped. Reconnecting…';
      const report = this.faults.fail('control', reason ?? String(code));
      if (report) this.logger.warn({ event: 'push.control.failed', nodeId, code, reason, ...report }, this.error);
      // 只有 Cloud 明确确认复用同一个任务时才能取消保留期限。
      for (const [id, job] of this.jobs) {
        if (!job.running) this.stop(id);
        else job.retention ??= setTimeout(() => this.stop(id), 60000).unref();
      }
      this.retry = setTimeout(() => this.connect(), this.delay).unref();
      this.delay = Math.min(this.delay * 2, 15000);
    });
  }

  /** 取消重连定时器并终止旧连接和任务。 */
  private disconnect() {
    this.faults.recover('control');
    clearTimeout(this.retry);
    this.stopAll();
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
    this.delay = 1000;
  }

  /** 同步可用来源并停止已失效的任务。 */
  private refresh(changed?: string) {
    const sources = this.store.exports().tokens.flatMap(/** 仅上报当前已启用的源。 */ id => {
      const stream = this.streams.get(id);
      return stream?.enabled ? [{ id, name: stream.name }] : [];
    });
    const selected = new Set(sources.map(source => source.id));
    for (const [id, job] of this.jobs) {
      if (!selected.has(job.sourceId)) this.stop(id);
      else if (job.sourceId === changed) {
        this.stop(id);
        this.report(job.sourceId, id, 'SOURCE_UNAVAILABLE');
      }
    }
    for (const token of this.failures.keys()) if (!selected.has(token)) this.failures.delete(token);
    if (this.connected) this.socket!.send(JSON.stringify({ type: 'sources', sources }));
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
    if (!stream?.enabled || !this.store.exports().tokens.includes(sourceId)) return this.report(sourceId, streamId, 'SOURCE_UNAVAILABLE');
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
    if (this.connected) this.socket!.send(JSON.stringify({ type: 'status', sourceId, streamId, state: code ? 'error' : 'running', code }));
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
