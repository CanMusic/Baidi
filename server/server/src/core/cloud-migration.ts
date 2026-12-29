import { statSync } from 'node:fs';
import { link, mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { FastifyBaseLogger } from 'fastify';

/** 核对快照完整性和旧版 Cloud 的业务表，避免将空库或其他产品的库作为迁移结果。 */
function verifySnapshot(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
      throw new Error('Cloud 数据库完整性检查失败');
    }
    db.prepare('SELECT id, name, enabled, tokenHash, sources FROM push_nodes LIMIT 0').get();
    db.prepare('SELECT id, name, enabled, secretHash FROM integration_apps LIMIT 0').get();
    db.prepare('SELECT id, createdAt, actorId, action, target, source, outcome FROM auth_audit LIMIT 0').get();
  } finally {
    db.close();
  }
}

/** 保留原库，将包含已提交 WAL 记录的快照原子发布到同一数据卷。 */
async function publishSnapshot(legacy: string, target: string) {
  const staging = await mkdtemp(join(dirname(target), '.cloud-migration-'));
  try {
    const snapshot = join(staging, 'server.sqlite');
    const source = new DatabaseSync(legacy, { readOnly: true });
    try {
      await backup(source, snapshot);
    } finally {
      source.close();
    }
    verifySnapshot(snapshot);
    try {
      // 并发启动时只有一个进程能创建目标，后到的进程沿用已发布的数据库。
      await link(snapshot, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** 只在正式库尚未创建时导入旧版 Cloud。容器同目录查找，开发环境可指定旧目录。 */
export async function migrateCloudDatabase(target: string, legacy = join(dirname(target), 'cloud.sqlite'),
    logger?: FastifyBaseLogger) {
  if (basename(target) !== 'server.sqlite') return false;
  try {
    if (statSync(target, { throwIfNoEntry: false })) return false;
    // 残留的事务文件可能属于另一份库，禁止把它们应用到新快照。
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (statSync(target + suffix, { throwIfNoEntry: false })) throw new Error('缺少事务文件对应的 Server 主库');
    }
    if (!statSync(legacy, { throwIfNoEntry: false })) return false;
    const migrated = await publishSnapshot(legacy, target);
    if (migrated) logger?.info({ event: 'database.migrated' }, '已从 cloud.sqlite 迁移到 server.sqlite，原库已保留');
    return migrated;
  } catch (error) {
    logger?.error({ event: 'database.migration.failed' }, 'Cloud 数据库迁移失败，请检查数据库文件、磁盘空间和目录权限');
    throw error;
  }
}
