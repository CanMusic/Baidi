import type { FastifyBaseLogger } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIP } from 'node:net';
import { ApiError } from '../core/http.js';
import { openDatabase } from '../core/database.js';

export type Transport = 'tcp' | 'udp';
type PullMode = 'on-demand' | 'always';

export interface Stream {
  token: string;
  name: string;
  rtspUrl: string;
  enabled: boolean;
  transport: Transport;
  pullMode: PullMode;
  rollingEnabled: boolean;
  mediaFile?: string;
  generation: string;
  deleting?: boolean;
  createdAt: string;
  updatedAt: string;
}

type StreamRow = Omit<Stream, 'enabled' | 'rollingEnabled' | 'deleting'> & { enabled: number; rollingEnabled: number; deleting: number };
type Change = Partial<Pick<Stream, 'token' | 'name' | 'rtspUrl' | 'enabled' | 'transport' | 'pullMode' | 'rollingEnabled'>>;
export interface OnvifSource {
  identity: string;
  profile: string;
}

const streamMatch = `WHERE instr(lower(name), lower(?)) > 0
      OR instr(lower(token), lower(?)) > 0
      OR instr(lower(address_prefix(rtspUrl)), lower(?)) > 0`;

export class StreamStore {
  private readonly db: DatabaseSync;

