import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildApp } from '../../server/dist/app.js';
import { digestToken } from '../../server/dist/auth/crypto.js';
import { migrateCloudDatabase } from '../../server/dist/core/cloud-migration.js';
import { NodeStore } from '../../server/dist/push/store.js';

/** 只使用本用例创建的临时数据库。 */
function paths(t) {
  const dir = mkdtempSync(join(tmpdir(), 'baidi-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, legacy: join(dir, 'cloud.sqlite'), target: join(dir, 'server.sqlite') };
}

/** 使用 1.0.0 的表结构和授权字段，保留一条旧审计记录。 */
function seed(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE push_nodes (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL,
      tokenHash TEXT NOT NULL UNIQUE, sources TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE integration_apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, secretHash TEXT NOT NULL);
    CREATE TABLE auth_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, createdAt INTEGER NOT NULL,
      actorId INTEGER, action TEXT NOT NULL, target TEXT NOT NULL, source TEXT NOT NULL, outcome TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO push_nodes VALUES ('east', '东区', 1, ?, ?)").run(
    digestToken('a'.repeat(64)), JSON.stringify([{ id: 'CAM01', name: '车库' }]));
  db.prepare("INSERT INTO integration_apps VALUES ('client', '旧应用', 1, ?)").run(digestToken('old-secret'));
  db.prepare("INSERT INTO auth_audit VALUES (1, ?, 1, 'create', 'east', 'local', 'success')").run(Date.now());
  db.close();
}

test('首次安装跳过迁移，旧库与新库同时存在时沿用新库', async t => {
  const { dir, legacy, target } = paths(t);
  assert.equal(await migrateCloudDatabase(target), false);
  assert.deepEqual(readdirSync(dir), []);
  seed(target);
  writeFileSync(legacy, '无效的旧文件');
  const original = readFileSync(target);
  assert.equal(await migrateCloudDatabase(target), false);
  assert.deepEqual(readFileSync(target), original);
});

test('正常启动自动迁移节点、清单、审计和应用凭据，重启保留修改', async t => {
  const { legacy, target } = paths(t);
  seed(legacy);
  const original = readFileSync(legacy);
  const settings = { databasePath: target, auth: { mode: 'local' } };
  const app = await buildApp(settings);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/live/token',
      headers: { authorization: 'Basic ' + Buffer.from('client:old-secret').toString('base64'),
        'content-type': 'application/x-www-form-urlencoded' }, payload: 'grant_type=client_credentials' });
    assert.equal(response.statusCode, 200);
    const headers = { authorization: 'Bearer ' + response.json().access_token };
    const live = await app.inject({ url: '/api/live/sources', headers });
    assert.equal(live.json().items[0].id, 'cascade:east:CAM01');
    assert.equal((await app.inject({ url: '/api/playback/sources', headers })).statusCode, 403);
  } finally {
    await app.close();
  }
  const nodes = new NodeStore(target);
  assert.equal(nodes.authenticate('east', 'a'.repeat(64)), true);
  nodes.update('east', { name: '新名称' });
  nodes.close();
  const again = await buildApp(settings);
  await again.close();
  const db = new DatabaseSync(target, { readOnly: true });
  assert.equal(db.prepare('SELECT name FROM push_nodes').get().name, '新名称');
  assert.equal(db.prepare('SELECT action FROM auth_audit WHERE id=1').get().action, 'create');
  db.close();
  assert.deepEqual(readFileSync(legacy), original);
});

test('并发启动只发布一次完整快照，包含已提交的 WAL 数据', async t => {
  const { legacy, target } = paths(t);
  seed(legacy);
  const writer = new DatabaseSync(legacy);
  t.after(() => writer.close());
  writer.exec("PRAGMA journal_mode=WAL; UPDATE push_nodes SET name='已提交'; BEGIN; UPDATE push_nodes SET name='未提交'");
  const results = await Promise.all([migrateCloudDatabase(target), migrateCloudDatabase(target)]);
  assert.deepEqual(results.sort(), [false, true]);
  const db = new DatabaseSync(target, { readOnly: true });
  assert.equal(db.prepare('SELECT name FROM push_nodes').get().name, '已提交');
  db.close();
});

test('旧库损坏或结构错误时终止启动，修复后可以重试', async t => {
  const { dir, legacy, target } = paths(t);
  writeFileSync(legacy, 'invalid sqlite');
  await assert.rejects(buildApp({ databasePath: target, auth: { mode: 'local' } }));
  assert.deepEqual(readdirSync(dir), ['cloud.sqlite']);
  writeFileSync(legacy, '');
  await assert.rejects(migrateCloudDatabase(target));
  assert.deepEqual(readdirSync(dir), ['cloud.sqlite']);
  seed(legacy);
  assert.equal(await migrateCloudDatabase(target), true);
  assert.deepEqual(readdirSync(dir).sort(), ['cloud.sqlite', 'server.sqlite']);
});

test('残留事务文件阻止导入，保留原文件供恢复', async t => {
  const { legacy, target } = paths(t);
  seed(legacy);
  writeFileSync(target + '-wal', '旧事务');
  await assert.rejects(migrateCloudDatabase(target), /缺少事务文件对应的 Server 主库/);
  assert.equal(readFileSync(target + '-wal', 'utf8'), '旧事务');
  assert.throws(() => readFileSync(target), { code: 'ENOENT' });
});

test('开发模式可从原 Cloud 目录迁移，其他数据库文件不参与迁移', async t => {
  const { legacy } = paths(t);
  const { target, dir } = paths(t);
  seed(legacy);
  assert.equal(await migrateCloudDatabase(join(dir, 'other.sqlite'), legacy), false);
  assert.equal(await migrateCloudDatabase(target, legacy), true);
  const nodes = new NodeStore(target);
  t.after(() => nodes.close());
  assert.equal(nodes.nodes()[0].name, '东区');
});
