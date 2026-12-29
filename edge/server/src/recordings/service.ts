import type { RecordingSettings } from './settings.js';
import { RecordingIndex } from './indexer.js';
import { newSession, updateSchedule } from './scheduler.js';
import { Faults } from '../core/logger.js';
import { randomUUID } from 'node:crypto';
import { RecordingDisk } from './disk.js';
import { mkdir } from 'node:fs/promises';
import type { SystemSettings } from '../settings/store.js';
import type { FastifyBaseLogger } from 'fastify';
import { failureDetails } from '../core/diagnostics.js';
import { ApiError } from '../core/http.js';
import { engineName, type StreamStore } from '../streams/store.js';
import { RecordingFiles } from './files.js';
import { ffmpegMedia, type MediaWorker, type RecordingMedia } from './media.js';
import { RecordingRepository, type Attempt, type RecordingFile, type Session } from './repository.js';
import { RecordingStatus } from './status.js';

type Active = {
  attempt: Attempt;
  worker: MediaWorker;
  key: string;
  ended: boolean;
  startedAt: number;
  lastProgress?: number;
};
const startupTimeoutMs = 45_000;
const frameTimeoutMs = 8_000;
/** 生成录像资源不存在的错误。 */
const missing = (label: string) => new ApiError(404, 'RECORDING_NOT_FOUND', label + ' not found.');

export class Recordings {
  readonly repo: RecordingRepository;
  readonly files: RecordingFiles;
  private readonly media: RecordingMedia;
  private readonly active = new Map<string, Active>();
  private readonly retryAt = new Map<string, number>();
  private readonly faults = new Faults();
  private readonly status: RecordingStatus;
  private readonly disk: RecordingDisk;
  private readonly index: RecordingIndex;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private readonly rtspUrl: URL;

  /** 按配置时区创建调度时钟，校验 RTSP 地址后再打开录像库、配置媒体进程和磁盘检查。 */
  constructor(databasePath: string, private store: StreamStore, private settings: RecordingSettings,
    private logger: FastifyBaseLogger, private readonly configuration: () => SystemSettings) {
    this.rtspUrl = new URL(settings.rtspUrl ?? 'rtsp://127.0.0.1:8554/');
    if (this.rtspUrl.protocol !== 'rtsp:' || !this.rtspUrl.hostname) throw new Error('Invalid recording RTSP URL.');
    this.repo = new RecordingRepository(databasePath);
    this.status = new RecordingStatus(this.repo, logger);
    this.media = settings.media ?? ffmpegMedia(() => this.configuration().segmentSeconds);
    this.files = new RecordingFiles(settings.directory, this.repo, this.media, logger);
    this.disk = new RecordingDisk(settings.directory, () => this.configuration().minFreeBytes, logger, settings.freeBytes);
    this.index = new RecordingIndex(this.repo, this.files, logger, settings.retryMs);
  }

  /** 获取录像日期查询使用的时区。 */
  get timeZone() { return this.configuration().timeZone; }

  /** 恢复未完成的录像并启动定时调度。 */
  async start() {
    await mkdir(this.files.directory, { recursive: true, mode: 0o700 });
    await this.index.indexAttempts(this.active);
    await this.reconcile();
    /** 在前一次录像调度完成后安排下一轮检查。 */
    const poll = () => {
      if (this.closed) return;
      this.timer = setTimeout(/** 等待本次调度结束再安排下一轮。 */ () => {
        void this.serial(() => this.reconcile()).then(/** 成功后清除调度故障。 */ () => {
          const restored = this.faults.recover('schedule');
          if (restored) this.logger.info({ event: 'recording.schedule.recovered', ...restored }, 'Recording scheduler recovered');
        }, /** 合并同一原因的周期调度失败。 */ error => {
          const failure = failureDetails(error);
          const report = this.faults.fail('schedule', failure.code);
          if (report) this.logger.warn({ event: 'recording.schedule.failed', failure, ...report }, 'Recording scheduler failed. Retrying shortly.');
        }).finally(poll);
      }, this.settings.intervalMs ?? 1500);
      this.timer.unref();
    };
    poll();
  }