  /** 注册 RTSP 地址检索函数，并为旧库中缺少拉流方式的视频源补齐默认值。 */
  constructor(filename: string, private readonly allowedNetworks: string[] = [], logger?: FastifyBaseLogger) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.db = openDatabase(filename, /** 准备视频源表及地址检索函数。 */ db => {
      db.function('address_prefix', { deterministic: true }, /** 从连接地址提取检索前缀。 */ value => {
        const url = URL.parse(String(value));
        if (!url) return '';
        return url.protocol + '//' + url.host + url.pathname;
      });
      db.function('rtsp_identity', { deterministic: true }, value => rtspIdentity(String(value)));
      db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS streams (
        token TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        rtspUrl TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        transport TEXT NOT NULL CHECK(transport IN ('tcp', 'udp')),
        pullMode TEXT NOT NULL DEFAULT 'on-demand' CHECK(pullMode IN ('on-demand', 'always')),
        rollingEnabled INTEGER NOT NULL DEFAULT 0 CHECK(rollingEnabled IN (0, 1)),
        mediaFile TEXT,
        generation TEXT NOT NULL,
        deleting INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS onvif_sources (
        device TEXT NOT NULL,
        profile TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE REFERENCES streams(token) ON DELETE CASCADE,
        PRIMARY KEY (device, profile)
      );
      CREATE TABLE IF NOT EXISTS stream_favorites (
        token TEXT PRIMARY KEY REFERENCES streams(token) ON DELETE CASCADE
      );
      `);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('streams') WHERE name = 'pullMode'").get()) {
        db.exec("ALTER TABLE streams ADD COLUMN pullMode TEXT NOT NULL DEFAULT 'on-demand' CHECK(pullMode IN ('on-demand', 'always'))");
        logger?.info({ event: 'database.migrated', table: 'streams', column: 'pullMode' }, 'Added pull mode to existing stream records');
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('streams') WHERE name = 'rollingEnabled'").get()) {
        db.exec("ALTER TABLE streams ADD COLUMN rollingEnabled INTEGER NOT NULL DEFAULT 0 CHECK(rollingEnabled IN (0, 1))");
        logger?.info({ event: 'database.migrated', table: 'streams', column: 'rollingEnabled' }, 'Added rolling recording switch to existing stream records');
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('streams') WHERE name = 'mediaFile'").get()) {
        db.exec('ALTER TABLE streams ADD COLUMN mediaFile TEXT');
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('streams') WHERE name = 'generation'").get()) {
        db.exec(`
          BEGIN IMMEDIATE;
          ALTER TABLE streams ADD COLUMN generation TEXT NOT NULL DEFAULT '';
          ALTER TABLE streams ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0;
          UPDATE streams SET generation=lower(hex(randomblob(16)));
          COMMIT;
        `);
      }
    });
  }

  /** 根据关键词查询匹配的视频源。 */
  matching(q: string) {
    const rows = this.db.prepare(`SELECT * FROM streams ${streamMatch} ORDER BY createdAt DESC, token`)
      .all(q, q, q) as unknown as StreamRow[];
    return rows.map(asStream);
  }

  /** 读取全部视频源配置。 */
  all(): Stream[] {
    const rows = this.db.prepare('SELECT * FROM streams').all() as unknown as StreamRow[];
    return rows.map(asStream);
  }

  /** 获取已收藏的视频源标识集合。 */
  favorites() {
    return new Set(this.db.prepare('SELECT token FROM stream_favorites').all().map(row => row.token as string));
  }

  /** 更新视频源的收藏状态。 */
  setFavorite(token: string, favorite: boolean) {
    if (favorite) this.db.prepare('INSERT OR IGNORE INTO stream_favorites (token) VALUES (?)').run(token);
    else this.db.prepare('DELETE FROM stream_favorites WHERE token = ?').run(token);
  }

  /** 按标识查找视频源记录。 */
  get(token: string) {
    const row = this.db.prepare('SELECT * FROM streams WHERE token = ?').get(token) as StreamRow | undefined;
    return row && asStream(row);
  }

  /** 查找视频源，缺失时返回资源不存在错误。 */
  require(token: string, includeDeleting = false) {
    const stream = this.get(token);
    if (!stream) throw new ApiError(404, 'STREAM_NOT_FOUND', 'Stream not found.');
    if (stream.deleting && !includeDeleting) throw new ApiError(409, 'STREAM_DELETING', 'This stream is being deleted.');
    return stream;
  }

  /** 创建视频源记录。 */
  create(input: unknown, mediaFile?: string) {
    const { token, name, rtspUrl, enabled = true, transport = 'tcp', pullMode = 'on-demand', rollingEnabled = false } = validateChange(input, this.allowedNetworks);
    if (token === undefined || name === undefined || (!mediaFile && rtspUrl === undefined) || (mediaFile && rtspUrl !== undefined)) {
      throw invalid('Enter a token, name, and RTSP URL.');
    }
    if (this.get(token)) throw new ApiError(409, 'TOKEN_EXISTS', 'This token is already in use.');
    const now = new Date().toISOString();
    const stream = { token, name, rtspUrl: rtspUrl ?? '', enabled, transport, pullMode, rollingEnabled, mediaFile, generation: randomUUID(), createdAt: now, updatedAt: now };
    this.db.prepare('INSERT INTO streams (token, name, rtspUrl, enabled, transport, pullMode, rollingEnabled, mediaFile, generation, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      token, name, stream.rtspUrl, Number(enabled), transport, pullMode, Number(rollingEnabled), mediaFile ?? null, stream.generation, now, now,
    );
    return stream;
  }

  /** 保存通过验证的设备及码流关联。 */
  createOnvif(input: unknown, source: OnvifSource, rtspUrl: string, transport: Transport) {
    const change = validateChange(input, this.allowedNetworks);
    if (change.rtspUrl !== undefined || change.transport !== undefined) {
      throw invalid('ONVIF streams require a verified URL and transport protocol.');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureNewOnvif(source, rtspUrl);
      const stream = this.create({ ...change, rtspUrl, transport });
      this.db.prepare('INSERT INTO onvif_sources (device, profile, token) VALUES (?, ?, ?)').run(
        source.identity, source.profile, stream.token,
      );
      this.db.exec('COMMIT');
      return stream;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 检查是否存在手动登记的视频源。 */
  hasManualSources() {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM streams WHERE mediaFile IS NULL AND token NOT IN (SELECT token FROM onvif_sources) LIMIT 1
    `).get());
  }

  /** 查找同一设备已登记的码流。 */
  existingOnvif(source: OnvifSource, rtspUrl?: string) {
    const match = this.db.prepare('SELECT token FROM onvif_sources WHERE device = ? AND profile = ?')
      .get(source.identity, source.profile)?.token as string | undefined;
    if (match || !rtspUrl) return match;
    return this.db.prepare(`
      SELECT token FROM streams WHERE mediaFile IS NULL AND token NOT IN (SELECT token FROM onvif_sources)
      AND rtsp_identity(rtspUrl) = ? ORDER BY createdAt, token LIMIT 1
    `).get(rtspIdentity(rtspUrl))?.token as string | undefined;
  }

  /** 检查连接地址是否与已有视频源重复。 */
  ensureNewRtsp(rtspUrl: string) {
    const token = this.db.prepare(`
      SELECT token FROM streams WHERE mediaFile IS NULL AND rtsp_identity(rtspUrl) = ? ORDER BY createdAt, token LIMIT 1
    `).get(rtspIdentity(rtspUrl))?.token as string | undefined;
    if (token) throw new ApiError(409, 'ONVIF_DUPLICATE', 'This profile was already added to stream ' + token);
  }

