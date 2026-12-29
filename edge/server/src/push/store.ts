import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { ApiError } from '../core/http.js';
import { openDatabase } from '../core/database.js';

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const secret = /^[a-f0-9]{64}$/;
export interface PushConfig {
  enabled: boolean;
  url: string;
  nodeId: string;
  token: string;
  ignoreCertificateErrors: boolean;
}
export interface PushTarget extends PushConfig { id: string; name: string }
export type Grant = { token: string; live: boolean; playback: boolean; playbackVersion: string };
export const defaultTarget = 'default';
export const emptyConfig: PushConfig = { enabled: false, url: '', nodeId: '', token: '', ignoreCertificateErrors: false };

/** 生成输入无效的业务错误。 */
function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

/** 校验推流服务器的基础地址。 */
function baseUrl(value: string) {
  if (!value) return '';
  // 限制路径字符，避免 FFmpeg 将前缀中的 % 解释为序号格式。
  if (!/^https?:\/\/[^/?#@\\\s]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(value) || !URL.canParse(value)) {
    throw invalid('Enter a valid HTTP or HTTPS server URL.');
  }
  return new URL(value).href.replace(/\/$/, '');
}

export class PushStore {
  private readonly db;

  /** 准备节点配置和发布清单表，保留实例密钥用于读写加密的推流凭据。 */
  constructor(path: string, private readonly key: Buffer) {
    this.db = openDatabase(path, /** 在同一事务中迁移旧连接和发布清单。 */ db => db.exec(`
      PRAGMA busy_timeout = 3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS push_config (
        id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, url TEXT NOT NULL,
        nodeId TEXT NOT NULL, token BLOB NOT NULL, ignoreCertificateErrors INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_exports (token TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS push_targets (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL,
        url TEXT NOT NULL, nodeId TEXT NOT NULL, token BLOB NOT NULL, ignoreCertificateErrors INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_target_exports (
        targetId TEXT NOT NULL REFERENCES push_targets(id) ON DELETE CASCADE,
        token TEXT NOT NULL, live INTEGER NOT NULL DEFAULT 1, playback INTEGER NOT NULL DEFAULT 0, playbackVersion TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(targetId, token)
      );
      INSERT OR IGNORE INTO push_targets
        SELECT 'default', 'Default Cloud', enabled, url, nodeId, token, ignoreCertificateErrors FROM push_config;
      INSERT OR IGNORE INTO push_targets
        SELECT 'default', 'Default Cloud', 0, '', '', X'', 0 WHERE EXISTS (SELECT 1 FROM push_exports);
      INSERT OR IGNORE INTO push_target_exports(targetId, token) SELECT 'default', token FROM push_exports;
      DELETE FROM push_config;
      DELETE FROM push_exports;
      COMMIT;
    `));
  }

  /** 读取默认目标，供旧版管理端使用。 */
  read(): PushConfig {
    const target = this.target(defaultTarget);
    if (!target) return { ...emptyConfig };
    const { id: _id, name: _name, ...config } = target;
    return config;
  }

  /** 保存默认目标，保留旧版管理接口。 */
  save(input: Record<string, unknown>, current: PushConfig): PushConfig {
    const { id: _id, name: _name, ...config } = this.saveTarget({ ...input, name: 'Default Cloud' }, {
      ...current, id: defaultTarget, name: 'Default Cloud',
    });
    return config;
  }

  /** 读取目标标识，凭据分别解密以隔离配置错误。 */
  targetIds() {
    return this.db.prepare('SELECT id FROM push_targets ORDER BY name, id').all().map(row => String(row.id));
  }

  /** 读取目标名称，不解密连接凭据。 */
  targetName(id: string) {
    const row = this.db.prepare('SELECT name FROM push_targets WHERE id = ?').get(id);
    return row ? String(row.name) : undefined;
  }

  /** 读取目标配置和用于控制连接的凭据。 */
  target(id: string): PushTarget | undefined {
    const row = this.db.prepare('SELECT * FROM push_targets WHERE id = ?').get(id);
    if (!row) return;
    const url = String(row.url);
    const nodeId = String(row.nodeId);
    const blob = Buffer.from(row.token as Uint8Array);
    return { id, name: String(row.name), enabled: Boolean(row.enabled), url, nodeId,
      token: blob.length ? this.decrypt(url, nodeId, row.ignoreCertificateErrors, blob) : '',
      ignoreCertificateErrors: Boolean(row.ignoreCertificateErrors) };
  }

  /** 获取指定目标的发布清单及并发更新版本。 */
  exports(targetId = defaultTarget) {
    const grants = this.db.prepare('SELECT * FROM push_target_exports WHERE targetId = ? ORDER BY token')
      .all(targetId).map(/** 恢复指定目标的权限和回放版本。 */ row => ({
        token: String(row.token), live: Boolean(row.live), playback: Boolean(row.playback), playbackVersion: String(row.playbackVersion),
      }));
    const tokens = grants.filter(item => item.live).map(item => item.token);
    const version = createHash('sha256').update(JSON.stringify(grants)).digest('hex');
    return { tokens, grants, version };
  }

  /** 新增或更新一个 Cloud 目标。 */
  saveTarget(input: Record<string, unknown>, current?: PushTarget) {
    const { enabled, name, nodeId, token = '', ignoreCertificateErrors = false } = input;
    if (typeof enabled !== 'boolean' || typeof name !== 'string' || !name.trim() || name.trim().length > 100 || typeof ignoreCertificateErrors !== 'boolean' ||
      typeof input.url !== 'string' || typeof nodeId !== 'string' || typeof token !== 'string') throw invalid('Invalid publishing target.');
    const url = baseUrl(input.url.trim());
    if (nodeId && !uuid.test(nodeId)) throw invalid('Invalid Edge ID.');
    if (token && !secret.test(token)) throw invalid('Invalid Edge secret.');
    const saved = token || (current?.url === url && current.nodeId === nodeId ? current.token : '');
    if (enabled && (!url || !nodeId || !saved)) throw invalid('Publishing requires a server URL, Edge ID, and Edge secret. Re-enter the secret when changing the destination.');
    const id = current?.id ?? randomUUID();
    if (url && nodeId && this.db.prepare('SELECT 1 FROM push_targets WHERE url=? AND nodeId=? AND id<>?').get(url, nodeId, id)) {
      throw new ApiError(409, 'DUPLICATE_PUSH_TARGET', 'This Cloud node is already configured.');
    }
    const ignore = url.startsWith('https:') && ignoreCertificateErrors;
    const blob = this.encrypt(url, nodeId, ignore, saved);
    this.db.prepare('INSERT INTO push_targets VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, url=excluded.url, nodeId=excluded.nodeId, token=excluded.token, ignoreCertificateErrors=excluded.ignoreCertificateErrors')
      .run(id, name.trim(), Number(enabled), url, nodeId, blob, Number(ignore));
    return { id, name: name.trim(), enabled, url, nodeId, token: saved, ignoreCertificateErrors: ignore } satisfies PushTarget;
  }

  /** 删除一个 Cloud 目标及其发布清单。 */
  removeTarget(id: string) {
    this.db.prepare('DELETE FROM push_targets WHERE id = ?').run(id);
  }

  /** 按清单版本更新权限，同时保留未变更的回放授权版本。 */
  setExports(sources: unknown, version: unknown, validate: (grant: Grant) => void, targetId = defaultTarget, preservePlayback = true) {
    if (version !== undefined && (typeof version !== 'string' || !secret.test(version))) throw invalid('Invalid published stream list version.');
    if (!Array.isArray(sources) || sources.length > 10000) throw invalid('Select local streams.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.exports(targetId);
      if (version !== undefined && previous.version !== version) {
        throw new ApiError(409, 'PUSH_EXPORTS_CONFLICT', 'The published stream list has changed. Refresh and review your selection.');
      }
      const old = new Map(previous.grants.map(item => [item.token, item]));
      const grants = new Map<string, Grant>();
      const legacy = preservePlayback && sources.every(value => typeof value === 'string');
      if (legacy) {
        for (const item of previous.grants) if (item.playback) grants.set(item.token, { ...item, live: false });
      }
      for (const value of sources) {
        const { token, live, playback } = typeof value === 'string' ? { token: value, live: true, playback: old.get(value)?.playback ?? false } : value ?? {};
        if (typeof token !== 'string' || typeof live !== 'boolean' || typeof playback !== 'boolean' || (!live && !playback)) throw invalid('Invalid stream grant.');
        const playbackVersion = playback ? old.get(token)?.playbackVersion || randomUUID() : '';
        const grant = { token, live, playback, playbackVersion };
        validate(grant);
        grants.set(token, grant);
      }
      if (targetId === defaultTarget) this.db.prepare("INSERT OR IGNORE INTO push_targets VALUES (?, 'Default Cloud', 0, '', '', X'', 0)").run(targetId);
      this.db.prepare('DELETE FROM push_target_exports WHERE targetId = ?').run(targetId);
      const insert = this.db.prepare('INSERT INTO push_target_exports VALUES (?, ?, ?, ?, ?)');
      for (const grant of grants.values()) insert.run(targetId, grant.token, Number(grant.live), Number(grant.playback), grant.playbackVersion);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 移除指定推流配置记录。 */
  remove(token: string) {
    this.db.prepare('DELETE FROM push_target_exports WHERE token = ?').run(token);
  }

  /** 释放推流配置模块持有的资源。 */
  close() {
    this.db.close();
  }

  /** 使用现有实例密钥保存目标凭据。 */
  private encrypt(url: string, nodeId: string, ignore: boolean, token: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([url, nodeId, Number(ignore)])));
    const data = cipher.update(token);
    cipher.final();
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }

  /** 校验凭据与目标绑定后解密。 */
  private decrypt(url: string, nodeId: string, ignoreValue: unknown, blob: Buffer) {
    const decipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify([url, nodeId, Number(ignoreValue)])));
    decipher.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString();
  }
}
