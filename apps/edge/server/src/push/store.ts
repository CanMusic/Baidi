import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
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

/** 生成输入无效的业务错误。 */
function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

/** 校验推流服务器的基础地址。 */
function baseUrl(value: string) {
  if (!value) return '';
  // 限制路径字符，避免 FFmpeg 将前缀中的 % 解释为序号格式。
  if (!/^https?:\/\/[^/?#@\\\s]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(value) || !URL.canParse(value)) {
    throw invalid('请填写有效的 HTTP 或 HTTPS 服务地址');
  }
  return new URL(value).href.replace(/\/$/, '');
}

export class PushStore {
  private readonly db;

  /** 准备节点配置和发布清单表，保留实例密钥用于读写加密的推流凭据。 */
  constructor(path: string, private readonly key: Buffer) {
    this.db = openDatabase(path, /** 初始化节点配置和发布清单存储。 */ db => db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS push_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL, url TEXT NOT NULL, nodeId TEXT NOT NULL,
        token BLOB NOT NULL, ignoreCertificateErrors INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_exports (token TEXT PRIMARY KEY);
    `));
  }

  /** 读取已保存的配置。 */
  read(): PushConfig {
    const row = this.db.prepare('SELECT * FROM push_config').get();
    if (!row) return { enabled: false, url: '', nodeId: '', token: '', ignoreCertificateErrors: false };
    const url = String(row.url);
    const nodeId = String(row.nodeId);
    const blob = Buffer.from(row.token as Uint8Array);
    const decipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify([url, nodeId, row.ignoreCertificateErrors])));
    decipher.setAuthTag(blob.subarray(12, 28));
    const token = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString();
    return { enabled: Boolean(row.enabled), url, nodeId, token, ignoreCertificateErrors: Boolean(row.ignoreCertificateErrors) };
  }

  /** 校验并保存推流配置数据。 */
  save(input: Record<string, unknown>, current: PushConfig): PushConfig {
    const { enabled, nodeId, token = '', ignoreCertificateErrors = false } = input;
    if (typeof enabled !== 'boolean' || typeof ignoreCertificateErrors !== 'boolean' ||
        typeof input.url !== 'string' || typeof nodeId !== 'string' || typeof token !== 'string') {
      throw invalid('推流配置格式无效');
    }
    const url = baseUrl(input.url.trim());
    if (nodeId && !uuid.test(nodeId)) throw invalid('节点 ID 无效');
    if (token && !secret.test(token)) throw invalid('节点密钥无效');
    const saved = token || (current.url === url && current.nodeId === nodeId ? current.token : '');
    if (enabled && (!url || !nodeId || !saved)) throw invalid('启用推流需要服务地址、节点 ID 和节点密钥，修改目标后请重新输入密钥');
    const ignore = url.startsWith('https:') && ignoreCertificateErrors;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([url, nodeId, Number(ignore)])));
    const data = cipher.update(saved);
    cipher.final();
    const blob = Buffer.concat([iv, cipher.getAuthTag(), data]);
    this.db.prepare('INSERT OR REPLACE INTO push_config VALUES (1, ?, ?, ?, ?, ?)')
      .run(Number(enabled), url, nodeId, blob, Number(ignore));
    return { enabled, url, nodeId, token: saved, ignoreCertificateErrors: ignore };
  }

  /** 获取可发布的视频源和清单版本。 */
  exports() {
    const tokens = this.db.prepare('SELECT token FROM push_exports ORDER BY token').all().map(row => String(row.token));
    const version = createHash('sha256').update(JSON.stringify(tokens)).digest('hex');
    return { tokens, version };
  }

  /** 按清单版本更新允许推流的视频源。 */
  setExports(sources: unknown, version: unknown, validate: (token: string) => void) {
    if (version !== undefined && (typeof version !== 'string' || !secret.test(version))) throw invalid('发布清单版本无效');
    if (!Array.isArray(sources) || sources.some(value => typeof value !== 'string')) throw invalid('请选择本机视频源');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (version !== undefined && this.exports().version !== version) {
        throw new ApiError(409, 'PUSH_EXPORTS_CONFLICT', '发布清单已被修改，请刷新后核对选择');
      }
      this.db.exec('DELETE FROM push_exports');
      const insert = this.db.prepare('INSERT INTO push_exports VALUES (?)');
      for (const token of new Set<string>(sources)) {
        validate(token);
        insert.run(token);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 移除指定推流配置记录。 */
  remove(token: string) {
    this.db.prepare('DELETE FROM push_exports WHERE token = ?').run(token);
  }

  /** 释放推流配置模块持有的资源。 */
  close() {
    this.db.close();
  }
}
