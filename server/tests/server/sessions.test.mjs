import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Integrations } from '../../server/dist/integrations/store.js';

test('HLS 同一播放器允许并发，断网九十秒后即使业务续期也不能恢复', t => {
  let now = 0;
  const apps = new Integrations(':memory:', () => now);
  t.after(() => apps.close());
  const { key, id } = apps.createSession('a', 'cam', 'hls');
  let released = 0;
  const read = (player = 'first') => apps.claimHls(key, player, () => released++);
  assert.equal(read().sourceId, 'cam');
  assert.equal(read().sourceId, 'cam');
  assert.equal(read('other'), undefined);
  assert.equal(apps.endPlayer(key, 'other'), undefined);
  now += 60_000;
  apps.keepalive('a', id);
  now += 30_000;
  assert.equal(read(), undefined);
  apps.sweep();
  assert.equal(released, 1);
});

test('撤销所有者时只结束该所有者的会话', t => {
  const apps = new Integrations(':memory:');
  t.after(() => apps.close());
  const first = apps.createSession('admin:1', 'a', 'hls');
  const second = apps.createSession('admin:2', 'a', 'hls');
  apps.revokeOwner('admin:1');
  assert.equal(apps.allowsPlayback(first.key, 'hls'), false);
  assert.equal(apps.allowsPlayback(second.key, 'hls'), true);
});

test('旧应用升级只授予直播，再次启动保留管理员设置的两项权限', t => {
  const dir = mkdtempSync(join(tmpdir(), 'baidi-legacy-app-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'app.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE integration_apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, secretHash TEXT NOT NULL);
    INSERT INTO integration_apps VALUES ('original','原应用',1,'old')`);
  old.close();
  const apps = new Integrations(path);
  assert.equal(apps.allows('original', 'live'), true);
  assert.equal(apps.allows('original', 'playback'), false);
  apps.update('original', { playback: true, live: false });
  apps.close();
  const again = new Integrations(path);
  t.after(() => again.close());
  assert.equal(again.allows('original', 'live'), false);
  assert.equal(again.allows('original', 'playback'), true);
});

test('仅撤销回放时直播继续，回放续期后到期只回收一次', t => {
  let now = 0;
  const apps = new Integrations(':memory:', () => now);
  t.after(() => apps.close());
  const app = apps.create('视频平台', true, true);
  const live = apps.createSession(app.id, 'cam', 'hls');
  const vod = apps.createSession(app.id, 'cam', 'vod');
  let released = 0;
  apps.vod(app.id, vod.id, () => released++);
  apps.update(app.id, { playback: false });
  assert.equal(released, 1);
  assert.equal(apps.claimVod(vod.key, 'player'), undefined);
  assert.ok(apps.claimHls(live.key, 'player', () => {}));
  apps.update(app.id, { playback: true });
  assert.equal(apps.claimVod(vod.key, 'player'), undefined);
  const next = apps.createSession(app.id, 'cam', 'vod');
  apps.vod(app.id, next.id, () => released++);
  assert.ok(apps.claimVod(next.key, 'player'));
  assert.equal(apps.claimVod(next.key, 'second'), undefined);
  now = 30_000;
  assert.equal(apps.keepalive(app.id, next.id, 'vod').expiresAt, 120_000);
  now = 119_999;
  assert.ok(apps.claimVod(next.key, 'player'));
  now++;
  assert.equal(apps.claimVod(next.key, 'player'), undefined);
  apps.sweep();
  apps.sweep();
  assert.equal(released, 2);
});
