import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ApiError } from '../core/http.js';
import { createCsrfToken, createToken, digestToken, hashPassword, verifyPasswordOrDummy } from './crypto.js';

const windowMs = 15 * 60_000;
const sessionMs = 12 * 60 * 60_000;
const accountLockMs = [15, 30, 60].map(minutes => minutes * 60_000);
const sourceLockMs = 15 * 60_000;
const sourceLimit = 20;

interface UserRow {
  id: number;
  username: string;
  passwordHash: string;
  enabled: number;
  lockLevel: number;
  createdAt: number;
}

interface AuthUser {
  id: number;
  username: string;
  enabled: boolean;
  createdAt: number;
}

interface AuthSession {
  token: string;
  csrfToken: string;
  expiresAt: number;
}

/** 过滤密码和锁定信息后返回公开账号字段。 */
function publicUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    enabled: Boolean(row.enabled),
    createdAt: row.createdAt,
  };
}

export class AuthStore {
  private readonly db: DatabaseSync;
  private readonly insertUser: StatementSync;

  /** 校验 32 字节实例密钥，按旧库是否包含 totpSecret 列选择账号写入语句。 */
  constructor(path: string, private readonly encryptionKey: Buffer) {
    if (encryptionKey.length !== 32) throw new Error('The authentication encryption key must be 32 bytes.');
    this.db = new DatabaseSync(path);
    try {
      this.initialize();
      // 旧数据库仍要求 totpSecret 列具有非空值。
      const legacy = this.db.prepare("SELECT 1 FROM pragma_table_info('auth_users') WHERE name = 'totpSecret'").get();
      this.insertUser = this.db.prepare(legacy
        ? "INSERT INTO auth_users (username, passwordHash, createdAt, totpSecret) VALUES (?, ?, ?, '')"
        : 'INSERT INTO auth_users (username, passwordHash, createdAt) VALUES (?, ?, ?)');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** 初始化存储结构并兼容已有数据。 */
  private initialize() {
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS auth_users (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        passwordHash TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        lockLevel INTEGER NOT NULL DEFAULT 0,
        lockedUntil INTEGER,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_failures (
        kind TEXT NOT NULL CHECK(kind IN ('account', 'source')),
        subject TEXT NOT NULL,
        failedCount INTEGER NOT NULL,
        windowStartedAt INTEGER NOT NULL,
        lockedUntil INTEGER,
        PRIMARY KEY (kind, subject)
      );
      CREATE TABLE IF NOT EXISTS auth_sessions (
        tokenHash TEXT PRIMARY KEY,
        userId INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
        expiresAt INTEGER NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expiresAt);
      CREATE TABLE IF NOT EXISTS auth_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        createdAt INTEGER NOT NULL,
        actorId INTEGER,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        source TEXT NOT NULL,
        outcome TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_audit_created ON auth_audit(createdAt DESC);
    `);
    this.db.prepare('DELETE FROM auth_audit WHERE createdAt < ?').run(Date.now() - 180 * 24 * 60 * 60_000);
  }

  /** 判断首次管理员初始化是否完成。 */
  get initialized() {
    return Boolean(this.db.prepare('SELECT 1 FROM auth_users LIMIT 1').get());
  }

  /** 在尚未初始化时创建首个管理员账号。 */
  async bootstrap(username: string, password: string, now = Date.now()) {
    this.validateCredentials(username, password);
    const passwordHash = await hashPassword(password);
    return this.transaction(/** 事务内再次检查是否已完成初始化。 */ () => {
      if (this.initialized) throw new ApiError(409, 'BOOTSTRAP_CLOSED', 'Initial account setup is unavailable.');
      const result = this.insertUser.run(username.trim(), passwordHash, now);
      return { id: Number(result.lastInsertRowid), username: username.trim(), createdAt: now };
    });
  }

  /** 检查重名并创建新账号。 */
  async createUser(username: string, password: string, now = Date.now()) {
    this.validateCredentials(username, password);
    if (!this.initialized) throw new ApiError(409, 'BOOTSTRAP_REQUIRED', 'Set up an administrator account first.');
    const passwordHash = await hashPassword(password);
    let result;
    try {
      result = this.insertUser.run(username.trim(), passwordHash, now);
    } catch (error) {
      // 此处唯一性约束冲突只可能来自账号名重复。
      if (error instanceof Error && 'errcode' in error && error.errcode === 2067 && this.usernameExists(username)) {
        throw new ApiError(409, 'USERNAME_EXISTS', 'This username is already in use.');
      }
      throw error;
    }
    return { id: Number(result.lastInsertRowid), username: username.trim(), enabled: true, createdAt: now };
  }

  /** 按创建顺序返回账号列表。 */
  listUsers() {
    const rows = this.db.prepare('SELECT * FROM auth_users ORDER BY createdAt, id').all() as unknown as UserRow[];
    return rows.map(publicUser);
  }

  /** 更新密码并撤销该账号的存量会话。 */
  async resetUser(userId: number, password: string, currentSession?: string) {
    this.validatePassword(password);
    const passwordHash = await hashPassword(password);
    return this.transaction(/** 修改密码前重新验证会话归属。 */ () => {
      if (currentSession && this.findSession(currentSession)?.id !== userId) {
        throw new ApiError(401, 'AUTHENTICATION_REQUIRED', 'Sign in again.');
      }
      const user = this.db.prepare(`
        UPDATE auth_users SET passwordHash = ?, lockLevel = 0
        WHERE id = ? RETURNING username
      `).get(passwordHash, userId) as { username: string } | undefined;
      if (!user) return undefined;
      this.clearAccountFailures(user.username);
      this.revokeUserSessions(userId);
      return true;
    });
  }

  /** 设置账号状态，停用时撤销已有会话。 */
  setUserEnabled(userId: number, enabled: boolean) {
    return this.transaction(/** 停用账号时同步撤销会话。 */ () => {
      const result = this.db.prepare('UPDATE auth_users SET enabled = ? WHERE id = ?').run(Number(enabled), userId);
      if (!result.changes) return false;
      if (!enabled) this.revokeUserSessions(userId);
      return true;
    });
  }

  /** 写入审计记录并清理超过保留期限的记录。 */
  audit(event: { actorId?: number; action: string; target: string; source: string; outcome: string }, now = Date.now()) {
    this.db.prepare(`
      INSERT INTO auth_audit (createdAt, actorId, action, target, source, outcome)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(now, event.actorId ?? null, event.action, event.target.slice(0, 160), event.source.slice(0, 128), event.outcome.slice(0, 32));
    this.db.prepare('DELETE FROM auth_audit WHERE createdAt < ?').run(now - 180 * 24 * 60 * 60_000);
  }

  /** 按时间倒序获取限制数量的审计记录。 */
  listAudit(limit = 100) {
    return this.db.prepare(`
      SELECT a.id, a.createdAt, u.username AS actor, a.action, a.target, a.source, a.outcome
      FROM auth_audit a LEFT JOIN auth_users u ON u.id = a.actorId
      ORDER BY a.createdAt DESC, a.id DESC LIMIT ?
    `).all(Math.max(1, Math.min(500, Math.trunc(limit)))) as {
      id: number; createdAt: number; actor: string | null; action: string; target: string; source: string; outcome: string;
    }[];
  }

  /** 通过账号编号读取公开信息。 */
  getUser(id: number) {
    const row = this.db.prepare('SELECT * FROM auth_users WHERE id = ?').get(id) as UserRow | undefined;
    return row && publicUser(row);
  }

  /** 检查账号名称是否已被占用。 */
  usernameExists(username: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM auth_users WHERE username = ? COLLATE NOCASE').get(username.trim()));
  }

  /** 校验账号和密码并拒绝停用的账号。 */
  async verifyCredentials(username: string, password: string) {
    const row = this.db.prepare('SELECT * FROM auth_users WHERE username = ? COLLATE NOCASE').get(username.trim()) as UserRow | undefined;
    if (!await verifyPasswordOrDummy(password, row?.passwordHash) || !row || !row.enabled) return undefined;
    // 计算密码摘要期间账号凭据可能已经重置。
    const current = this.db.prepare('SELECT * FROM auth_users WHERE id = ? AND passwordHash = ? AND enabled = 1')
      .get(row.id, row.passwordHash) as UserRow | undefined;
    return current && publicUser(current);
  }

  /** 签发登录凭据并保存会话的有效期。 */
  createSession(userId: number, now = Date.now()): AuthSession {
    const user = this.getUser(userId);
    if (!user?.enabled) throw new Error('This account is unavailable.');
    const token = createToken();
    const csrfToken = createCsrfToken(token, this.encryptionKey);
    const expiresAt = now + sessionMs;
    this.db.prepare('INSERT INTO auth_sessions (tokenHash, userId, expiresAt, createdAt) VALUES (?, ?, ?, ?)')
      .run(digestToken(token), userId, expiresAt, now);
    return { token, csrfToken, expiresAt };
  }

  /** 验证会话有效期及其关联账号的状态。 */
  findSession(token: string, now = Date.now()) {
    const row = this.db.prepare(`
      SELECT u.id, u.username, u.enabled, u.createdAt
      FROM auth_sessions s JOIN auth_users u ON u.id = s.userId
      WHERE s.tokenHash = ? AND s.expiresAt > ? AND u.enabled = 1
    `).get(digestToken(token), now) as UserRow | undefined;
    if (!row) {
      this.db.prepare('DELETE FROM auth_sessions WHERE expiresAt <= ?').run(now);
      return undefined;
    }
    return publicUser(row);
  }

  /** 核对请求令牌是否属于当前会话。 */
  verifyCsrf(token: string, csrfToken: string) {
    const actual = Buffer.from(digestToken(csrfToken));
    const expected = Buffer.from(digestToken(createCsrfToken(token, this.encryptionKey)));
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  /** 获取登录会话对应的请求令牌。 */
  csrfToken(token: string) {
    return createCsrfToken(token, this.encryptionKey);
  }

  /** 撤销指定的登录会话。 */
  revokeSession(token: string) {
    return this.db.prepare('DELETE FROM auth_sessions WHERE tokenHash = ?').run(digestToken(token)).changes > 0;
  }

  /** 撤销指定账号的全部登录会话。 */
  revokeUserSessions(userId: number) {
    return Number(this.db.prepare('DELETE FROM auth_sessions WHERE userId = ?').run(userId).changes);
  }

  /** 分别累计账号和来源的登录失败次数。 */
  recordFailure(username: string, source: string, now = Date.now()) {
    const currentUser = this.db.prepare('SELECT lockLevel FROM auth_users WHERE username = ? COLLATE NOCASE').get(username.trim()) as { lockLevel: number } | undefined;
    const accountLocked = currentUser && this.addFailure('account', username.trim().toLowerCase(), now) >= 3;
    const address = this.addFailure('source', source, now);
    const sourceLocked = address >= sourceLimit;
    let lockedUntil: number | null = null;
    if (accountLocked && currentUser) {
      const lockMs = accountLockMs[Math.min(currentUser.lockLevel, accountLockMs.length - 1)]!;
      lockedUntil = now + lockMs;
      this.db.prepare('UPDATE auth_users SET lockLevel = min(lockLevel + 1, 2), lockedUntil = ? WHERE username = ? COLLATE NOCASE')
        .run(lockedUntil, username.trim());
    }
    if (sourceLocked) {
      const sourceUntil = now + sourceLockMs;
      lockedUntil = Math.max(lockedUntil ?? 0, sourceUntil);
      this.db.prepare("UPDATE auth_failures SET lockedUntil = ? WHERE kind = 'source' AND subject = ?").run(sourceUntil, source);
    }
    return { lockedUntil };
  }

  /** 判断当前请求是否仍处于冻结期。 */
  isLocked(username: string, source: string, now = Date.now()) {
    const account = this.db.prepare('SELECT lockedUntil FROM auth_users WHERE username = ? COLLATE NOCASE').get(username.trim()) as { lockedUntil: number | null } | undefined;
    const address = this.db.prepare("SELECT lockedUntil FROM auth_failures WHERE kind = 'source' AND subject = ?").get(source) as { lockedUntil: number | null } | undefined;
    const lockedUntil = Math.max(account?.lockedUntil ?? 0, address?.lockedUntil ?? 0);
    return lockedUntil > now ? lockedUntil : null;
  }

  /** 清除账号的失败记录。 */
  clearAccountFailures(username: string) {
    this.db.prepare('UPDATE auth_users SET lockedUntil = NULL WHERE username = ? COLLATE NOCASE').run(username.trim());
    this.db.prepare("DELETE FROM auth_failures WHERE kind = 'account' AND subject = ?").run(username.trim().toLowerCase());
  }

  /** 释放账号模块持有的资源。 */
  close() {
    this.db.close();
  }

  /** 在事务中执行变更，异常时回滚。 */
  private transaction<T>(write: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 更新当前失败窗口和冻结时间。 */
  private addFailure(kind: 'account' | 'source', subject: string, now: number) {
    const row = this.db.prepare('SELECT failedCount, windowStartedAt, lockedUntil FROM auth_failures WHERE kind = ? AND subject = ?')
      .get(kind, subject) as { failedCount: number; windowStartedAt: number; lockedUntil: number | null } | undefined;
    if (row?.lockedUntil && row.lockedUntil > now) return row.failedCount;
    const withinWindow = row && now - row.windowStartedAt < windowMs;
    const failedCount = withinWindow ? row.failedCount + 1 : 1;
    const windowStartedAt = withinWindow ? row.windowStartedAt : now;
    this.db.prepare(`
      INSERT INTO auth_failures (kind, subject, failedCount, windowStartedAt, lockedUntil)
      VALUES (?, ?, ?, ?, NULL)
      ON CONFLICT(kind, subject) DO UPDATE SET failedCount = excluded.failedCount,
        windowStartedAt = excluded.windowStartedAt, lockedUntil = NULL
    `).run(kind, subject, failedCount, windowStartedAt);
    return failedCount;
  }

  /** 检查账号和密码是否符合创建要求。 */
  private validateCredentials(username: string, password: string) {
    if (!/^[^\s]{3,64}$/.test(username.trim())) throw new ApiError(400, 'INVALID_INPUT', 'The username must contain 3–64 characters without spaces.');
    this.validatePassword(password);
  }

  /** 检查密码长度和格式。 */
  private validatePassword(password: string) {
    const bytes = Buffer.byteLength(password, 'utf8');
    if (bytes < 12 || bytes > 1024) throw new ApiError(400, 'INVALID_INPUT', 'The password must contain 12–1024 bytes.');
  }
}
