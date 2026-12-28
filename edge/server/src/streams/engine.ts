import { StreamMonitor } from './monitor.js';
import { EngineClient, invalidResponse } from './client.js';
import { diagnoseVideo, readVideo, type VideoReceiver } from './video.js';
import { Faults } from '../core/logger.js';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { DiagnosticFailure, failureDetails } from '../core/diagnostics.js';
import { ApiError } from '../core/http.js';
import { type EngineStream, emptyMedia, isObjectRecord, parseEngineStream, readMedia } from './media.js';
import { type Stream, type StreamStore, engineName } from './store.js';

const maxConcurrentProbes = 4;
const streamPath = '/api/streams';
const preloadPath = '/api/preload';

type LogContext = Record<string, string>;
type SyncFailure = (operation: string, method: string, endpoint: string, error: unknown, source?: string) => void;

export class Engine {
  private readonly monitor: StreamMonitor;
  private readonly client: EngineClient;

  private readonly verificationSources = new Set<string>();
  private readonly probeOccupants = new Map<string, number>();
  private readonly activeProbes = new Set<Promise<unknown>>();
  private settling = false;
  private readonly faults = new Faults();
  private syncFailures = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private ready = false;

  /** 校验引擎地址并绑定本地视频源仓库。 */
  constructor(address: string, private readonly store: StreamStore, private readonly logger: FastifyBaseLogger,
    private readonly parallelRtspProbes = false, private readonly mediaDirectory?: string) {
    this.monitor = new StreamMonitor(logger);
    this.client = new EngineClient(address);
  }

  /** 判断是否已连接流媒体引擎。 */
  get online() {
    return this.ready;
  }

  /** 返回最近一次成功获取的引擎版本。 */
  get version() {
    return this.client.version;
  }

  /** 串行同步媒体引擎，并按操作和来源汇总故障。 */
  sync(context: LogContext = {}) {
    return this.runSerial(/** 串行应用快照并核对上轮未恢复的故障。 */ async () => {
      const failures = new Set<string>();
      /** 按操作和视频源合并同步故障。 */
      const report: SyncFailure = (operation, method, endpoint, error, source) => {
        const key = operation + ':' + (source ?? '');
        const details = failureDetails(error);
        const reason = JSON.stringify(details);
        failures.add(key);
        const summary = this.faults.fail(key, reason);
        if (!summary) return;
        this.logger.warn({ ...summary, ...context, operation, engineMethod: method, endpoint, source, ...details }, 'Could not sync with the streaming engine');
      };
      try {
        await this.syncStreams(report);
      } finally {
        for (const key of this.syncFailures) {
          if (failures.has(key)) continue;
          if (!this.ready) failures.add(key);
          else this.logger.info({ event: 'stream.sync.recovered', key, ...this.faults.recover(key) }, 'Streaming engine sync recovered');
        }
        this.syncFailures = failures;
      }
    });
  }

  /** 读取快照。读取失败时清除过期的状态样本，禁止用空快照触发重新注册。 */
  private async readSnapshot(report: SyncFailure) {
    let raw: Record<string, unknown>;
    try {
      const response = await this.client.call('GET');
      if (!isObjectRecord(response)) throw invalidResponse();
      raw = response;
    } catch (error) {
      report('stream.list', 'GET', streamPath, error);
      this.ready = false;
      this.client.resetVersion();
      this.monitor.reset();
      return;
    }
    if (!this.ready) this.logger.info({ event: 'stream.connected' }, 'Connected to the streaming engine');
    this.ready = true;
    this.client.refreshVersion();
    return raw;
  }

  /** 对比引擎快照与本地配置，应用注册、删除和常拉流变更。 */
  private async syncStreams(report: SyncFailure) {
    const raw = await this.readSnapshot(report);
    if (!raw) return;

    const streams = this.store.all();
    const keys = new Set(streams.map(engineName));
    const enabled = new Map(streams.filter(stream => stream.enabled).map(stream => [engineName(stream), stream]));
    // 保留格式异常的条目，防止异常采样覆盖已注册的视频源。
    const found = new Map(Object.entries(raw).map(([key, value]) => [key, parseEngineStream(value)]));
    const preloads = await this.removeUnusedPreloads(found, enabled, report);
    for (const key of found.keys()) {
      if (!this.managed(key) || enabled.has(key) || this.probeOccupants.has(key) ||
        this.verificationSources.has(key)) continue;
      try {
        await this.client.call('DELETE', { src: key });
        found.delete(key);
      } catch (error) {
        report('stream.remove', 'DELETE', streamPath, error, key);
      }
    }

    for (const [key, stream] of enabled) {
      if (found.has(key)) {
        if (!found.get(key)) report('stream.sample', 'GET', streamPath, invalidResponse(), key);
        continue;
      }
      try {
        await this.register(key, stream);
        found.set(key, {});
        this.logger.info({ event: 'stream.registered', sourceId: stream.token }, 'Stream synced');
      } catch (error) {
        report('stream.register', 'PUT', streamPath, error, key);
      }
    }

    this.monitor.update(found, enabled, keys);

    if (!preloads) return;
    for (const [key, stream] of enabled) {
      if (stream.pullMode !== 'always' || !found.get(key) || preloads.has(key)) continue;
      try {
        await this.client.call('PUT', { src: key, video: '', audio: '' }, 8000, preloadPath);
        this.logger.info({ event: 'stream.preload', sourceId: stream.token }, 'Started continuous pulling');
      } catch (error) {
        report('preload.start', 'PUT', preloadPath, error, key);
      }
    }
  }

