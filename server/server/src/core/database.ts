import { DatabaseSync } from 'node:sqlite';

/** 打开 SQLite 数据库，初始化失败时关闭连接。 */
export function openDatabase(path: string, initialize: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path);
  try {
    initialize(db);
    return db;
  } catch (error) {
    try {
      db.close();
    } finally {
      throw error;
    }
  }
}
