import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../../apps/cloud/server/package.json', import.meta.url));
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const Fastify = require('fastify');
const websocket = require('@fastify/websocket');
const { WebSocket } = require('ws');
import { PushService } from '../../../../apps/cloud/server/dist/push/index.js';

const nodes = '/api/push/nodes';
const streams = '/api/push/streams/';
const sources = [{ id: 'CAM001', name: '入口' }, { id: 'CAM002', name: '出口' }];
const index = 'index.m3u8';
const manifest = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n' +
  '#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000000,\n0.m4s\n';

async function until(condition) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail('未观察到预期状态');
}

async function fixture(t, path = ':memory:') {
  const app = Fastify();
  await app.register(websocket);
  const withdrawn = [];
  const service = new PushService(path, app.log, id => withdrawn.push(id));
  service.routes(app);
  app.setErrorHandler((error, _request, reply) =>
    reply.code(error.status ?? error.statusCode ?? 500).send({ code: error.code }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    service.close();
    await app.close();
  });
  const admin = (method, url, payload) => app.inject({ method, url: nodes + url, payload });
  const { node, token } = (await admin('POST', '', { name: '东区' })).json();
  const id = 'cascade:' + node.id + ':CAM001';
  async function connect(secret = token, list = sources) {
    const socket = new WebSocket(origin.replace('http', 'ws') + streams + 'control', {
      headers: { 'X-WebRTSP-Node': node.id, 'X-WebRTSP-Token': secret },
    });
    const messages = [];
    socket.on('message', message => messages.push(JSON.parse(message)));
    await once(socket, 'open');
    const send = data => socket.send(JSON.stringify(data));
    send({ type: 'sources', sources: list });
    await until(() => service.connection(node.id).connected);
    const next = async () => {
      await until(() => messages.length > 0);
      return messages.shift();
    };
    return { socket, messages, send, next };
  }
  const put = (job, file, data = 'data') => app.inject({
    method: 'PUT', url: streams + job.streamId + '/' + file, payload: Buffer.from(data),
    headers: { authorization: 'Bearer ' + job.uploadToken },
  });
  async function start(peer, viewer = 'one') {
    const pending = service.read(id, viewer, index);
    const job = await peer.next();
    assert.equal(job.type, 'start');
    assert.equal(job.sourceId, 'CAM001');
    for (const [file, data] of [['init.mp4', 'init'], ['0.m4s', 'part'], [index, manifest]]) {
      const reply = await put(job, file, data);
      assert.equal(reply.statusCode, 204, reply.body);
    }
    assert.ok((await pending).toString().includes(job.streamId + '-0.m4s'));
    return job;
  }
  return { app, service, admin, connect, node, token, id, start, put, withdrawn };
}

test('节点鉴权、轮换、停用、清单持久化和删除', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'push-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cloud.sqlite');
  const { app, service, admin, connect, node, start, put, withdrawn, id } = await fixture(t, path);
  const route = '/' + node.id;
  assert.equal((await admin('POST', '', { name: ' ' })).statusCode, 400);
  assert.equal((await admin('PATCH', route, { enabled: 'no' })).statusCode, 400);
  assert.equal((await admin('PATCH', route, { name: '西区' })).json().name, '西区');
  await assert.rejects(connect('wrong'), /401/);
  const peer = await connect();
  const job = await start(peer);
  const list = (await admin('GET', '')).json().items;
  assert.deepEqual(list, [{ id: node.id, name: '西区', enabled: true, connected: true, reconnecting: false }]);
  const restarted = new PushService(path, app.log);
  assert.equal(restarted.sources().length, 2);
  assert.equal(restarted.sources()[0].available, false);
  restarted.close();
  const rotated = (await admin('POST', route + '/rotate')).json();
  assert.ok(withdrawn.includes(id));
  assert.equal((await put(job, '1.m4s')).statusCode, 401);
  await assert.rejects(connect(), /401/);
  await connect(rotated.token);
  await admin('PATCH', route, { enabled: false });
  await assert.rejects(connect(rotated.token), /401/);
  assert.equal((await admin('DELETE', route)).statusCode, 204);
  assert.deepEqual(service.sources(), []);
  assert.equal((await admin('DELETE', route)).statusCode, 404);
});