  /** 返回最近一次采样得到的播放状态。 */
  status(stream: Stream) {
    return this.monitor.status(stream);
  }

  /** 检查目标源在本次引擎快照中是否可用。 */
  available(stream: Stream) {
    return this.monitor.available(stream);
  }

  /** 检查引擎能否在授权撤销时清理播放连接。 */
  async supportsManagedPeers() {
    try {
      const info = await this.client.call('GET', undefined, 2500, '/api') as { webrtsp_peer_cleanup?: boolean };
      return info.webrtsp_peer_cleanup === true;
    } catch {
      return false;
    }
  }

  /** 构造已登记视频源的媒体连接地址。 */
  websocket(stream: Stream) {
    return this.sourceWebsocket(engineName(stream));
  }

  /** 将引擎地址转换为指定媒体源的信令地址。 */
  private sourceWebsocket(key: string) {
    const url = new URL('/api/ws', this.client.address);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('src', key);
    return url;
  }

  /** 限制并发探测数量并跟踪尚未结束的任务。 */
  async probe(saved: Stream, options: Partial<Pick<Stream, 'transport' | 'rtspUrl'>>, context: LogContext = {}) {
    if (this.settling || this.activeProbes.size >= maxConcurrentProbes) {
      return { ok: false, message: 'Connection testing is busy. Try again shortly.', ...emptyMedia };
    }
    /** 使用当前配置和临时参数执行一次连接探测。 */
    const run = () => this.runProbe(saved, options, context);
    // 单独安装的 go2rtc 可能没有镜像内置版本的注册表锁。
    const operation = this.parallelRtspProbes ? run() : this.runSerial(run);
    this.activeProbes.add(operation);
    try {
      return await operation;
    } finally {
      this.activeProbes.delete(operation);
    }
  }

  /** 按连接参数决定是否临时注册视频源，并读取媒体信息。 */
  private async runProbe(saved: Stream, options: Partial<Pick<Stream, 'transport' | 'rtspUrl'>>, context: LogContext) {
    const requested = { ...saved, ...options };
    const savedKey = engineName(saved);
    const resultKey = engineName(requested);
    let reservation: { key: string; temporary: boolean } | undefined;
    let operation = 'probe.register';
    try {
      const active = await this.withProbeRegistry(/** 复用已有源或为探测保留临时注册。 */ async () => {
        const current = this.store.get(saved.token);
        const temporary = !saved.enabled || !current?.enabled || engineName(current) !== resultKey ||
          resultKey !== savedKey || !this.available(saved);
        const key = temporary ? 'webrtsp_probe_' + randomUUID() : resultKey;
        reservation = { key, temporary };
        this.probeOccupants.set(key, (this.probeOccupants.get(key) ?? 0) + 1);
        if (temporary) await this.register(key, requested);
        return reservation;
      });
      operation = 'probe.media';
      const reply = await this.client.call('GET', { src: active.key, video: '', audio: '' }, 8000);
      const stream = parseEngineStream(reply);
      if (!stream) throw invalidResponse();
      const media = readMedia(stream);
      if (!media.videoCodec && !media.audioCodec) throw new DiagnosticFailure('missing_media', 'ENGINE_NO_MEDIA');
      const current = this.store.get(saved.token);
      if (current && current.enabled === saved.enabled && current.createdAt === saved.createdAt && engineName(current) === resultKey && resultKey === savedKey) {
        this.monitor.remember(resultKey, media);
      }
      return { ok: true, message: 'RTSP connection succeeded.', ...media };
    } catch (error) {
      this.logger.info({ ...context, operation, engineMethod: operation === 'probe.media' ? 'GET' : 'PUT',
        endpoint: streamPath, source: savedKey, ...failureDetails(error) }, 'RTSP connection test failed');
      return { ok: false, message: 'Could not receive RTSP media. Check the URL, credentials, transport protocol, and network.', ...emptyMedia };
    } finally {
      if (reservation) await this.releaseProbe(reservation, saved.token, context);
    }
  }

  /** 释放本次探测占用，清理无人使用的临时视频源。 */
  private async releaseProbe({ key, temporary }: { key: string; temporary: boolean }, token: string, context: LogContext) {
    const reconcile = await this.withProbeRegistry(/** 释放占用计数并按需删除临时源。 */ async () => {
      const occupants = this.probeOccupants.get(key) ?? 1;
      if (occupants > 1) {
        this.probeOccupants.set(key, occupants - 1);
        return false;
      }
      this.probeOccupants.delete(key);
      if (temporary) {
        try {
          await this.client.call('DELETE', { src: key });
        } catch (error) {
          this.logger.warn({ ...context, operation: 'probe.remove', engineMethod: 'DELETE', endpoint: streamPath,
            source: key, ...failureDetails(error) }, 'Connection test configuration will be removed on the next sync');
        }
        return false;
      }
      // 编辑或删除时可能因为探测占用而跳过该源，此处需要重新核对。
      const current = this.store.get(token);
      return !current?.enabled || engineName(current) !== key;
    });
    if (reconcile && this.parallelRtspProbes) await this.sync(context);
  }

