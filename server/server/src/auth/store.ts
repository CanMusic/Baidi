import { DatabaseSync } from 'node:sqlite';

export class AuditStore {
  private readonly db: DatabaseSync;

  /** 仅保存审计事件，兼容已有数据库。 */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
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
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** 记录操作结果并清理过期事件。 */
  audit(event: { actorId?: number; action: string; target: string; source: string; outcome: string }, now = Date.now()) {
    this.db.prepare(`
      INSERT INTO auth_audit (createdAt, actorId, action, target, source, outcome)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(now, event.actorId ?? null, event.action, event.target.slice(0, 160), event.source.slice(0, 128), event.outcome.slice(0, 32));
    this.db.prepare('DELETE FROM auth_audit WHERE createdAt < ?').run(now - 180 * 24 * 60 * 60_000);
  }

  /** 释放审计数据库连接。 */
  close() {
    this.db.close();
  }
}
