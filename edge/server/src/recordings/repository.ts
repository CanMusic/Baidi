import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../core/database.js';

export type SessionState = 'starting' | 'recording' | 'waiting' | 'retrying' | 'paused';
export type RecordingKind = 'manual' | 'scheduled' | 'rolling';
export interface Session {
  id: string;
  token: string;
  sourceName: string;
  createdAt: string;
  kind: RecordingKind;
  planId?: string;
  occurrence?: string;
  stopped?: boolean;
  gapStartedAt?: string;
  status: SessionState;
  reason?: string;
}
export interface Attempt {
  id: string;
  token: string;
  sourceName: string;
  sessionId: string;
  kind?: RecordingKind;
  linked?: boolean;
  gapStartedAt?: string;
  previousAttemptId?: string;
  interrupted?: boolean;
  lastEnd?: number;
}
export interface RecordingFile {
  id: string;
  attemptId: string;
  basename: string;
  token: string;
  sourceName: string;
  kind?: RecordingKind | null;
  name: string;
  createdAt: string;
  endedAt?: string;
  linked?: boolean;
  deleting?: boolean;
  durationSeconds: number;
  sizeBytes: number;
  gapBefore?: { startedAt: string; endedAt: string };
}

interface FileFilters {
  kind?: RecordingKind;
  from?: string;
  to?: string;
  linked?: boolean;
}

export class RecordingRepository {
  private readonly db: DatabaseSync;

  /** 打开录像记录表并按文件创建时间建立索引，供回放列表分页查询。 */
  constructor(path: string) {
    this.db = openDatabase(path, /** 初始化录像索引及数据库选项。 */ db => db.exec(
      'PRAGMA busy_timeout = 3000;' +
      'CREATE TABLE IF NOT EXISTS recording_records (' +
        'kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind, id));' +
      'CREATE INDEX IF NOT EXISTS recording_files_date ON recording_records(json_extract(body, \'$.createdAt\')) WHERE kind=\'file\';' +
      "CREATE INDEX IF NOT EXISTS recording_files_source ON recording_records(body->>'$.token', body->>'$.createdAt') WHERE kind='file';" +
      "CREATE INDEX IF NOT EXISTS recording_rolling_end ON recording_records(body->>'$.endedAt') WHERE kind='file' AND body->>'$.linked'=1 AND body->>'$.kind'='rolling';",
    ));
  }

  /** 查询录像列表。 */
  list<T>(kind: string) {
    return this.db.prepare('SELECT body FROM recording_records WHERE kind=?').all(kind)
      .map(row => JSON.parse(String(row.body)) as T);
  }

  /** 按时间、来源和类型分页查询录像。 */
  filePage(q: string, token: string, page: number, pageSize: number, filters: FileFilters) {
    const date = "json_extract(body, '$.createdAt')";
    const conditions = [
      "kind='file'", "COALESCE(body->>'$.deleting',0)=0", "(?='' OR body->>'$.token'=?)",
      "(instr(lower(body->>'$.sourceName'), lower(?))>0 OR instr(lower(body->>'$.name'), lower(?))>0 OR instr(lower(body->>'$.token'), lower(?))>0)",
    ];
    const bindings = [token, token, q, q, q];
    if (filters.kind) {
      conditions.push("body->>'$.kind'=?");
      bindings.push(filters.kind);
    }
    if (filters.linked !== undefined) conditions.push(filters.linked ? "body->>'$.linked'=1" : "COALESCE(body->>'$.linked',0)=0");
    if (filters.from) {
      conditions.push("COALESCE(body->>'$.endedAt', strftime('%Y-%m-%dT%H:%M:%fZ', " + date +
        ", printf('+%f seconds', COALESCE(body->>'$.durationSeconds', 0))))>?");
      bindings.push(filters.from);
    }
    if (filters.to) {
      conditions.push(date + '<?');
      bindings.push(filters.to);
    }
    const where = 'WHERE ' + conditions.join(' AND ');
    const total = Number(this.db.prepare('SELECT count(*) AS total FROM recording_records ' + where).get(...bindings)?.total);
    const items = this.db.prepare('SELECT body FROM recording_records ' + where +
      ' ORDER BY ' + date + ' DESC, id LIMIT ? OFFSET ?')
      .all(...bindings, pageSize, (page - 1) * pageSize).map(row => JSON.parse(String(row.body)) as RecordingFile);
    return { total, items, page, pageSize };
  }

  /** 按标识查找录像记录。 */
  get<T>(kind: string, id: string) {
    const row = this.db.prepare('SELECT body FROM recording_records WHERE kind=? AND id=?').get(kind, id);
    return row ? JSON.parse(String(row.body)) as T : undefined;
  }

  /** 校验并保存录像数据。 */
  save<T extends { id: string }>(kind: string, record: T) {
    this.db.prepare('INSERT OR REPLACE INTO recording_records VALUES (?, ?, ?)').run(kind, record.id, JSON.stringify(record));
  }

  /** 读取该源升级后开始的录像尝试或已索引文件。 */
  linked<T>(kind: 'file' | 'attempt', token: string) {
    return this.db.prepare("SELECT body FROM recording_records WHERE kind=? AND body->>'$.token'=? AND body->>'$.linked'=1")
      .all(kind, token).map(row => JSON.parse(String(row.body)) as T);
  }

  /** 读取可自动回收的新版滚动文件。 */
  rollingFiles(cutoff?: string) {
    return this.db.prepare("SELECT body FROM recording_records WHERE kind='file' AND body->>'$.linked'=1 " +
      "AND body->>'$.kind'='rolling' AND (? IS NULL OR body->>'$.endedAt'<=? OR body->>'$.deleting'=1) " +
      "ORDER BY body->>'$.endedAt', id").all(cutoff ?? null, cutoff ?? null)
      .map(row => JSON.parse(String(row.body)) as RecordingFile);
  }

  /** 原子保存录像片段及其所属任务的进度。 */
  saveSegment(file: RecordingFile, attempt: Attempt) {
    this.transaction(/** 同时更新文件索引和任务进度。 */ () => {
      this.save('file', file);
      this.save('attempt', attempt);
    });
  }

  /** 结束当前录像尝试并维护会话和后继任务。 */
  completeAttempt(id: string, session?: Session, successor?: Attempt) {
    this.transaction(/** 提交后继任务和会话状态。 */ () => {
      if (session) this.save('session', session);
      if (successor) this.save('attempt', successor);
      this.remove('attempt', id);
    });
  }

  /** 在事务中执行变更，异常时回滚。 */
  private transaction(operation: () => void) {
    this.db.exec('BEGIN');
    try {
      operation();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 移除指定录像记录。 */
  remove(kind: string, id: string) {
    this.db.prepare('DELETE FROM recording_records WHERE kind=? AND id=?').run(kind, id);
  }

  /** 释放录像模块持有的资源。 */
  close() { this.db.close(); }
}
