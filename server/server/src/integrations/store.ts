import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createToken, digestToken } from '../auth/crypto.js';
import { ApiError } from '../core/http.js';
type PlaybackMode = 'hls' | 'vod';
import { openDatabase } from '../core/database.js';

const tokenLifetime = 300_000;
const sessionLifetime = 90_000;
const maxSessions = 2048;

type AppRow = { id: string; name: string; enabled: number; secretHash: string; live: number; playback: number };
type Session = {
  id: string;
  secretHash: string;
  appId: string;
  sourceId: string;
  mode: PlaybackMode;
  expiresAt: number;
  playerHash?: string;
  reconnectUntil?: number;
  stop?: () => void;
  timer?: NodeJS.Timeout;
};

/** 提取可公开的应用信息，不返回密钥摘要。 */
function metadata({ id, name, enabled, live, playback }: AppRow) {
  return { id, client_id: id, name, enabled: enabled === 1, live: live === 1, playback: playback === 1 };
}

export class Integrations {
  private readonly db: DatabaseSync;
  private readonly tokens = new Map<string, { appId: string; expiresAt: number }>();
  private readonly sessions = new Map<string, Session>();
  private readonly cleanup: NodeJS.Timeout;

  /** 打开第三方应用凭据表，启动定时任务回收过期的访问令牌和播放会话。 */
  constructor(path: string, private readonly now = Date.now) {
    this.db = openDatabase(path, /** 初始化应用凭据表及数据库选项。 */ db => {
      db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS integration_apps (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, secretHash TEXT NOT NULL,
        live INTEGER NOT NULL DEFAULT 1, playback INTEGER NOT NULL DEFAULT 0
      );
    `);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [key, fallback] of [['live', 1], ['playback', 0]]) {
          if (!db.prepare("SELECT 1 FROM pragma_table_info('integration_apps') WHERE name=?").get(key!)) {
            db.exec('ALTER TABLE integration_apps ADD COLUMN ' + key + ' INTEGER NOT NULL DEFAULT ' + fallback);
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
    this.cleanup = setInterval(() => this.sweep(), 1000);
    this.cleanup.unref();
  }

  /** 查询第三方应用列表。 */
  list() {
    const rows = this.db.prepare('SELECT id, name, enabled, live, playback FROM integration_apps ORDER BY name, id').all();
    return (rows as unknown as AppRow[]).map(metadata);
  }

  /** 创建第三方应用记录。 */
  create(name: string, live = true, playback = false) {
    const id = randomUUID();
    const secret = createToken();
    this.db.prepare('INSERT INTO integration_apps (id, name, enabled, secretHash, live, playback) VALUES (?, ?, 1, ?, ?, ?)').run(id, name, digestToken(secret), Number(live), Number(playback));
    return { ...metadata(this.requireApp(id)), client_secret: secret };
  }

  /** 更新指定第三方应用的字段。 */
  update(id: string, changes: { name?: string; enabled?: boolean; live?: boolean; playback?: boolean }) {
    const old = this.requireApp(id);
    const enabled = changes.enabled ?? Boolean(old.enabled);
    const live = changes.live ?? Boolean(old.live);
    const playback = changes.playback ?? Boolean(old.playback);
    this.db.prepare('UPDATE integration_apps SET name = ?, enabled = ?, live = ?, playback = ? WHERE id = ?')
      .run(changes.name ?? old.name, Number(enabled), Number(live), Number(playback), id);
    if (!enabled) this.revokeOwner(id);
    else for (const session of this.sessions.values()) {
      if (session.appId === id && (session.mode === 'hls' ? !live : !playback)) this.remove(session);
    }
    return metadata(this.requireApp(id));
  }

  /** 轮换凭据并返回本次签发的新密钥。 */
  rotate(id: string) {
    const app = this.requireApp(id);
    const client_secret = createToken();
    this.db.prepare('UPDATE integration_apps SET secretHash = ? WHERE id = ?').run(digestToken(client_secret), id);
    this.revokeOwner(id);
    return { ...metadata(app), client_secret };
  }

  /** 删除指定第三方应用及关联数据。 */
  delete(id: string) {
    this.requireApp(id);
    this.db.prepare('DELETE FROM integration_apps WHERE id = ?').run(id);
    this.revokeOwner(id);
  }

  /** 校验客户端凭据并签发短期访问令牌。 */
  issue(id: string, secret: string) {
    const app = this.db.prepare('SELECT * FROM integration_apps WHERE id = ?').get(id) as AppRow | undefined;
    const provided = Buffer.from(digestToken(secret));
    const expected = Buffer.from(app?.secretHash ?? digestToken(''));
    if (!timingSafeEqual(provided, expected) || !app?.enabled) {
      throw new ApiError(401, 'INVALID_CLIENT', '应用凭据无效');
    }
    this.sweep();
    if (this.tokens.size >= maxSessions) throw new ApiError(429, 'TOKEN_CAPACITY', '访问令牌数量已达上限');
    const token = createToken();
    this.tokens.set(digestToken(token), { appId: id, expiresAt: this.now() + tokenLifetime });
    return { access_token: token, token_type: 'Bearer', expires_in: tokenLifetime / 1000 };
  }

  /** 校验访问凭据并返回授权主体。 */
  authorize(token: string) {
    const entry = this.tokens.get(digestToken(token));
    if (!entry || entry.expiresAt <= this.now()) throw new ApiError(401, 'INVALID_TOKEN', '访问令牌无效或已过期');
    return entry.appId;
  }

  /** 检查第三方应用当前拥有的能力。 */
  allows(appId: string, permission: 'live' | 'playback') {
    if (appId.startsWith('admin:')) return true;
    const row = this.db.prepare('SELECT live, playback FROM integration_apps WHERE id=? AND enabled=1').get(appId);
    return row?.[permission] === 1;
  }

  /** 创建带过期时间的会话并返回访问凭据。 */
  createSession(appId: string, sourceId: string, mode: PlaybackMode) {
    this.sweep();
    if (this.sessions.size >= maxSessions) throw new ApiError(429, 'SESSION_CAPACITY', '播放会话数量已达上限');
    const id = randomUUID();
    const secret = createToken();
    const expiresAt = this.now() + sessionLifetime;
    const session = { id, secretHash: digestToken(secret), appId, sourceId, mode, expiresAt };
    this.sessions.set(id, session);
    this.scheduleExpiry(session);
    return { id, key: id + '.' + secret, expiresAt };
  }

  /** 校验归属后延长会话有效期。 */
  keepalive(appId: string, id: string, mode?: PlaybackMode) {
    const session = this.ownedSession(appId, id, mode);
    session.expiresAt = this.now() + sessionLifetime;
    this.scheduleExpiry(session);
    return { expiresAt: session.expiresAt };
  }

  /** 仅允许会话所有者主动结束播放。 */
  end(appId: string, id: string, mode?: PlaybackMode) {
    this.remove(this.ownedSession(appId, id, mode));
  }

  /** 校验播放凭据、播放模式和会话有效期。 */
  allowsPlayback(key: string, mode: PlaybackMode) {
    const session = this.byKey(key);
    return session?.mode === mode && !this.expired(session);
  }

  // HLS 的清单、初始化段与媒体分片可并发请求。只在首次访问时绑定播放器。
  /** 首次访问时绑定播放器，允许同一播放器并发读取分片。 */
  claimHls(key: string, player: string, stop: () => void) {
    const session = this.byKey(key);
    if (!session || session.mode !== 'hls' || this.expired(session)) return;
    const hash = digestToken(player);
    if (session.playerHash && session.playerHash !== hash) return;
    session.playerHash = hash;
    session.stop ??= stop;
    session.reconnectUntil = this.now() + sessionLifetime;
    this.scheduleExpiry(session);
    return { sourceId: session.sourceId, owner: session.appId };
  }

  /** 读取所属的录像会话并登记失效处理。 */
  vod(appId: string, id: string, stop?: () => void) {
    const session = this.ownedSession(appId, id, 'vod');
    if (!this.allows(appId, 'playback')) throw new ApiError(403, 'PLAYBACK_DENIED', '应用没有录像回放权限');
    session.stop ??= stop;
    return { id: session.id, sourceId: session.sourceId, owner: session.appId, expiresAt: session.expiresAt };
  }

  /** 将 iframe 会话绑定到首个播放器。 */
  claimVod(key: string, player: string) {
    const session = this.byKey(key);
    if (!session || session.mode !== 'vod' || this.expired(session) || !this.allows(session.appId, 'playback')) return;
    const hash = digestToken(player);
    if (session.playerHash && session.playerHash !== hash) return;
    session.playerHash = hash;
    return this.vod(session.appId, session.id);
  }

  /** 核对播放器标识后释放对应的会话。 */
  endPlayer(key: string, player: string) {
    const session = this.byKey(key);
    if (!session || (session.playerHash && session.playerHash !== digestToken(player)) || this.expired(session)) return;
    this.remove(session);
    return session.id;
  }

  /** 结束指定视频源关联的全部会话。 */
  closeSource(sourceId: string, mode?: PlaybackMode) {
    for (const session of this.sessions.values()) {
      if (session.sourceId === sourceId && (!mode || session.mode === mode)) this.remove(session);
    }
  }

  /** 释放第三方应用模块持有的资源。 */
  close() {
    clearInterval(this.cleanup);
    for (const session of this.sessions.values()) this.remove(session);
    this.db.close();
  }

  /** 回收过期令牌和播放会话。 */
  sweep() {
    const now = this.now();
    for (const [key, token] of this.tokens) {
      if (token.expiresAt <= now) this.tokens.delete(key);
    }
    for (const session of this.sessions.values()) {
      if (this.expired(session)) this.remove(session);
    }
  }

  /** 按会话和重连时限中较早的时间安排回收。 */
  private scheduleExpiry(session: Session) {
    clearTimeout(session.timer);
    const deadline = Math.min(session.expiresAt, session.reconnectUntil ?? Infinity);
    session.timer = setTimeout(/** 到期时核对最新续期状态再释放会话。 */ () => {
      if (this.expired(session)) this.remove(session);
      else this.scheduleExpiry(session);
    }, Math.max(1, deadline - this.now()));
    session.timer.unref();
  }

  /** 判断会话是否超过授权期限或重连期限。 */
  private expired(session: Session) {
    const now = this.now();
    return session.expiresAt <= now || (session.reconnectUntil !== undefined && session.reconnectUntil <= now);
  }

  /** 获取已登记的第三方应用。 */
  private requireApp(id: string) {
    const row = this.db.prepare('SELECT * FROM integration_apps WHERE id = ?').get(id) as AppRow | undefined;
    if (!row) throw new ApiError(404, 'APP_NOT_FOUND', '第三方应用不存在');
    return row;
  }

  /** 校验会话归属并返回有效会话。 */
  private ownedSession(appId: string, id: string, mode?: PlaybackMode) {
    const session = this.sessions.get(id);
    if (!session || session.appId !== appId || (mode && mode !== session.mode) || this.expired(session)) {
      throw new ApiError(404, 'SESSION_NOT_FOUND', '播放会话不存在或已过期');
    }
    return session;
  }

  /** 按会话标识和密钥摘要查找会话。 */
  private byKey(key: string) {
    const [id, secret] = key.split('.');
    if (!id || !secret) return;
    const session = this.sessions.get(id);
    if (session && timingSafeEqual(Buffer.from(session.secretHash), Buffer.from(digestToken(secret)))) return session;
  }

  /** 删除会话并终止关联的播放连接。 */
  private remove(session: Session) {
    if (!this.sessions.delete(session.id)) return;
    clearTimeout(session.timer);
    session.stop?.();
  }

  /** 撤销指定所有者的令牌和播放会话。 */
  revokeOwner(appId: string) {
    for (const [key, token] of this.tokens) {
      if (token.appId === appId) this.tokens.delete(key);
    }
    for (const session of this.sessions.values()) {
      if (session.appId === appId) this.remove(session);
    }
  }
}