test('只在首次清单启动，同源共用，旧任务文件和上传凭据隔离，撤回源立即停止', async t => {
  const { service, connect, id, put, start, withdrawn } = await fixture(t);
  const peer = await connect();
  await assert.rejects(service.read(id, 'one', 'init.mp4'), { code: 'MEDIA_NOT_FOUND' });
  assert.equal(peer.messages.length, 0);
  const first = await start(peer);
  assert.equal((await put(first, 'key.bin')).statusCode, 400);
  assert.equal((await put(first, index, 'bad')).statusCode, 422);
  assert.equal((await put({ ...first, uploadToken: '0'.repeat(64) }, '2.m4s')).statusCode, 401);
  assert.equal((await service.read(id, 'one', first.streamId + '-init.mp4')).toString(), 'init');
  await service.read(id, 'two', index);
  service.release('one');
  assert.equal((await service.read(id, 'two', first.streamId + '-0.m4s')).toString(), 'part');
  service.release('two');
  assert.deepEqual(await peer.next(), { type: 'stop', streamId: first.streamId });
  const second = await start(peer);
  assert.notEqual(first.streamId, second.streamId);
  assert.equal((await put(first, '0.m4s')).statusCode, 401);
  await assert.rejects(service.read(id, 'one', first.streamId + '-0.m4s'), { code: 'MEDIA_NOT_FOUND' });
  peer.send({ type: 'sources', sources: [sources[1]] });
  assert.equal((await peer.next()).streamId, second.streamId);
  assert.deepEqual(withdrawn, [id]);
  await assert.rejects(service.read(id, 'one', index), { code: 'SOURCE_NOT_FOUND' });
  assert.equal((await put(second, '1.m4s')).statusCode, 401);
});

test('控制断线只分发现有流，恢复重用任务，任务丢失时使用新凭据', async t => {
  const { service, connect, id, put, start, node } = await fixture(t);
  const first = await connect();
  const job = await start(first);
  first.socket.terminate();
  await until(() => service.connection(node.id).reconnecting);
  await service.read(id, 'two', index);
  await assert.rejects(service.read(id.replace('001', '002'), 'three', index), { code: 'SOURCE_OFFLINE' });
  service.release('three');
  const peer = await connect();
  assert.deepEqual(await peer.next(), { ...job, resume: true });
  peer.send({ type: 'status', streamId: job.streamId, sourceId: job.sourceId, state: 'running' });
  peer.send({ type: 'status', streamId: job.streamId, sourceId: job.sourceId, state: 'error', code: 'TASK_MISSING' });
  assert.deepEqual(await peer.next(), { type: 'stop', streamId: job.streamId });
  assert.equal((await put(job, '1.m4s')).statusCode, 401);
  await assert.rejects(service.read(id, 'two', index), { code: 'SOURCE_UNAVAILABLE' });
  const replacement = await peer.next();
  assert.equal(replacement.type, 'start');
  assert.notEqual(replacement.streamId, job.streamId);
  peer.send({ type: 'status', streamId: replacement.streamId, sourceId: job.sourceId, state: 'error', code: 'UNSUPPORTED_VIDEO' });
  assert.equal((await peer.next()).type, 'stop');
  await assert.rejects(service.read(id, 'one', index), { code: 'UNSUPPORTED_VIDEO' });
});

test('断线期间每次重试保留需求，60 秒时撤销原授权，重连按需启动，30 秒无人观看停止', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100_000 });
  const { service, connect, id, put, start, node } = await fixture(t);
  const peer = await connect();
  const job = await start(peer);
  peer.socket.terminate();
  await until(() => service.connection(node.id).reconnecting);
  for (let i = 1; i <= 3; i++) {
    t.mock.timers.tick(20_000);
    await assert.rejects(service.read(id, 'one', index), { code: 'SOURCE_OFFLINE' });
    assert.equal((await put(job, i + '.m4s')).statusCode, i < 3 ? 204 : 401);
  }
  assert.equal(service.connection(node.id).reconnecting, false);
  const resumed = await connect();
  const next = await resumed.next();
  assert.equal(next.type, 'start');
  assert.notEqual(next.streamId, job.streamId);
  t.mock.timers.tick(15_000);
  await delay(15);
  t.mock.timers.tick(15_000);
  assert.equal((await resumed.next()).type, 'stop');
  assert.equal((await put(next, 'init.mp4')).statusCode, 401);
});

