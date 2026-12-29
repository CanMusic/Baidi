import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Faults, diagnostic } from '../core/logger.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { ApiError } from '../core/http.js';
import { cacheBytes, full, MediaCache, playlist, streamBytes } from './cache.js';
import { RecordingRelay } from './recording-relay.js';
import { Peer } from './control.js';
import { pushRoutes } from './routes.js';
import { NodeStore, type Source } from './store.js';

export type Published = Source & { nodeId: string; localId: string };
type Job = {
  cache: MediaCache; uploadToken: string; started: number;
  ready: Promise<void>; wake: () => void; resumeBy?: number;
};
type Demand = {
  source: Published; viewers: Map<string, number>; job?: Job;
  retryAt: number; error?: ApiError;
};

/** 判断当前推流任务是否仍可继续使用。 */
function fresh(job: Job | undefined, now: number) {
  return Boolean(job?.cache.updated && now - job.cache.updated < 20_000);
}

/** 构造视频源暂时离线的响应错误。 */
function offline() {
  return new ApiError(503, 'SOURCE_OFFLINE', '视频源暂时离线');
}

export class PushService {
  private readonly store: NodeStore;
  readonly recordings = new RecordingRelay();
  private readonly peers = new Map<string, Peer>();
  private readonly deadlines = new Map<string, number>();
  private readonly published = new Map<string, Published>();
  private readonly faults = new Faults();
  private readonly demands = new Map<string, Demand>();
  private readonly jobs = new Map<string, Demand>();
  private readonly timer;
  private readonly storePath: string;

  /** 先恢复上次发布的清单，再启动定时检查，等待节点重新连接。 */
  constructor(
    path: string, private readonly logger: FastifyBaseLogger,
    private readonly onWithdraw?: (id: string) => void,
    private readonly onPlaybackWithdraw?: (id: string) => void,
  ) {
    this.storePath = path;
    this.store = new NodeStore(path);
    for (const { nodeId, sources } of this.store.manifests()) this.sync(nodeId, sources);
    this.timer = setInterval(() => this.tick(), 1000).unref();
  }

