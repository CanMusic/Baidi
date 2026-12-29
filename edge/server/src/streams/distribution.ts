import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { openDatabase } from '../core/database.js';
import { ApiError, jsonObject } from '../core/http.js';
import { Faults, diagnostic } from '../core/logger.js';
import { engineName, type StreamStore } from './store.js';

interface Client { id: number; token: string; ip: string; startedAt: string }
const path = '/api/webrtsp/distribution';

/** 保存分发设置并同步给回环地址上的媒体引擎。 */
export class Distribution {
  private readonly db;
  private clients = new Map<string, Client[]>();
  private ready = false;
  private readonly faults = new Faults();
  private queue = Promise.resolve();

  /** 打开独立设置表，确保读取普通设置时不会返回密码。 */
  constructor(database: string, private readonly key: Buffer, private readonly engine: string,
    private readonly streams: StreamStore, private readonly logger: FastifyBaseLogger) {
    this.db = openDatabase(database, /** 初始化唯一的全局分发配置。 */ db => db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS rtsp_distribution (
        id INTEGER PRIMARY KEY CHECK(id=1), host TEXT NOT NULL, username TEXT NOT NULL, encrypted BLOB NOT NULL
      );
    `));
  }

  /** 返回无密码的设置。 */
  settings() {
    const row = this.db.prepare('SELECT host, username FROM rtsp_distribution').get();
    const username = String(row?.username ?? '');
    return { host: String(row?.host ?? ''), username, authenticated: Boolean(username), ready: this.ready };
  }

  /** 保存主机名和新凭据，留空输入时沿用原密码。 */
  save(input: Record<string, unknown>) {
    const { host, username, password } = input;
    if (typeof host !== 'string' || typeof username !== 'string' || typeof password !== 'string' ||
        host.length > 253 || (host && !isIP(host.replace(/^\[|\]$/g, '')) && !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) ||
        username.length > 100 || /[:\x00-\x20\x7f]/.test(username) ||
        password.length > 200 || /[\x00-\x1f\x7f]/.test(password)) {
      throw new ApiError(400, 'INVALID_INPUT', 'Invalid RTSP distribution settings.');
    }
    const current = this.settings();
    const saved = password || (username && username === current.username ? this.password(username) : '');
    if (Boolean(username) !== Boolean(saved)) throw new ApiError(400, 'INVALID_INPUT', 'Provide both the RTSP username and password.');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from('rtsp:' + username));
    const data = Buffer.concat([cipher.update(saved, 'utf8'), cipher.final()]);
    this.db.prepare('INSERT OR REPLACE INTO rtsp_distribution VALUES (1, ?, ?, ?)').run(host, username, Buffer.concat([iv, cipher.getAuthTag(), data]));
    this.logger.info({ event: 'rtsp.configuration.updated', authenticated: Boolean(username) }, 'RTSP distribution settings updated');
    return this.sync().then(() => this.settings());
  }

  /** 返回指定源的外部 RTSP 客户端。 */
  connections(token: string) {
    return (this.clients.get(token) ?? []).map(client => ({ ...client, durationSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(client.startedAt)) / 1000)) }));
  }

  /** 合并同步调用，按顺序更新授权和连接统计。 */
  sync() {
    this.queue = this.queue.then(/** 按提交顺序发送快照并更新客户端统计。 */ async () => {
      try {
        const { username } = this.settings();
        const sources = Object.fromEntries(this.streams.all().filter(stream => stream.enabled && !stream.deleting).map(stream => [stream.token, engineName(stream)]));
        const result = await this.send({ username, password: this.password(username), sources });
        const clients = new Map<string, Client[]>();
        for (const client of result) {
          if (!Object.hasOwn(sources, client.token) || typeof client.ip !== 'string' || !Number.isFinite(Date.parse(client.startedAt))) continue;
          const group = clients.get(client.token) ?? [];
          group.push(client);
          clients.set(client.token, group);
        }
        this.clients = clients;
        this.ready = true;
        const recovered = this.faults.recover('sync');
        if (recovered) this.logger.info({ event: 'rtsp.distribution.recovered', ...recovered }, 'RTSP distribution restored');
      } catch (error) {
        this.ready = false;
        this.clients.clear();
        await this.send({ username: '', password: '', sources: {} }).catch(() => {});
        const report = this.faults.fail('sync', diagnostic(error).code);
        if (report) this.logger.warn({ event: 'rtsp.distribution.failed', ...report }, 'Could not synchronize RTSP distribution');
      }
    });
    return this.queue;
  }

  /** 关闭外部授权后释放设置库。 */
  async close() {
    await this.queue;
    await this.send({ username: '', password: '', sources: {} }).catch(() => {});
    this.db.close();
  }

  /** 注册管理员设置和地址复制接口。 */
  routes(app: FastifyInstance) {
    app.get('/api/settings/rtsp', /** 读取公开设置和同步状态。 */ async () => this.settings());
    app.put('/api/settings/rtsp', /** 校验并保存管理员提交的凭据。 */ async request => this.save(jsonObject(request.body)));
    app.get<{ Params: { token: string }; Querystring: { credentials?: string } }>('/api/streams/:token/distribution', /** 按需组装完整地址并禁止缓存。 */ async (request, reply) => {
      const stream = this.streams.require(request.params.token);
      const { host, username } = this.settings();
      const hostname = host || new URL(request.protocol + '://' + request.host).hostname;
      const authority = isIP(hostname) === 6 ? '[' + hostname + ']' : hostname;
      const url = new URL('rtsp://' + authority + ':8554/' + stream.token);
      if (request.query.credentials === 'true' && username) {
        url.username = username;
        url.password = this.password(username);
      }
      reply.header('Cache-Control', 'no-store');
      return { url: url.href, clients: this.connections(stream.token) };
    });
  }

  /** 提交完整快照。引擎仅在收到有效快照后允许分发。 */
  private async send(snapshot: object) {
    const response = await fetch(new URL(path, this.engine), {
      method: 'PUT', body: JSON.stringify(snapshot), headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000), redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('RTSP distribution update failed');
    }
    const clients: unknown = await response.json();
    if (!Array.isArray(clients)) throw new Error('Invalid RTSP distribution response');
    return clients as Client[];
  }

  /** 使用实例密钥解密仅供引擎和完整地址复制使用的密码。 */
  private password(username: string) {
    if (!username) return '';
    const row = this.db.prepare('SELECT encrypted FROM rtsp_distribution').get();
    const blob = Buffer.from(row?.encrypted as Uint8Array);
    const decipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12));
    decipher.setAAD(Buffer.from('rtsp:' + username));
    decipher.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString();
  }
}