  /** 按运行模式协调探测任务对注册表的访问。 */
  private withProbeRegistry<T>(job: () => Promise<T>) {
    return this.parallelRtspProbes ? this.runSerial(job) : job();
  }

  /** 注册临时视频源并验证能否解码出首帧。 */
  async verifyVideo(source: Pick<Stream, 'transport' | 'rtspUrl' | 'mediaFile'>, internalRtspUrl: string, signal: AbortSignal,
    receiveVideo: VideoReceiver = readVideo) {
    signal.throwIfAborted();
    const key = 'webrtsp_probe_' + randomUUID();
    const url = new URL(key, internalRtspUrl.replace(/\/?$/, '/'));
    this.verificationSources.add(key);
    try {
      try {
        await this.register(key, source, signal);
      } catch (error) {
        signal.throwIfAborted();
        this.logger.warn({ operation: 'verify.register', engineMethod: 'PUT', endpoint: streamPath, source: key,
          ...failureDetails(error) }, 'Could not register the temporary stream');
        throw new ApiError(503, 'ENGINE_UNAVAILABLE', 'Could not connect to the streaming engine.');
      }
      const jpeg = await receiveVideo(url.href, signal);
      signal.throwIfAborted();
      if (jpeg && jpeg.length >= 4 && jpeg.readUInt16BE(0) === 0xffd8 &&
        jpeg.readUInt16BE(jpeg.length - 2) === 0xffd9) return jpeg;
      await diagnoseVideo(this.client.address, key, signal);
      this.logger.info({ operation: 'verify.media', source: key, kind: 'missing_media', code: 'ONVIF_NO_VIDEO' }, 'Temporary stream returned no decodable video');
      throw new ApiError(422, 'ONVIF_NO_VIDEO', 'Could not receive decodable video. Check the stream and its transport settings.');
    } finally {
      try {
        await this.client.call('DELETE', { src: key });
      } catch (error) {
        this.logger.warn({ operation: 'verify.remove', engineMethod: 'DELETE', endpoint: streamPath, source: key,
          ...failureDetails(error) }, 'Temporary stream will be removed on the next sync');
      } finally {
        this.verificationSources.delete(key);
      }
    }
  }

  /** 停止接纳新探测并等待在途任务结束。 */
  async settle() {
    this.settling = true;
    await Promise.allSettled(this.activeProbes);
    await this.queue;
  }

  /** 判断媒体源是否由当前服务管理。 */
  private managed(key: string) {
    return /^webrtsp_[0-9a-f]{32}$/.test(key) || /^webrtsp_probe_[0-9a-f-]{36}$/.test(key);
  }

  /** 删除已禁用或不再需要的常拉流任务。 */
  private async removeUnusedPreloads(found: Map<string, EngineStream | undefined>, enabled: Map<string, Stream>, report: SyncFailure) {
    // 删除视频源之前先移除常拉流消费者。
    // go2rtc 将这些消费者单独登记，管理服务重启后仍会保留。
    let preloads: Set<string>;
    try {
      const snapshot = await this.client.call('GET', undefined, 2500, preloadPath);
      if (!isObjectRecord(snapshot)) throw invalidResponse();
      preloads = new Set(Object.keys(snapshot).filter(key => this.managed(key)));
    } catch (error) {
      report('preload.list', 'GET', preloadPath, error);
      return;
    }

    for (const key of preloads) {
      if (this.probeOccupants.has(key) && !enabled.has(key) || enabled.get(key)?.pullMode === 'always' && found.has(key)) continue;
      try {
        await this.client.call('DELETE', { src: key }, 2500, preloadPath);
        preloads.delete(key);
      } catch (error) {
        report('preload.remove', 'DELETE', preloadPath, error, key);
      }
    }
    return preloads;
  }

  /** 将操作加入串行队列，前一次失败不阻塞后续任务。 */
  private runSerial<T>(job: () => Promise<T>) {
    const next = this.queue.then(job);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  /** 向引擎登记源地址、传输方式和读取超时。 */
  private async register(key: string, stream: Pick<Stream, 'transport' | 'rtspUrl' | 'mediaFile'>, signal?: AbortSignal) {
    const src = stream.mediaFile
      ? this.fileProducer(stream.mediaFile)
      : [stream.rtspUrl, 'transport=' + stream.transport, 'backchannel=0', 'timeout=5'].join('#');
    await this.client.call('PUT', { name: key, src }, 2500, streamPath, signal);
  }
  /** 使用引擎管理的单一 FFmpeg 进程循环读取本地视频。 */
  private fileProducer(file: string) {
    if (!this.mediaDirectory || !/^[a-f0-9-]{36}\.mp4$/.test(file)) throw invalidResponse();
    return 'webrtsp-file:' + file;
  }
}