  /** 原子保存 Edge 上传的最新 JPEG Snapshot。 */
  async acceptSnapshot(nodeId: string, streamId: string, capturedAt: number, body: Buffer) {
    const source = this.sources().find(item => item.id === streamId && item.nodeId === nodeId);
    if (!source) throw new ApiError(404, 'STREAM_NOT_FOUND', '视频源不存在');
    if (!Number.isFinite(capturedAt) || capturedAt > Date.now() + 60_000) throw new ApiError(400, 'INVALID_SNAPSHOT', 'Snapshot 时间无效');
    const root = join(dirname(this.storePath), 'snapshots');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const target = join(root, encodeURIComponent(streamId) + '.jpg');
    const temporary = target + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, body, { mode: 0o600 });
    await rename(temporary, target);
    return { streamId, capturedAt, receivedAt: Date.now() };
  }

  /** 注册节点控制和媒体上传接口。 */
  routes(app: FastifyInstance) {
    pushRoutes(app, this.store, this);
  }

  /** 获取节点在线状态及重连窗口。 */
  connection(nodeId: string) {
    return {
      connected: Boolean(this.peers.get(nodeId)?.ready),
      reconnecting: (this.deadlines.get(nodeId) ?? 0) > Date.now(),
    };
  }

  /** 汇总节点发布的视频源及可播放状态。 */
  sources() {
    const nodes = this.store.nodes();
    const now = Date.now();
    return nodes.flatMap(/** 合并节点状态和媒体可用性。 */ node => {
      const state = this.connection(node.id);
      const sources = [];
      for (const source of this.published.values()) {
        if (source.nodeId !== node.id || !canLive(source)) continue;
        const demand = this.demands.get(source.id);
        const streaming = fresh(demand?.job, now) && (state.connected || state.reconnecting);
        sources.push({ id: source.id, name: source.name, nodeId: node.id, nodeName: node.name,
          ...state, camera: state.connected ? source.camera ?? 'unknown' : 'unknown', media: source.media ?? 'unknown', available: streaming || (state.connected && !demand?.error), streaming });
      }
      return sources;
    });
  }

  /** 查询上报回放权限的来源和节点状态。 */
  playbackSources() {
    const nodes = new Map(this.store.nodes().filter(node => node.enabled).map(node => [node.id, node.name]));
    return [...this.published.values()].filter(source => source.playback && nodes.has(source.nodeId))
      .map(/** 向回放目录提供来源和节点状态。 */ source => ({ id: source.id, name: source.name, nodeId: source.nodeId, nodeName: nodes.get(source.nodeId),
        connected: this.connection(source.nodeId).connected }));
  }

  /** 检查回放授权和当前节点连接。 */
  playbackSource(id: string) {
    const source = this.published.get(id);
    if (!source?.playback || !source.playbackVersion) throw new ApiError(403, 'PLAYBACK_DENIED', '录像回放权限无效');
    const peer = this.peers.get(source.nodeId);
    if (!peer?.ready || peer.version !== 2) throw new ApiError(503, 'EDGE_OFFLINE', 'Edge 节点离线');
    return { source, peer, version: source.playbackVersion };
  }

  /** 在已授权节点上更新当前回放文件的占用。 */
  playbackUse(sourceId: string, session: string, fileId?: string) {
    const source = this.published.get(sourceId);
    const peer = source && this.peers.get(source.nodeId);
    if (peer?.ready && peer.version === 2) peer.send({
      type: fileId ? 'recordings.keep' : 'recordings.release', session, fileId,
    });
  }

  /** 撤销节点授权并清理关联连接和播放资源。 */
  revoke(nodeId: string, deleted = false) {
    for (const source of this.published.values()) {
      if (source.nodeId !== nodeId) continue;
      this.withdraw(source.id);
      this.withdrawPlayback(source.id);
      if (deleted) this.published.delete(source.id);
    }
    this.faults.recover(nodeId);
    this.deadlines.delete(nodeId);
    const peer = this.peers.get(nodeId);
    if (peer) this.recordings.disconnect(peer);
    peer?.socket.close(1008, 'Node revoked');
    this.peers.delete(nodeId);
    this.logger.info({ event: 'push.revoked', nodeId }, '已撤销节点推流授权');
  }

  /** 撤下视频源并释放观看需求和缓存。 */
  private withdraw(id: string) {
    const demand = this.demands.get(id);
    if (demand) this.stop(demand);
    this.faults.recover(id);
    this.demands.delete(id);
    this.onWithdraw?.(id);
  }

  /** 撤销该来源的回放会话和字节传输。 */
  private withdrawPlayback(id: string) {
    this.recordings.closeSource(id);
    this.onPlaybackWithdraw?.(id);
  }

  /** 按权限和授权版本同步清单，独立撤销直播与回放。 */
  private sync(nodeId: string, items: Source[]) {
    const sources = new Set(items.map(item => item.id));
    for (const source of this.published.values()) {
      if (source.nodeId !== nodeId || sources.has(source.localId)) continue;
      this.withdraw(source.id);
      this.withdrawPlayback(source.id);
      this.published.delete(source.id);
    }
    for (const item of items) {
      const id = `cascade:${nodeId}:${item.id}`;
      const previous = this.published.get(id);
      const next = { ...item, nodeId, id, localId: item.id };
      if (previous && canLive(previous) && !canLive(next)) this.withdraw(id);
      if (previous?.playback && (!next.playback || previous.playbackVersion !== next.playbackVersion)) this.withdrawPlayback(id);
      this.published.set(id, next);
    }
  }

  /** 接管节点控制连接，处理清单同步和任务状态上报。 */
  accept(nodeId: string, socket: WebSocket, version = 1) {
    const previous = this.peers.get(nodeId);
    if (previous) this.recordings.disconnect(previous);
    previous?.socket.terminate();
    if (previous?.ready) this.deadlines.set(nodeId, Date.now() + 60_000);
    const peer = new Peer(socket, /** 保存最新清单并尝试恢复观看需求。 */ items => {
      if (this.peers.get(nodeId) !== peer) return;
      this.store.publish(nodeId, items);
      this.sync(nodeId, items);
      if (peer.ready) return;
      this.tick();
      this.deadlines.delete(nodeId);
      peer.ready = true;
      const restored = this.faults.recover(nodeId);
      this.logger.info({ event: 'push.manifest', nodeId, count: items.length, ...restored },
        restored ? '节点已恢复并同步视频源' : '节点已同步视频源');
      for (const demand of this.demands.values()) {
        if (demand.source.nodeId !== nodeId) continue;
        if (demand.job && !fresh(demand.job, Date.now())) this.stop(demand);
        this.start(demand, true);
      }
    }, /** 核对节点、来源和任务后应用上报状态。 */ status => {
      if (this.peers.get(nodeId) !== peer) return;
      const demand = this.jobs.get(status.streamId);
      if (!demand?.job || demand.source.nodeId !== nodeId || demand.source.localId !== status.sourceId) return;
      if (status.state === 'running') demand.job.resumeBy = undefined;
      else this.failed(demand, status.code);
    }, /** 仅清理当前连接对应的节点状态。 */ reason => {
      if (this.peers.get(nodeId) !== peer) return;
      this.peers.delete(nodeId);
      this.recordings.disconnect(peer);
      if (peer.ready) this.deadlines.set(nodeId, Date.now() + 60_000);
      const report = this.faults.fail(nodeId, reason);
      if (report) this.logger.warn({ event: 'push.disconnected', nodeId, reason, ...report }, '节点控制连接断开');
    }, version, message => this.recordings.message(peer, message));
    this.peers.set(nodeId, peer);
  }

  /** 终止异常任务并安排下一次推流。 */
  private failed(demand: Demand, code?: string) {
    const report = this.faults.fail(demand.source.id, code ?? 'UNKNOWN');
    if (report) this.logger.warn({ event: 'push.failed', sourceId: demand.source.id, code, ...report }, '推流失败，等待重试');
    this.stop(demand);
    demand.error = code === 'UNSUPPORTED_VIDEO'
      ? new ApiError(503, code, '请将摄像机视频编码调整为 H.264')
      : new ApiError(503, 'SOURCE_UNAVAILABLE', '视频源暂时不可用');
    demand.retryAt = Date.now() + (code === 'TASK_MISSING' ? 0 : 3000);
  }

  /** 在容量允许时申请推流或恢复旧任务。 */
  private start(demand: Demand, reconnect = false) {
    const peer = this.peers.get(demand.source.nodeId);
    if (!peer?.ready || (!reconnect && demand.job) || demand.retryAt > Date.now()) return;
    const resume = Boolean(demand.job);
    if (!demand.job) {
      // 每路预留完整上限，新任务无法挤占已播放流的滚动缓存。
      if ((this.jobs.size + 1) * streamBytes > cacheBytes) {
        if (demand.error?.code !== 'CACHE_FULL') this.logger.warn({ event: 'push.cache.full', id: demand.source.id }, '推流缓存不足');
        demand.error = full();
        return;
      }
      if (demand.error?.code === 'CACHE_FULL') demand.error = undefined;
      const cache = new MediaCache(randomUUID());
      let wake!: () => void;
      const ready = new Promise<void>(resolve => { wake = resolve; });
      demand.job = { cache, uploadToken: randomBytes(32).toString('hex'), started: Date.now(), ready, wake };
      this.jobs.set(cache.id, demand);
      this.logger.debug({ event: 'push.requested', sourceId: demand.source.id, streamId: cache.id }, '已申请推流');
    }
    const job = demand.job;
    if (resume) job.resumeBy = Date.now() + 10_000;
    peer.send({ type: 'start', streamId: job.cache.id, sourceId: demand.source.localId,
      uploadToken: job.uploadToken, ...(resume && { resume }) });
  }

  /** 停止任务、唤醒等待者并释放缓存。 */
  private stop(demand: Demand) {
    const job = demand.job;
    if (!job) return;
    const streamId = job.cache.id;
    this.jobs.delete(streamId);
    demand.job = undefined;
    job.wake();
    this.peers.get(demand.source.nodeId)?.send({ type: 'stop', streamId });
    const context = { event: 'push.cache.released', streamId, bytes: job.cache.bytes };
    if (job.cache.bytes) this.logger.info(context, '已释放推流缓存');
    else this.logger.debug(context, '已释放空缓存');
  }

  /** 回收超时观众、检查推流进度并重试仍有需求的任务。 */
  private tick() {
    const now = Date.now();
    for (const [id, demand] of this.demands) {
      for (const [viewer, seen] of demand.viewers) {
        if (now - seen >= 30_000) demand.viewers.delete(viewer);
      }
      if (!demand.viewers.size) {
        this.stop(demand);
        this.faults.recover(id);
        this.demands.delete(id);
        continue;
      }
      const nodeId = demand.source.nodeId;
      const job = demand.job;
      job?.cache.collect(now);
      if ((this.deadlines.get(nodeId) ?? Infinity) <= now) this.stop(demand);
      else if (job && this.peers.get(nodeId)?.ready &&
        (now >= (job.resumeBy ?? Infinity) || now - (job.cache.updated || job.started) >= 20_000)) {
        this.failed(demand, 'MEDIA_TIMEOUT');
      }
      this.start(demand);
    }
    for (const [node, deadline] of this.deadlines) {
      if (deadline <= now) this.deadlines.delete(node);
    }
  }

  /** 核对上传凭据、任务和重连时限。 */
  authorize(streamId: string, authorization?: string) {
    const demand = this.jobs.get(streamId);
    const expected = demand?.job && Buffer.from('Bearer ' + demand.job.uploadToken);
    const actual = Buffer.from(authorization ?? '');
    if (!demand?.job || !expected || actual.length !== expected.length || !timingSafeEqual(expected, actual) ||
        (this.deadlines.get(demand.source.nodeId) ?? Infinity) <= Date.now()) {
      throw new ApiError(401, 'UPLOAD_DENIED', '上传凭据无效');
    }
    return demand;
  }

  /** 校验授权并将上传文件写入当前任务的缓存。 */
  upload(streamId: string, authorization: string | undefined, file: string, data: Buffer) {
    const demand = this.authorize(streamId, authorization);
    const job = demand.job!;
    try {
      const first = !job.cache.updated;
      job.cache.put(file, data, Date.now());
      if (first && job.cache.updated) {
        const restored = this.faults.recover(demand.source.id);
        this.logger.info({ event: 'push.receiving', streamId, sourceId: demand.source.id, ...restored },
          restored ? '推流已恢复' : '开始接收推流');
      }
      if (file === playlist) {
        demand.error = undefined;
        job.wake();
      }
    } catch (error) {
      this.logger.warn({ event: 'push.file.failed', streamId, exception: diagnostic(error) }, '推流文件未发布');
      throw error;
    }
  }

  /** 读取当前观众的媒体文件，首次请求清单时按需启动推流。 */
  async read(id: string, viewer: string, file: string): Promise<Buffer> {
    const source = this.published.get(id);
    if (!source || !canLive(source)) throw new ApiError(404, 'SOURCE_NOT_FOUND', '视频源不存在');
    let demand = this.demands.get(id);
    if (file !== playlist) {
      if (!demand?.job || !demand.viewers.has(viewer)) throw new ApiError(404, 'MEDIA_NOT_FOUND', '播放文件已失效');
      const { connected, reconnecting } = this.connection(source.nodeId);
      if (!connected && (!reconnecting || !fresh(demand.job, Date.now()))) throw offline();
      const data = demand.job.cache.read(file, Date.now())!;
      demand.viewers.set(viewer, Date.now());
      return data;
    }
    if (!demand) {
      demand = { source, viewers: new Map(), retryAt: 0 };
      this.demands.set(id, demand);
    }
    demand.viewers.set(viewer, Date.now());
    this.start(demand);
    const job = demand.job;
    if (job && !job.cache.updated && !demand.error) {
      await Promise.race([job.ready, delay(3000, undefined, { ref: false })]);
    }
    if (demand.error) throw demand.error;
    const { connected, reconnecting } = this.connection(source.nodeId);
    if (job && job === demand.job && demand.viewers.has(viewer) && fresh(job, Date.now()) && (connected || reconnecting)) {
      return job.cache.read(playlist, Date.now())!;
    }
    if (!connected) throw offline();
    throw new ApiError(503, 'STREAM_PENDING', '等待视频源推流');
  }

  /** 释放指定观众的需求，最后一人退出时停止推流。 */
  release(viewer: string) {
    for (const [id, demand] of this.demands) {
      if (!demand.viewers.delete(viewer) || demand.viewers.size) continue;
      this.stop(demand);
      this.faults.recover(id);
      this.demands.delete(id);
    }
  }

  /** 释放推流节点模块持有的资源。 */
  close() {
    clearInterval(this.timer);
    for (const demand of this.demands.values()) this.stop(demand);
    this.demands.clear();
    for (const peer of this.peers.values()) {
      this.recordings.disconnect(peer);
      peer.socket.terminate();
    }
    this.peers.clear();
    this.store.close();
  }
}

/** 旧版清单中的视频源按直播授权处理。 */
function canLive(source: Source) { return source.live !== false && source.enabled !== false; }