  /** 阻止同一设备码流被重复登记。 */
  ensureNewOnvif(source: OnvifSource, rtspUrl: string) {
    const token = this.existingOnvif(source, rtspUrl);
    if (token) throw new ApiError(409, 'ONVIF_DUPLICATE', 'This profile was already added to stream ' + token);
  }

  /** 更新指定视频源的字段。 */
  update(current: Stream, input: unknown) {
    if (current.deleting) throw new ApiError(409, 'STREAM_DELETING', 'This stream is being deleted.');
    const change = validateChange(input, this.allowedNetworks);
    if (change.token !== undefined && change.token !== current.token) {
      throw invalid('Tokens cannot be changed after creation.');
    }
    if (current.mediaFile && (change.rtspUrl !== undefined || change.transport !== undefined)) throw invalid('MP4 streams do not accept RTSP settings.');
    const next = { ...current, ...change, updatedAt: new Date().toISOString() };
    /** 更新指定视频源的字段。 */
    const update = () => this.db.prepare('UPDATE streams SET name=?, rtspUrl=?, enabled=?, transport=?, pullMode=?, rollingEnabled=?, updatedAt=? WHERE token=?')
      .run(next.name, next.rtspUrl, Number(next.enabled), next.transport, next.pullMode, Number(next.rollingEnabled), next.updatedAt, next.token);
    if (rtspIdentity(next.rtspUrl) === rtspIdentity(current.rtspUrl)) {
      update();
      return next;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      update();
      this.db.prepare('DELETE FROM onvif_sources WHERE token = ?').run(next.token);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return next;
  }

  /** 原子应用一批录像开关。 */
  setRolling(tokens: string[], enabled: boolean) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const update = this.db.prepare('UPDATE streams SET rollingEnabled=?, updatedAt=? WHERE token=?');
      const now = new Date().toISOString();
      for (const token of tokens) {
        this.require(token);
        update.run(Number(enabled), now, token);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 仅在原文件版本仍生效时切换媒体引用。 */
  replaceMedia(current: Stream, file: string) {
    const changed = this.db.prepare('UPDATE streams SET mediaFile=?, updatedAt=? WHERE token=? AND mediaFile=? AND deleting=0 AND generation=?')
      .run(file, new Date().toISOString(), current.token, current.mediaFile ?? '', current.generation);
    if (!changed.changes) throw new ApiError(409, 'STREAM_CHANGED', 'The MP4 stream has changed.');
    return this.require(current.token);
  }

  /** 标记删除并在同一事务内撤销该源的全部发布权限。 */
  markDeleting(token: string, generation: unknown) {
    const stream = this.require(token, true);
    if (generation !== stream.generation) {
      throw new ApiError(409, 'DELETE_CONFIRMATION_REQUIRED', 'Confirm deletion using the current stream details.');
    }
    if (stream.deleting) return stream;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE streams SET deleting=1, enabled=0 WHERE token=? AND generation=?').run(token, stream.generation);
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='push_target_exports' AND type='table'").get()) {
        this.db.prepare('DELETE FROM push_target_exports WHERE token=?').run(token);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.require(token, true);
  }

  /** 删除指定视频源及关联数据。 */
  delete(token: string) {
    this.db.prepare('DELETE FROM streams WHERE token = ?').run(token);
  }

  /** 释放视频源模块持有的资源。 */
  close() {
    this.db.close();
  }
}

/** 校验本次连接探测使用的临时参数。 */
export function validateProbe(input: unknown, allowedNetworks: string[] = []): Pick<Change, 'transport' | 'rtspUrl'> {
  const change = validateChange(input ?? {}, allowedNetworks);
  if (change.enabled !== undefined || change.token !== undefined || change.name !== undefined || change.pullMode !== undefined) {
    throw invalid('Connection tests accept only the RTSP URL and transport protocol.');
  }
  return change;
}

/** 校验查询关键词、页码和每页数量。 */
export function pagination(query: unknown) {
  const { q = '', page: rawPage = '1', pageSize: rawSize = '20' } = query as Record<string, unknown>;
  const page = toPage(rawPage, 1_000_000);
  const pageSize = toPage(rawSize, 100);
  if (typeof q !== 'string' || q.length > 200) throw invalid('The search term is too long.');
  return { q: q.trim(), page, pageSize };
}

/** 按视频源标识和连接参数生成引擎注册名。 */
export function engineName(stream: Pick<Stream, 'token' | 'rtspUrl' | 'transport' | 'mediaFile'>) {
  const key = JSON.stringify(stream.mediaFile ? [stream.token, stream.mediaFile] : [stream.token, stream.rtspUrl, stream.transport]);
  return 'webrtsp_' + createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/** 校验视频源编辑字段并整理变更。 */
function validateChange(input: unknown, allowedNetworks: string[] = []): Change {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('The request body must be a JSON object.');
  const fields = input as Record<string, unknown>;
  const change: Change = {};
  for (const [key, value] of Object.entries(fields)) {
    switch (key) {
      case 'token':
        if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
          throw invalid('The token must contain 1–64 letters, numbers, underscores, or hyphens.');
        }
        change.token = value;
        break;
      case 'name':
        if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) {
          throw invalid('The name must contain 1–100 characters.');
        }
        change.name = value.trim();
        break;
      case 'rtspUrl':
        change.rtspUrl = validateAddress(value, allowedNetworks);
        break;
      case 'enabled':
        if (typeof value !== 'boolean') throw invalid('Enabled status must be a Boolean.');
        change.enabled = value;
        break;
      case 'transport':
        if (value !== 'tcp' && value !== 'udp') throw invalid('The transport protocol must be TCP or UDP.');
        change.transport = value;
        break;
      case 'pullMode':
        if (value !== 'on-demand' && value !== 'always') throw invalid('Pull mode must be On demand or Always on.');
        change.pullMode = value;
        break;
      case 'rollingEnabled':
        if (typeof value !== 'boolean') throw invalid('Rolling recording status must be a Boolean.');
        change.rollingEnabled = value;
        break;
      default:
        throw invalid('The request contains unknown fields.');
    }
  }
  return change;
}

/** 校验 RTSP 地址、协议和允许访问的网络范围。 */
export function validateAddress(value: unknown, allowedNetworks: string[] = []) {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !/^rtsps?:\/\//i.test(value.trim()) ||
    /[\s#\\]|%(?![\da-f]{2})/i.test(value.trim())
  ) {
    throw invalid('Enter a complete RTSP URL.');
  }
  const url = URL.parse(value.trim());
  if (!url?.hostname || url.password.replace(/%2a/gi, '*') === '***' ||
      [...url.searchParams].some(([key, item]) => /pass|pwd|secret|token|auth|key|signature/i.test(key) && item === '***')) {
    throw invalid('Enter a valid RTSP URL and complete credentials.');
  }
  if (allowedNetworks.length && !allowedNetworks.some(network => hostMatchesNetwork(url.hostname, network))) {
    throw invalid('The RTSP URL is outside the allowed device networks.');
  }
  return url.href;
}

/** 判断主机地址是否落在允许的网络中。 */
function hostMatchesNetwork(hostname: string, network: string) {
  const normalized = network.trim().toLowerCase();
  if (!normalized) return false;
  if (hostname.toLowerCase() === normalized) return true;
  if (isIP(hostname) !== 4 || !/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(normalized)) return false;
  const [address, prefixText] = normalized.split('/');
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (prefix < 0 || prefix > 32) return false;
  /** 将地址分段合并为数值。 */
  const toNumber = (value: string) => value.split('.').reduce((result, octet) => result * 256 + Number(octet), 0) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (toNumber(hostname) & mask) === (toNumber(address!) & mask);
}

/** 提取用于判断 RTSP 地址重复的标识。 */
function rtspIdentity(value: string) {
  const url = URL.parse(value);
  if (!url) return null;
  const port = url.port || (url.protocol === 'rtsps:' ? '322' : '554');
  return JSON.stringify([url.protocol, url.hostname.toLowerCase(), port, url.pathname || '/', url.search]);
}

/** 校验分页参数及其上限。 */
function toPage(value: unknown, max: number) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw invalid('Invalid pagination parameters.');
  const number = Number(value);
  if (number < 1 || number > max) throw invalid('Pagination parameters are out of range.');
  return number;
}

/** 生成输入无效的业务错误。 */
function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

/** 将数据库记录转换为视频源对象。 */
function asStream(row: StreamRow): Stream {
  return { ...row, enabled: row.enabled === 1, rollingEnabled: row.rollingEnabled === 1, mediaFile: row.mediaFile ?? undefined, deleting: row.deleting === 1 };
}