test('错误清单不能覆盖最后同步结果', async t => {
  const { service, connect } = await fixture(t);
  const peer = await connect();
  peer.send({ type: 'sources', sources: [sources[0], sources[0]] });
  assert.equal((await once(peer.socket, 'close'))[0], 1008);
  assert.equal(service.sources().length, 2);
});

test('预留容量用完时拒绝启动，已有流不受影响，释放后可重试', async t => {
  const { service, connect, token, node, start, id } = await fixture(t);
  const list = Array.from({ length: 33 }, (_, i) => ({ id: 'CAM' + String(i + 1).padStart(3, '0'), name: '入口' + i }));
  const peer = await connect(token, list);
  const job = await start(peer);
  const read = i => service.read('cascade:' + node.id + ':' + list[i].id, String(i), index);
  const pending = list.slice(1, 32).map((_, i) => assert.rejects(read(i + 1), { code: 'STREAM_PENDING' }));
  await assert.rejects(read(32), { code: 'CACHE_FULL' });
  await until(() => peer.messages.length === 31);
  assert.equal((await service.read(id, 'one', job.streamId + '-0.m4s')).toString(), 'part');
  service.release('1');
  const last = assert.rejects(read(32), { code: 'STREAM_PENDING' });
  await until(() => peer.messages.some(msg => msg.type === 'start' && msg.sourceId === list[32].id));
  for (let i = 2; i <= 32; i++) service.release(String(i));
  await Promise.all([...pending, last]);
});

test('持续重试十分钟不延长断线保留，节点恢复后自动推流', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100_000 });
  const { service, connect, start, id, node, put } = await fixture(t);
  const peer = await connect();
  const job = await start(peer);
  peer.socket.terminate();
  await until(() => service.connection(node.id).reconnecting);
  for (let seconds = 20; seconds <= 600; seconds += 20) {
    t.mock.timers.tick(20_000);
    await assert.rejects(service.read(id, 'one', index), { code: 'SOURCE_OFFLINE' });
    assert.equal(service.connection(node.id).reconnecting, seconds < 60);
  }
  assert.equal((await put(job, '0.m4s')).statusCode, 401);
  const resumed = await connect();
  const next = await start(resumed);
  assert.notEqual(next.streamId, job.streamId);
});

test('没有首帧时短暂等待后提示重试，20 秒媒体超时后更换任务', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100_000 });
  const { service, connect, id } = await fixture(t);
  const peer = await connect();
  const pending = assert.rejects(service.read(id, 'one', index), { code: 'STREAM_PENDING' });
  t.mock.timers.tick(3000);
  await pending;
  const job = await peer.next();
  t.mock.timers.tick(20_000);
  service.tick();
  assert.deepEqual(await peer.next(), { type: 'stop', streamId: job.streamId });
  t.mock.timers.tick(3000);
  service.tick();
  const retry = await peer.next();
  assert.equal(retry.type, 'start');
  assert.notEqual(retry.streamId, job.streamId);
});

test('同一节点连续认证失败只告警一次，正确凭据重连后报告恢复且不记录密钥', async t => {
  const { app, connect, node, token } = await fixture(t);
  const logs = [];
  /** 采集应用事件，排除框架自身的连接日志。 */
  const capture = entry => { if (entry.event) logs.push(entry); };
  t.mock.method(app.log, 'warn', capture);
  t.mock.method(app.log, 'info', capture);
  await assert.rejects(connect('invalid-test-secret'), /401/);
  await assert.rejects(connect('invalid-test-secret'), /401/);
  const peer = await connect();
  peer.socket.close();
  const auth = logs.filter(entry => entry.event.startsWith('push.auth.'));
  assert.deepEqual(auth.map(entry => entry.event), ['push.auth.denied', 'push.auth.recovered']);
  assert.equal(auth[0].nodeId, node.id);
  assert.equal(auth[1].retries, 1);
  assert.ok(!JSON.stringify(logs).includes(token));
  assert.doesNotMatch(JSON.stringify(logs), /invalid-test-secret/);
});
