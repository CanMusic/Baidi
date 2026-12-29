import { lookup } from 'node:dns/promises';
import { access } from 'node:fs/promises';
import { connect, isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import { openDatabase } from '../core/database.js';
import { engineName, type Stream, type StreamStore } from './store.js';

export type CameraState = 'unknown' | 'online' | 'offline' | 'disabled';
export interface CameraProbeOptions {
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  connect?: (host: string, port: number, signal: AbortSignal, timeoutMs: number) => Promise<boolean>;
}
type Sample = { key: string; failures: number; status: CameraState };
const retentionMs = 7 * 24 * 60 * 60 * 1000;

/** 检测按配置登记的摄像机是否接受 TCP 连接。 */
export class Reachability {
  private readonly db;
  private readonly samples = new Map<string, Sample>();
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;

  /** 绑定视频源和 MP4 可用性检查。 */
  constructor(database: string, private readonly store: StreamStore, private readonly logger: FastifyBaseLogger,
    private readonly media: (file: string) => Promise<boolean>, private readonly changed: () => void,
    private readonly options: CameraProbeOptions = {}) {
    this.db = openDatabase(database, /** 初始化摄像机端口状态历史表。 */ db => db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS camera_outages (
        token TEXT NOT NULL, startedAt INTEGER NOT NULL, endedAt INTEGER, PRIMARY KEY(token, startedAt)
      );
      CREATE INDEX IF NOT EXISTS camera_outages_end ON camera_outages(endedAt);
    `));
  }

  /** 开始独立于媒体引擎同步的周期探测。 */
  start() {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.options.intervalMs ?? 30_000).unref();
  }

  /** 返回当前配置对应的探测状态，旧地址的结果不复用。 */
  status(stream: Stream): CameraState {
    if (!stream.enabled) return 'disabled';
    const sample = this.samples.get(stream.token);
    return sample?.key === engineName(stream) ? sample.status : 'unknown';
  }

  /** 列出最近的离线和恢复记录。 */
  history(token: string) {
    return this.db.prepare('SELECT startedAt, endedAt FROM camera_outages WHERE token=? ORDER BY startedAt DESC LIMIT 1000')
      .all(token).map(/** 计算已结束和持续中断的时长。 */ row => {
        const startedAt = Number(row.startedAt);
        const endedAt = row.endedAt === null ? null : Number(row.endedAt);
        return { startedAt: new Date(startedAt).toISOString(), endedAt: endedAt === null ? null : new Date(endedAt).toISOString(),
          durationSeconds: Math.floor(((endedAt ?? this.options.now?.() ?? Date.now()) - startedAt) / 1000) };
      });
  }

  /** 删除源时清理历史，防止重用标识后看到旧数据。 */
  remove(token: string) {
    this.samples.delete(token);
    this.db.prepare('DELETE FROM camera_outages WHERE token=?').run(token);
  }

  /** 停止发起新连接并等待当轮任务退出。 */
  async close() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.current;
    this.db.close();
  }

  /** 同一轮尚未完成时跳过重复探测。 */
  private poll() {
    if (this.current) return;
    this.current = this.run().catch(/** 关闭期间忽略探测取消产生的告警。 */ () => {
      if (!this.shutdown.signal.aborted) this.logger.warn({ event: 'camera.monitor.failed' }, 'Could not update camera reachability');
    }).finally(() => { this.current = undefined; });
  }

  /** 解析地址并按 IP 和端口复用连接，分批发起探测。 */
  private async run() {
    const now = this.options.now?.() ?? Date.now();
    const streams = this.store.all().filter(stream => stream.enabled);
    const addresses = new Map<string, Promise<string>>();
    const timeout = this.options.timeoutMs ?? 3000;
    const groups = new Map<string, { host: string; port: number; streams: Stream[] }>();
    for (let start = 0; start < streams.length; start += 24) {
      await Promise.all(streams.slice(start, start + 24).map(/** 按解析后的地址归并视频源。 */ async stream => {
        if (this.shutdown.signal.aborted) return;
        if (stream.mediaFile) {
          this.apply(stream, await this.media(stream.mediaFile), now);
          return;
        }
        const url = URL.parse(stream.rtspUrl);
        if (!url) return;
        const name = url.hostname.replace(/^\[|\]$/g, '');
        let resolved = addresses.get(name);
        if (!resolved) {
          resolved = isIP(name) ? Promise.resolve(name) : Promise.race([
            lookup(name).then(result => result.address).catch(() => ''),
            delay(timeout, '', { signal: this.shutdown.signal, ref: false }),
          ]);
          addresses.set(name, resolved);
        }
        const host = await resolved;
        if (!host) {
          this.apply(stream, false, now);
          return;
        }
        const port = Number(url.port || (url.protocol === 'rtsps:' ? 322 : 554));
        const key = host + ':' + port;
        const group = groups.get(key) ?? { host, port, streams: [] };
        group.streams.push(stream);
        groups.set(key, group);
      }));
    }
    const queue = [...groups.values()];
    for (let index = 0; index < queue.length; index += 24) {
      if (index) await delay(100, undefined, { signal: this.shutdown.signal, ref: false });
      await Promise.all(queue.slice(index, index + 24).map(/** 将同一端口的检测结果应用到所有关联源。 */ async ({ host, port, streams }) => {
        const ok = await (this.options.connect ?? reachable)(host, port, this.shutdown.signal, timeout);
        for (const stream of streams) this.apply(stream, ok, now);
      }));
    }
    this.db.prepare('DELETE FROM camera_outages WHERE endedAt<=?').run(now - retentionMs);
    this.changed();
  }

  /** 仅应用当前地址的结果，按连续失败次数更新状态和历史。 */
  private apply(stream: Stream, online: boolean, now: number) {
    const current = this.store.get(stream.token);
    const key = engineName(stream);
    if (this.shutdown.signal.aborted || !current?.enabled || current.generation !== stream.generation || engineName(current) !== key) return;
    const prior = this.samples.get(stream.token);
    const previous = prior?.key === key ? prior : undefined;
    const failures = online ? 0 : (previous?.failures ?? 0) + 1;
    const status = online ? 'online' : failures >= 3 ? 'offline' : previous?.status ?? 'unknown';
    this.samples.set(stream.token, { key, status, failures });
    if (previous?.status === status || status === 'unknown') return;
    if (status === 'offline') {
      this.db.prepare('INSERT OR IGNORE INTO camera_outages SELECT ?, ?, NULL WHERE NOT EXISTS ' +
        '(SELECT 1 FROM camera_outages WHERE token=? AND endedAt IS NULL)').run(stream.token, now, stream.token);
    } else {
      this.db.prepare('UPDATE camera_outages SET endedAt=? WHERE token=? AND endedAt IS NULL').run(now, stream.token);
    }
    this.logger.info({ event: 'camera.state', sourceId: stream.token, status }, 'Camera reachability changed');
  }
}

/** 在三秒内完成 TCP 检查并立即关闭连接。 */
function reachable(host: string, port: number, signal: AbortSignal, timeout: number) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>(/** 对一次 TCP 探测设置超时和取消处理。 */ resolve => {
    const socket = connect({ host, port, signal });
    /** 释放探测连接并返回可达性。 */
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** 判断已校验的 MP4 文件在存储中是否仍可读取。 */
export const canReadMedia = (path: string) => access(path).then(() => true, () => false);