  /** 释放录像模块持有的资源。 */
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const active of this.active.values()) active.worker.stop();
    try {
      await this.queue;
      await Promise.all(Array.from(this.active, ([id, active]) => this.finish(id, active, false)));
      await this.index.indexAttempts(this.active);
    } finally {
      this.repo.close();
    }
  }

  /** 串行执行录像变更，避免调度和手动操作相互覆盖。 */
  serial<T>(operation: () => Promise<T>) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  /** 查询当前录像会话，可限定单个视频源。 */
  sessions(token?: string) {
    return this.repo.list<Session>('session').filter(item => !item.stopped && (!token || item.token === token));
  }

  /** 统计当前录像任务数量。 */
  count(token?: string) {
    const items = this.sessions(token);
    return token ? items.length : items.filter(item => item.status === 'recording').length;
  }

  /** 检查并发上限后创建手动录像。 */
  startManual(token: string) {
    return this.serial(/** 检查可用性和容量后创建手动会话。 */ async () => {
      const stream = this.store.require(token);
      if (!stream.enabled) throw new ApiError(403, 'STREAM_DISABLED', 'This stream is disabled.');
      const sessions = this.sessions();
      if (sessions.some(item => item.token === token && item.kind === 'manual')) {
        throw new ApiError(409, 'MANUAL_RECORDING_EXISTS', 'This stream already has a manual recording.');
      }
      const reserved = sessions.filter(item => item.kind === 'manual' || this.active.get(item.id)?.ended === false);
      if (!this.hasCapacity(token, reserved)) throw new ApiError(409, 'RECORDING_CAPACITY', 'The recording limit has been reached.');
      const session = newSession(token, stream.name, this.now());
      this.repo.save('session', session);
      return this.reconcileAfterCommit({ operation: 'start-manual', recordingId: session.id }, session,
        () => this.repo.get<Session>('session', session.id) ?? session);
    });
  }

  /** 一次提交多个源的滚动录像开关。 */
  setRolling(tokens: string[], enabled: boolean) {
    return this.serial(/** 批量保存滚动开关后重新调度。 */ async () => {
      this.store.setRolling(tokens, enabled);
      return this.reconcileAfterCommit({ operation: 'rolling-switch', count: tokens.length }, { items: tokens });
    });
  }

  /** 停止会话，滚动录像同时关闭自动录制。 */
  stop(id: string) {
    return this.serial(/** 串行更新开关并停止对应任务。 */ async () => {
      const session = this.sessions().find(item => item.id === id);
      if (!session) throw missing('Recording session');
      if (session.kind === 'rolling') {
        const stream = this.store.require(session.token);
        this.store.update(stream, { rollingEnabled: false });
      }
      this.repo.remove('session', id);
      this.logger.info({ event: 'recording.stopped', recordingId: id }, 'Recording session stopped');
      await this.reconcileAfterCommit({ operation: 'stop-session', recordingId: id }, undefined);
    });
  }

  /** 汇总会随视频源删除的已完成录像。 */
  deletionImpact(token: string) {
    const files = this.repo.linked<RecordingFile>('file', token);
    return { count: files.length, sizeBytes: files.reduce((total, file) => total + file.sizeBytes, 0) };
  }

  /** 在串行队列中结束录制和访问，删除关联文件及未索引尾段。 */
  async deleteSource(token: string) {
    for (const session of this.sessions(token)) {
      this.repo.remove('session', session.id);
      const active = this.active.get(session.id);
      if (!active) continue;
      active.ended = true;
      active.worker.stop();
      await this.finish(session.id, active, false);
    }
    for (const file of this.repo.linked<RecordingFile>('file', token)) await this.files.remove(file);
    for (const attempt of this.repo.linked<Attempt>('attempt', token)) await this.files.removeAttempt(attempt);
  }

  /** 将调度刷新加入串行队列。 */
  refresh() { return this.serial(() => this.reconcile()); }

  /** 持久化完成后执行调度，失败时交给周期任务重试。 */
  private async reconcileAfterCommit<T>(context: { operation: string; recordingId?: string; count?: number },
    committed: T, current?: () => T): Promise<T> {
    try {
      await this.reconcile();
      return current ? current() : committed;
    } catch (error) {
      // 变更已经写入数据库，后续周期调度会再次应用。
      this.logger.warn({ ...context, stage: 'after-commit', failure: failureDetails(error) }, 'Recording changes saved. Scheduling failed and will be retried shortly.');
      return committed;
    }
  }

  /** 读取调度时钟，可由测试注入时间。 */
  private now() { return this.settings.now?.() ?? new Date(); }

  /** 同时检查总任务数和单路录像上限。 */
  private hasCapacity(token: string, items: Session[]) {
    const { totalLimit, perSourceLimit } = this.configuration();
    const totalAvailable = totalLimit === 0 || items.length < totalLimit;
    return totalAvailable && items.filter(item => item.token === token).length < perSourceLimit;
  }

  /** 比较目标会话与在运行的进程，决定启动、停止或重试。 */
  private async reconcile() {
    if (this.closed) return;
    updateSchedule(this.repo, this.store, this.now());
    await this.cleanupRollingFiles();
    const wanted = this.sessions();
    const byId = new Map(wanted.map(item => [item.id, item]));
    const diskReady = wanted.length === 0 || await this.reclaimSpace();
    if (this.closed) return;
    await this.finishInactive(byId, diskReady);
    if (this.closed) return;
    for (const id of this.retryAt.keys()) {
      if (byId.has(id)) continue;
      this.retryAt.delete(id);
      this.status.forget(id);
    }
    const occupied = wanted.filter(item => this.active.has(item.id));
    // 进程收尾期间会话可能更新。重新读取待启动会话，手动录像优先。
    const pending = this.sessions().filter(item => !this.active.has(item.id))
      .sort((a, b) => Number(a.kind !== 'manual') - Number(b.kind !== 'manual'));
    const attempts = pending.length ? this.repo.list<Attempt>('attempt') : [];
    const predecessors = new Set(attempts.map(attempt => attempt.previousAttemptId));
    for (const session of pending) {
      if (this.closed) break;
      const stream = this.readySource(session, diskReady, occupied);
      if (!stream) continue;
      const previous = attempts.find(attempt => attempt.sessionId === session.id && !predecessors.has(attempt.id));
      if (await this.launch(session, engineName(stream), previous?.id)) occupied.push(session);
    }
    if (!this.closed) {
      await this.index.indexAttempts(this.active);
    }
  }

  /** 停止不再需要或无进度的进程，并等待所有退出的进程释放名额。 */
  private finishInactive(byId: ReadonlyMap<string, Session>, diskReady: boolean) {
    const finishing: Promise<void>[] = [];
    for (const [id, active] of this.active) {
      const session = byId.get(id);
      const stream = session && this.store.get(session.token);
      const stalled = active.lastProgress === undefined
        ? Date.now() - active.startedAt > startupTimeoutMs
        : Date.now() - active.lastProgress > frameTimeoutMs;
      const unwanted = !diskReady || !stream?.enabled || active.key !== engineName(stream);
      if (!unwanted && !stalled && !active.ended) continue;
      if (unwanted || stalled) {
        active.ended = true;
        active.worker.stop();
      }
      finishing.push(this.finish(id, active, !unwanted));
    }
    // 执行文件操作前先通知所有待停进程，索引期间不再占用录像名额。
    return Promise.all(finishing);
  }

  /** 按优先级记录暂缓原因，只有能立即启动的会话才返回视频源。 */
  private readySource(session: Session, diskReady: boolean, occupied: Session[]) {
    const stream = this.store.require(session.token);
    if (!stream.enabled) {
      this.status.set(session, 'paused', 'This stream is disabled.');
      return;
    }
    if (!diskReady) {
      this.status.set(session, 'paused', 'Recording storage is low or could not be read.');
      return;
    }
    if (!this.hasCapacity(session.token, occupied)) {
      this.status.set(session, 'waiting', 'Waiting for recording capacity.');
      return;
    }
    if ((this.retryAt.get(session.id) ?? 0) > Date.now()) {
      this.status.set(session, 'retrying', 'The media connection dropped. Waiting to retry.');
      return;
    }
    return stream;
  }

  /** 按滚动录像保留天数清理已完成文件，手动和升级前历史文件始终保留。 */
  private async cleanupRollingFiles() {
    const days = this.configuration().retentionDays;
    const cutoff = this.now().getTime() - days * 24 * 60 * 60 * 1000;
    for (const file of this.repo.rollingFiles(new Date(cutoff).toISOString())) {
      if (!this.files.inUse(file.id)) await this.removeRolling(file, 'expired');
    }
  }

  /** 空间不足时按结束时间回收最早的滚动文件，直到恢复容量。 */
  private async reclaimSpace() {
    if (await this.disk.diskReady()) return true;
    for (const file of this.repo.rollingFiles()) {
      if (this.files.inUse(file.id)) continue;
      await this.removeRolling(file, 'low-space');
      if (await this.disk.diskReady()) return true;
    }
    return false;
  }

  /** 删除滚动片段并记录清理原因。 */
  private async removeRolling(file: RecordingFile, reason: string) {
    await this.files.remove(file);
    this.logger.info({ event: 'recording.rolling.removed', recordingId: file.id, reason }, 'Rolling recording removed');
  }

  /** 提供仪表盘使用的录像磁盘容量快照。 */
  diskStatus() { return this.disk.diskStatus(); }

  /** 启动一次录像尝试并登记进程回调。 */
  private async launch(session: Session, key: string, previousAttemptId?: string) {
    const { id, token, sourceName, kind } = session;
    const attempt = {
      id: randomUUID(), token, sourceName, sessionId: id, kind, linked: true,
      gapStartedAt: session.gapStartedAt, previousAttemptId,
    };
    try {
      const directory = await this.files.prepare(attempt);
      if (this.closed) {
        this.index.markFinalized(attempt, false);
        return false;
      }
      const url = new URL(key, this.rtspUrl.href.replace(/\/?$/, '/'));
      url.searchParams.set('video', 'h264');
      url.searchParams.set('audio', 'aac,copy');
      this.status.set(session, 'starting');
      const worker = this.media.start({
        directory,
        segmentSeconds: kind === 'rolling' ? 1800 : undefined,
        url: url.href,
        /** 仅接收当前进程的进度，忽略停止或替换后迟到的回调。 */
        onProgress: () => {
          const active = this.active.get(id);
          if (this.closed || active?.attempt !== attempt || active.ended) return;
          active.lastProgress = Date.now();
          this.status.progress(attempt);
        },
      });
      const active = { attempt, worker, key, ended: false, startedAt: Date.now() };
      this.active.set(id, active);
      void worker.finished.then(/** 标记进程退出，交给下一轮调度收尾。 */ outcome => {
        active.ended = true;
        if (outcome) this.status.exited(attempt, outcome);
      }, /** 标记异常退出并保留脱敏的故障信息。 */ error => {
        active.ended = true;
        this.status.failed(attempt, 'media', error);
      });
      return true;
    } catch (error) {
      this.status.failed(attempt, 'launch', error);
      this.index.markFinalized(attempt, false);
      this.retryAt.set(id, Date.now() + (this.settings.retryMs ?? 3000));
      this.status.set(session, 'retrying', 'Could not start recording. Waiting to retry.');
      return false;
    }
  }

  /** 等待进程退出，释放名额并标记待索引的录像。 */
  private async finish(id: string, active: Active, interrupted: boolean) {
    await active.worker.finished.catch(() => {});
    this.active.delete(id);
    if (interrupted) this.retryAt.set(id, Date.now() + (this.settings.retryMs ?? 3000));
    this.index.markFinalized(active.attempt, interrupted);
  }
}
