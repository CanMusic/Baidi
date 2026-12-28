import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from '../../server/node_modules/fastify/fastify.js';
import { Reachability } from '../../server/dist/streams/reachability.js';
import { StreamStore } from '../../server/dist/streams/store.js';

test('相同地址合并探测，三次失败离线，一次成功恢复，七天后清理历史', async t => {
  const store = new StreamStore(':memory:');
  const first = store.create({ token: 'first', name: '入口', rtspUrl: 'rtsp://127.0.0.1:1554/a' });
  const second = store.create({ token: 'second', name: '出口', rtspUrl: 'rtsp://127.0.0.1:1554/b' });
  const disabled = store.create({ token: 'off', name: '仓库', rtspUrl: 'rtsp://127.0.0.1:1555/a', enabled: false });
  let online = false;
  let time = 1_800_000_000_000;
  let completed = 0;
  const probes = [];
  const camera = new Reachability(':memory:', store, Fastify().log, async () => false, () => { completed++; }, {
    intervalMs: 10, now: () => time,
    connect: async (host, port, _signal, timeout) => {
      probes.push([host, port, timeout]);
      return online;
    },
  });
  t.after(async () => { await camera.close(); store.close(); });
  const wait = async count => {
    for (let attempt = 0; attempt < 80 && completed < count; attempt++) await delay(2);
    assert.ok(completed >= count);
  };
  assert.equal(camera.status(first), 'unknown');
  camera.start();
  await wait(3);
  assert.equal(camera.status(first), 'offline');
  assert.equal(camera.status(second), 'offline');
  assert.equal(camera.status(disabled), 'disabled');
  assert.deepEqual(probes, Array.from({ length: completed }, () => ['127.0.0.1', 1554, 3000]));
  assert.equal(camera.history('first').length, 1);
  assert.equal(camera.history('first')[0].endedAt, null);
  time += 5000;
  online = true;
  await wait(completed + 1);
  assert.equal(camera.status(first), 'online');
  assert.equal(camera.history('first')[0].durationSeconds, 5);
  time += 7 * 86_400_000;
  await wait(completed + 1);
  assert.deepEqual(camera.history('first'), []);
  const changed = store.update(first, { rtspUrl: 'rtsp://127.0.0.1:1556/a' });
  assert.equal(camera.status(changed), 'unknown');
  camera.remove('first');
  assert.deepEqual(camera.history('first'), []);
});
