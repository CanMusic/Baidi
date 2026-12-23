import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Integrations } from '../../../apps/cloud/server/dist/integrations/store.js';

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
