import { createRequire } from 'node:module';
const require = createRequire(new URL('../../server/package.json', import.meta.url));
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
const { WebSocket, WebSocketServer } = require('ws');
import { buildApp } from '../../server/dist/app.js';
import { loggerOptions } from '../../server/dist/core/logger.js';
import { Engine } from '../../server/dist/streams/engine.js';
import { readMedia } from '../../server/dist/streams/media.js';
import { engineName, validateAddress } from '../../server/dist/streams/store.js';
import { RuntimeMonitor } from '../../server/dist/system/runtime.js';

const rtspUrl = 'rtsp://operator:camera-password@camera.local/main?password=query-password&mode=1';

async function removeStream(app, token) {
  const url = '/api/streams/' + token;
  const confirmation = (await app.inject(url + '/deletion')).json().confirmation;
  return app.inject({ method: 'DELETE', url, payload: { confirmation } });
}

test('设备网络白名单限制 RTSP 目标', () => {
  assert.equal(validateAddress('rtsp://10.20.30.40/live', ['10.20.0.0/16']), 'rtsp://10.20.30.40/live');
  assert.throws(() => validateAddress('rtsp://10.21.30.40/live', ['10.20.0.0/16']), /allowed device networks/);
});

async function fakeEngine(t) {
  const streams = new Map();
  const requests = [];
  const preloads = new Set();
  let rejectPreload = false;
  let available = true;
  let listReply = reply => reply.end(JSON.stringify(Object.fromEntries(streams)));
  const sendProbe = reply => reply.end(JSON.stringify({ producers: [{
    medias: ['video, recvonly, H264', 'audio, recvonly, MPEG4-GENERIC/48000/2'], sdp: 'a=framesize:96 1280-720',
  }] }));
  let probeReply = sendProbe;
  const server = createServer((request, reply) => {
    const url = new URL(request.url, 'http://localhost');
    requests.push([request.method, url]);
    if (!available) {
      reply.writeHead(503).end(rtspUrl);
      return;
    }
    if (url.pathname === '/api') return reply.end('{}');
    const src = url.searchParams.get('src');
    if (url.pathname === '/api/preload') {
      if (request.method === 'GET') return reply.end(JSON.stringify(Object.fromEntries([...preloads].map(key => [key, {}]))));
      if (request.method === 'DELETE') {
        preloads.delete(src);
        const stream = streams.get(src);
        if (stream) {
          stream.consumers = stream.consumers.filter(consumer => consumer.format_name !== 'preload');
          if (!stream.consumers.length) stream.producers = [];
        }
        return reply.end();
      }
      if (rejectPreload || !streams.has(src)) return reply.writeHead(503).end();
      preloads.add(src);
      const stream = streams.get(src);
      stream.consumers = [{ format_name: 'preload' }];
      stream.producers = [{ id: 1, bytes_recv: 100, medias: ['video, recvonly, H264', 'audio, recvonly, MPEG4-GENERIC/48000/2'] }];
      return reply.end();
    }
    if (request.method === 'PUT') {
      streams.set(url.searchParams.get('name'), { producers: [{ url: src }], consumers: null });
      reply.end();
    } else if (request.method === 'DELETE') {
      streams.delete(src);
      reply.end();
    } else {
      reply.setHeader('content-type', 'application/json');
      if (!src) listReply(reply);
      else if (!streams.has(src)) reply.writeHead(404).end(JSON.stringify({}));
      else if (url.searchParams.has('video')) {
        probeReply(reply, src, sendProbe);
      } else reply.end(JSON.stringify(streams.get(src)));
    }
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, request) => {
    assert.equal(new URL(request.url, 'http://localhost').searchParams.has('dst'), false);
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      if (message.value === 'bad') {
        socket.send(JSON.stringify({ type: 'error', value: rtspUrl }));
      } else if (message.value === 'unsupported') {
        socket.send(JSON.stringify({ type: 'error', value: 'webrtc/offer: streams: codecs not matched: ' + rtspUrl }));
      } else if (message.type === 'mse') {
        socket.send(JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1.640028"' }));
        socket.send(Buffer.from([1, 2, 3]));
      } else if (message.type === 'webrtc/offer') {
        socket.send(JSON.stringify({ type: 'webrtc/answer', value: 'v=0' }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close();
  });
  return {
    streams, requests, preloads, url: `http://127.0.0.1:${server.address().port}`,
    setRejectPreload(value) { rejectPreload = value; }, setAvailable(value) { available = value; },
    setProbeReply(value) { probeReply = value; }, setListReply(value) { listReply = value; },
  };
}

async function listen(engine, settings = {}) {
  const app = await buildApp({
    databasePath: ':memory:', go2rtcUrl: engine.url, syncIntervalMs: 30,
    ...settings,
  });
  await app.ready();
  return app;
}

function insert(app, data = {}) {
  return app.inject({ method: 'POST', url: '/api/streams', payload: { token: 'camera', name: '一号摄像头', rtspUrl, ...data } });
}

test('删除视频源的日志经过脱敏后仍能关联创建时的源标识', async t => {
  const app = await listen(await fakeEngine(t));
  const logs = [];
  const sink = require('fastify')({ logger: { ...loggerOptions('info'),
    stream: { write: line => logs.push(JSON.parse(line)) } } });
  t.after(() => app.close());
  t.after(() => sink.close());
  t.mock.method(app.log, 'info', sink.log.info.bind(sink.log));
  assert.equal((await insert(app)).statusCode, 201);
  assert.equal((await removeStream(app, 'camera')).statusCode, 204);
  assert.deepEqual(logs.filter(log => ['stream.created', 'stream.deleted'].includes(log.event))
    .map(log => [log.event, log.sourceId]), [['stream.created', 'camera'], ['stream.deleted', 'camera']]);
  assert.doesNotMatch(JSON.stringify(logs), /camera-password|query-password|"token":/);
});

test('视频源可增查改删，返回完整地址并按关键字分页', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  const created = await insert(app);
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().status.state, 'idle');
  assert.equal(created.json().rtspUrl, rtspUrl);
  assert.equal(created.json().pullMode, 'on-demand');
  assert.equal((await insert(app)).statusCode, 409);
  assert.equal((await insert(app, { token: 'other', name: '二号摄像头' })).statusCode, 201);
  const list = await app.inject('/api/streams?q=一号&page=1&pageSize=1');
  assert.equal(list.json().total, 1);
  assert.equal(list.json().items[0].name, '一号摄像头');
  assert.equal(list.json().items[0].rtspUrl, rtspUrl);
  assert.equal((await app.inject('/api/streams?q=camera.local%2Fmain')).json().total, 2);
  assert.equal((await app.inject('/api/streams?q=camera-password')).json().total, 0);
  assert.equal((await app.inject('/api/streams?q=query-password')).json().total, 0);
  assert.equal((await app.inject('/api/streams/camera')).json().rtspUrl, rtspUrl);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/streams/camera', payload: { token: 'changed' } })).statusCode, 400);
  const edited = await app.inject({ method: 'PUT', url: '/api/streams/camera', payload: { name: '新名称', enabled: false } });
  assert.equal(edited.json().status.state, 'disabled');
  assert.equal(edited.json().name, '新名称');
  assert.equal(engine.streams.size, 1);
  assert.equal((await removeStream(app, 'camera')).statusCode, 204);
  assert.equal((await app.inject('/api/streams/camera')).statusCode, 404);
  assert.equal((await removeStream(app, 'camera')).statusCode, 404);
});

test('拒绝错误地址、保留标识、错误分页和失效的输入格式', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  for (const payload of [
    { rtspUrl: 'http://example.com/a' }, { rtspUrl: 'rtsp://host/a#backchannel=1' },
    { rtspUrl: 'rtsp://a:***@host/a' }, { rtspUrl: 'rtsp://host:bad/a' },
    { token: 'bad/token' }, { token: 'webrtsp_bad/path' },
    { name: ' ' }, { transport: 'ws' }, { enabled: 'false' }, { pullMode: 'invalid' },
  ]) {
    assert.equal((await insert(app, payload)).statusCode, 400, JSON.stringify(payload));
  }
  assert.equal((await app.inject('/api/streams?page=0')).statusCode, 400);
  assert.equal((await app.inject('/api/streams?pageSize=99999')).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/streams', payload: {} })).statusCode, 400);
  for (const path of ['/', '/none', '/api/ws']) assert.equal((await app.inject(path)).statusCode, 404);
});

test('连接测试返回媒体信息，草稿支持 UDP 并清除临时流', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  assert.equal((await insert(app, { enabled: false })).statusCode, 201);
  const answer = await app.inject({ method: 'POST', url: '/api/streams/camera/test', payload: { transport: 'udp' } });
  assert.deepEqual(answer.json(), { ok: true, message: 'RTSP connection succeeded.', videoCodec: 'H264', audioCodec: 'AAC', width: 1280, height: 720 });
  assert.equal(engine.streams.size, 0);
  assert.ok(engine.requests.some(([method, url]) => method === 'PUT' && url.searchParams.get('src').includes('transport=udp')));
  assert.equal((await app.inject({ method: 'POST', url: '/api/streams/none/test' })).statusCode, 404);
  engine.setAvailable(false);
  const unreachable = await app.inject({ method: 'POST', url: '/api/streams/camera/test' });
  assert.equal(unreachable.json().ok, false);
  assert.doesNotMatch(unreachable.body, /camera-password/);
});

test('损坏的引擎条目隔离到单个视频源，已占用的配置不重复写入', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  const key = engineName({ token: 'camera', rtspUrl, transport: 'tcp' });
  engine.streams.set(key, { producers: [{ medias: [{ url: rtspUrl }] }], consumers: null });
  const created = await insert(app);
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().status.state, 'unavailable');
  const healthy = await insert(app, { token: 'healthy' });
  assert.equal(healthy.statusCode, 201);
  assert.equal(healthy.json().status.state, 'idle');
  const udpKey = engineName({ token: 'camera', rtspUrl, transport: 'udp' });
  engine.streams.set(udpKey, { producers: [], consumers: [null] });
  const edited = await app.inject({ method: 'PUT', url: '/api/streams/camera', payload: { transport: 'udp' } });
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.json().status.state, 'unavailable');
  const list = await app.inject('/api/streams');
  assert.equal(list.statusCode, 200);
  assert.deepEqual(Object.fromEntries(list.json().items.map(item => [item.token, item.status.state])), {
    camera: 'unavailable', healthy: 'idle',
  });
  assert.equal(engine.requests.filter(([method, url]) => method === 'PUT' && [key, udpKey].includes(url.searchParams.get('name'))).length, 0);
  engine.streams.set(udpKey, { producers: null, consumers: [] });
  await poll(async () => (await app.inject('/api/streams/camera/status')).json().state === 'idle');
});

test('慢连接测试期间继续同步和编辑，四项探测占用期间保护引擎配置', { timeout: 5000 }, async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine, { parallelRtspProbes: true });
  const responses = [];
  const gate = Promise.withResolvers();
  t.after(() => { gate.resolve(); return app.close(); });
  assert.equal((await insert(app)).statusCode, 201);
  const [originalKey] = engine.streams.keys();
  engine.setProbeReply((reply, src, respond) => {
    responses.push(src);
    void gate.promise.then(() => respond(reply));
  });
  const probe = payload => app.inject({ method: 'POST', url: '/api/streams/camera/test', payload });
  const inFlight = [probe({}), probe({}), probe({ transport: 'udp' }), probe({ rtspUrl: 'rtsp://camera.local/extra' })];
  await poll(() => responses.length === 4);
  assert.equal(responses.filter(key => key === originalKey).length, 2);
  const temporary = new Set(responses.filter(key => key !== originalKey));
  assert.equal(temporary.size, 2);
  const refused = await probe({});
  assert.equal(refused.statusCode, 200);
  assert.equal(refused.json().ok, false);
  assert.match(refused.json().message, /busy/);
  assert.equal((await insert(app, { token: 'other' })).statusCode, 201);
  const edited = await app.inject({ method: 'PUT', url: '/api/streams/camera', payload: { transport: 'udp' } });
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.json().status.state, 'idle');
  assert.ok([...new Set(responses)].every(key => engine.streams.has(key)));
  const snapshotCount = () => engine.requests.filter(([method, url]) => method === 'GET' && url.pathname === '/api/streams' && !url.search).length;
  const count = snapshotCount();
  await poll(() => snapshotCount() > count);
  assert.equal(engine.requests.some(([method, url]) => method === 'DELETE' && responses.includes(url.searchParams.get('src'))), false);
  gate.resolve();
  for (const response of await Promise.all(inFlight)) assert.equal(response.json().ok, true);
  assert.equal(engine.streams.size, 2);
  for (const key of [originalKey, ...temporary]) {
    assert.equal(engine.requests.filter(([method, url]) => method === 'DELETE' && url.searchParams.get('src') === key).length, 1);
  }
  assert.equal((await app.inject('/api/streams/camera/status')).json().videoCodec, null);
  assert.equal((await probe({})).json().ok, true);
});

test('外部媒体引擎的连接测试结束后再写入引擎配置', { timeout: 5000 }, async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => { release.resolve(); return app.close(); });
  assert.equal((await insert(app)).statusCode, 201);
  engine.setProbeReply((reply, _key, respond) => {
    started.resolve();
    void release.promise.then(() => respond(reply));
  });
  const probing = app.inject({ method: 'POST', url: '/api/streams/camera/test' }).then(response => response);
  await started.promise;
  const creating = insert(app, { token: 'other' }).then(response => response);
  await poll(async () => (await app.inject('/api/streams/other')).statusCode === 200);
  assert.equal(engine.streams.size, 1);
  release.resolve();
  assert.equal((await probing).json().ok, true);
  assert.equal((await creating).statusCode, 201);
  assert.equal(engine.streams.size, 2);
});

test('连接测试拒绝无效媒体结构并清理临时配置，诊断保留请求上下文', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  const logs = [];
  t.mock.method(app.log, 'info', entry => logs.push(entry));
  await insert(app, { enabled: false });
  engine.setProbeReply(reply => reply.end(JSON.stringify({ producers: [{ medias: [rtspUrl, null] }] })));
  const response = await app.inject({ method: 'POST', url: '/api/streams/camera/test' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, false);
  assert.equal(engine.streams.size, 0);
  const entry = logs.find(item => item.operation === 'probe.media');
  assert.ok(entry.requestId);
  assert.equal(entry.kind, 'invalid_response');
  assert.equal(entry.method, 'POST');
  assert.equal(entry.engineMethod, 'GET');
  assert.equal(entry.route, '/api/streams/:token/test');
  assert.doesNotMatch(JSON.stringify(entry), /rtsp:\/\/|camera-password/);
});

test('管理服务关闭时等待在途连接测试及临时配置清理', { timeout: 5000 }, async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  const received = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.after(() => { gate.resolve(); return app.close(); });
  await insert(app, { enabled: false });
  engine.setProbeReply((reply, source, respond) => {
    received.resolve(source);
    void gate.promise.then(() => respond(reply));
  });
  const pending = app.inject({ method: 'POST', url: '/api/streams/camera/test' }).then(response => response.json());
  const key = await received.promise;
  let stopped = false;
  const close = app.close().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(engine.streams.has(key), true);
  gate.resolve();
  assert.equal((await pending).ok, true);
  await close;
  assert.equal(engine.streams.has(key), false);
  assert.equal(engine.requests.filter(([method, url]) => method === 'DELETE' && url.searchParams.get('src') === key).length, 1);
});

test('周期同步区分超时、HTTP 和格式失败，并在恢复后记录同类故障', { timeout: 8000 }, async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  const logs = [];
  t.mock.method(app.log, 'warn', entry => logs.push(entry));
  const failures = () => logs.filter(entry => entry.operation === 'stream.list');
  const report = async (reply, kind) => {
    const count = failures().length;
    engine.setListReply(reply);
    await poll(() => failures().length === count + 1);
    const entry = failures().at(-1);
    assert.equal(entry.kind, kind);
    assert.equal(entry.trigger, 'periodic');
    assert.equal(entry.engineMethod, 'GET');
    assert.equal(entry.endpoint, '/api/streams');
    return entry;
  };
  const unavailable = reply => reply.writeHead(502).end(rtspUrl);
  engine.setListReply(unavailable);
  await poll(() => failures().length === 1);
  assert.equal(failures()[0].kind, 'http');
  assert.equal(failures()[0].httpStatus, 502);
  const listCount = () => engine.requests.filter(([method, url]) => method === 'GET' && url.pathname === '/api/streams').length;
  const count = listCount();
  await poll(() => listCount() >= count + 3);
  assert.equal(failures().length, 1);
  await report(reply => reply.end(rtspUrl), 'invalid_response');
  await report(reply => { reply.writeHead(200).flushHeaders(); }, 'timeout');
  engine.setListReply(reply => reply.end('{}'));
  await poll(async () => (await app.inject('/api/system/status')).json().engineOnline);
  assert.equal((await report(unavailable, 'http')).httpStatus, 502);
  assert.doesNotMatch(JSON.stringify(logs), /rtsp:\/\/|camera-password|query-password/);
});

test('SQLite 恢复启用配置，流媒体引擎恢复后自动重新同步', async t => {
  const engine = await fakeEngine(t);
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'streams.db');
  let app = await listen(engine, { databasePath });
  assert.equal((await insert(app)).statusCode, 201);
  assert.equal((await insert(app, { token: 'disabled', enabled: false })).statusCode, 201);
  await app.close();
  engine.streams.clear();
  engine.setAvailable(false);
  app = await listen(engine, { databasePath });
  t.after(() => app.close());
  const system = (await app.inject('/api/system/status')).json();
  assert.equal(system.engineOnline, false);
  assert.equal(system.totalStreams, 2);
  assert.equal(typeof system.memoryBytes, 'number');
  assert.equal((await app.inject('/api/streams/camera/status')).json().state, 'unavailable');
  engine.setAvailable(true);
  await poll(async () => (await app.inject('/api/streams/camera/status')).json().state === 'idle');
  assert.equal(engine.streams.size, 1);
});

test('旧数据库迁移后按需拉流，常拉流配置在服务重启后保留', async t => {
  const engine = await fakeEngine(t);
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-pull-mode-'));
  const databasePath = join(directory, 'streams.db');
  const legacy = new DatabaseSync(databasePath);
  legacy.exec('CREATE TABLE streams (token TEXT PRIMARY KEY, name TEXT, rtspUrl TEXT, enabled INTEGER, transport TEXT, createdAt TEXT, updatedAt TEXT)');
  legacy.prepare('INSERT INTO streams VALUES (?, ?, ?, ?, ?, ?, ?)').run('camera', '旧视频源', rtspUrl, 1, 'tcp', '2026-01-01', '2026-01-01');
  legacy.close();
  let app = await listen(engine, { databasePath });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  assert.equal((await app.inject('/api/streams/camera')).json().pullMode, 'on-demand');
  assert.equal(engine.preloads.size, 0);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/streams/camera', payload: { pullMode: 'always' } })).json().pullMode, 'always');
  await app.close();
  engine.streams.clear();
  engine.preloads.clear();
  app = await listen(engine, { databasePath });
  assert.equal((await app.inject('/api/streams/camera')).json().pullMode, 'always');
  await poll(() => engine.preloads.size === 1);
});

test('常拉流在无观众时启动并重试，切换按需、禁用或删除时释放预加载', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  const update = payload => app.inject({ method: 'PUT', url: '/api/streams/camera', payload });
  engine.setRejectPreload(true);
  assert.equal((await insert(app, { pullMode: 'always' })).statusCode, 201);
  await poll(() => engine.requests.some(([method, url]) => method === 'PUT' && url.pathname === '/api/preload'));
  assert.equal(engine.preloads.size, 0);
  assert.equal((await app.inject('/api/streams/camera/status')).json().state, 'unavailable');
  engine.setRejectPreload(false);
  await poll(async () => (await app.inject('/api/streams/camera/status')).json().state === 'pulling');
  const [key] = engine.streams.keys();
  assert.equal(engine.preloads.has(key), true);
  const status = (await app.inject('/api/streams/camera/status')).json();
  assert.equal(status.audioCodec, 'AAC');
  assert.equal(status.clients, 0);
  await update({ pullMode: 'on-demand' });
  await poll(() => engine.preloads.size === 0);
  assert.equal(engine.streams.has(key), true);
  await poll(async () => (await app.inject('/api/streams/camera/status')).json().state === 'idle');
  await update({ pullMode: 'always' });
  await poll(() => engine.preloads.has(key));
  await update({ transport: 'udp' });
  await poll(() => engine.preloads.size === 1 && !engine.preloads.has(key));
  assert.equal(engine.streams.has(key), false);
  await update({ enabled: false });
  await poll(() => engine.preloads.size === 0);
  assert.equal(engine.streams.size, 0);
  await update({ enabled: true });
  await poll(() => engine.preloads.size === 1);
  assert.equal((await removeStream(app, 'camera')).statusCode, 204);
  await poll(() => engine.preloads.size === 0);
});

test('聚合状态只统计播放消费者，普通状态查询不主动探测', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  await insert(app);
  const [id] = engine.streams.keys();
  engine.streams.set(id, {
    producers: [{ bytes_recv: 100, id: 1, medias: ['video, recvonly, H264', 'audio, recvonly, OPUS/48000/2'], sdp: 'a=framesize:96 640-480' }],
    consumers: [{ format_name: 'probe' }, { format_name: 'mse/fmp4' }, { format_name: 'webrtc' }],
  });
  await poll(async () => (await app.inject('/api/streams/camera/status')).json().state === 'pulling');
  assert.deepEqual((await app.inject('/api/streams/camera/status')).json(), { state: 'pulling', clients: 2, videoCodec: 'H264', audioCodec: 'OPUS', width: 640, height: 480 });
  const system = (await app.inject('/api/system/status')).json();
  assert.equal(system.activeStreams, 1);
  assert.equal(system.clients, 2);
  assert.ok(engine.requests.every(([, url]) => !url.searchParams.has('video')));
});

test('播放代理透传 MSE 二进制，拒绝其他协议并在禁用时主动关闭', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  await insert(app);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const playUrl = address.replace('http', 'ws') + '/api/play/camera/mse?dst=ignored';
  const player = new WebSocket(playUrl);
  t.after(() => player.terminate());
  await once(player, 'open');
  const messages = [];
  player.on('message', (data, binary) => messages.push(binary ? [...data] : JSON.parse(data.toString())));
  player.send(JSON.stringify({ type: 'mse', value: 'avc1.640028' }));
  await poll(() => messages.length === 2);
  assert.equal(messages[0].type, 'mse');
  assert.deepEqual(messages[1], [1, 2, 3]);
  const closed = once(player, 'close');
  await app.inject({ method: 'PUT', url: '/api/streams/camera', payload: { enabled: false } });
  assert.equal((await closed)[0], 4001);
  const next = new WebSocket(playUrl);
  t.after(() => next.terminate());
  const error = await once(next, 'error');
  assert.match(error[0].message, /403/);
});

test('WebRTC 只公开播放信令并脱敏引擎错误', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  await insert(app);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const playUrl = address.replace('http', 'ws') + '/api/play/camera/rtc';
  const player = new WebSocket(playUrl);
  t.after(() => player.terminate());
  await once(player, 'open');
  player.send(JSON.stringify({ type: 'webrtc/offer', value: 'v=0' }));
  const [answer] = await once(player, 'message');
  assert.equal(JSON.parse(answer.toString()).type, 'webrtc/answer');
  player.send(JSON.stringify({ type: 'webrtc/candidate', value: 'bad' }));
  const [failed] = await once(player, 'message');
  assert.doesNotMatch(failed.toString(), /camera-password/);
  assert.equal(JSON.parse(failed.toString()).type, 'error');
  player.send(JSON.stringify({ type: 'webrtc/candidate', value: 'unsupported' }));
  const [unsupported] = await once(player, 'message');
  assert.deepEqual(JSON.parse(unsupported.toString()), { type: 'error', value: 'UNSUPPORTED_CODEC' });
  player.send(JSON.stringify({ type: 'mse', value: 'avc1.640028' }));
  const [code] = await once(player, 'close');
  assert.equal(code, 1008);
});

test('公开地址经过校验，独立播放页按原文件提供且可嵌入', async t => {
  const engine = await fakeEngine(t);
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-web-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, marker] of [['index.html', '管理端'], ['rtc.html', 'WebRTC'], ['mse.html', 'MSE']]) {
    await writeFile(join(directory, name), '<html><head></head><title>' + marker + '</title></html>');
  }
  await assert.rejects(() => buildApp({
    databasePath: ':memory:', go2rtcUrl: engine.url, publicUrl: 'https://site.example/path',
  }), /PUBLIC_URL/);
  await assert.rejects(() => buildApp({
    databasePath: ':memory:', go2rtcUrl: engine.url, publicUrl: 'ftp://site.example',
  }), /PUBLIC_URL/);
  const app = await listen(engine, { webDist: directory, publicUrl: 'https://site.example/' });
  t.after(() => app.close());
  for (const [path, marker] of [['/', '管理端'], ['/streams', '管理端'], ['/push', '管理端'], ['/login', '管理端'], ['/setup', '管理端'], ['/accounts', '管理端'], ['/rtc.html?token=one', 'WebRTC'], ['/mse.html', 'MSE']]) {
    const answer = await app.inject(path);
    assert.equal(answer.statusCode, 200);
    assert.match(answer.body, new RegExp('<base href="/">[\\s\\S]*' + marker));
    assert.equal(answer.headers['x-frame-options'], undefined);
  }
  assert.equal((await app.inject('/api/system/status')).json().publicUrl, 'https://site.example');
});

test('单个构建产物通过运行时前缀服务页面、静态资源、API 与推流配置', async t => {
  const engine = await fakeEngine(t);
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-subpath-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'index.html'), '<html><head></head><title>管理端</title></html>');
  await writeFile(join(directory, 'rtc.html'), '<html><head></head><title>WebRTC</title></html>');
  await writeFile(join(directory, 'mse.html'), '<html><head></head><title>MSE</title></html>');
  await mkdir(join(directory, 'assets'));
  await writeFile(join(directory, 'assets', 'asset.js'), 'window.loaded = true');
  const app = await listen(engine, {
    webDist: directory, basePath: '/media', publicUrl: 'https://site.example',
    authSecret: Buffer.alloc(32),
  });
  t.after(() => app.close());
  for (const [path, marker] of [['/', '管理端'], ['/streams', '管理端'], ['/push', '管理端'], ['/rtc.html?token=one', 'WebRTC']]) {
    const response = await app.inject('/media' + path);
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /<base href="\/media\/">/);
    assert.match(response.body, new RegExp(marker));
  }
  assert.equal((await app.inject('/media/assets/asset.js')).body, 'window.loaded = true');
  assert.equal((await app.inject('/assets/asset.js')).statusCode, 404);
  assert.equal((await app.inject('/media/api/health')).json().status, 'ok');
  assert.equal((await app.inject('/api/health')).statusCode, 404);
  const origin = 'https://site.example';
  const setup = await app.inject({ method: 'POST', url: '/media/api/auth/bootstrap', headers: { origin },
    payload: { username: 'operator', password: 'platform-test-password' } });
  assert.equal(setup.statusCode, 201, setup.body);
  assert.ok(setup.headers['set-cookie']);
  const headers = { origin, cookie: setup.headers['set-cookie'].split(';')[0], 'x-csrf-token': setup.json().csrfToken };
  const pushStatus = await app.inject({ url: '/media/api/push/config', headers });
  assert.equal(pushStatus.json().enabled, false);
  assert.equal((await app.inject('/media/api/push/config')).statusCode, 401);
  assert.equal((await app.inject({ url: '/media/api/cascade/nodes', headers })).statusCode, 404);
  const exportUrl = '/media/api/streams/config/export';
  assert.equal((await app.inject(exportUrl)).statusCode, 401);
  assert.deepEqual((await app.inject({ url: exportUrl, headers })).json(), { version: 1, streams: [] });
  const source = { token: 'export', name: '导出配置', rtspUrl, enabled: false, transport: 'udp', pullMode: 'always' };
  assert.equal((await app.inject({ method: 'POST', url: '/media/api/streams', headers, payload: source })).statusCode, 201);
  const exported = await app.inject({ url: exportUrl, headers });
  assert.equal(exported.headers['cache-control'], 'no-store');
  assert.deepEqual(exported.json(), { version: 1, streams: [source] });
  assert.equal((await app.inject({ url: '/media/api/streams/export', headers })).json().token, source.token);
  assert.equal((await app.inject({ method: 'POST', url: '/media/api/streams', headers, payload: source })).json().error.code, 'TOKEN_EXISTS');
  await assert.rejects(() => buildApp({ databasePath: ':memory:', go2rtcUrl: engine.url, basePath: '/media/bad path' }), /INVALID_BASE_PATH/);
});

test('应用构造或插件注册失败时释放已打开的数据库连接', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-build-cleanup-'));
  const notDirectory = join(directory, 'file');
  await writeFile(notDirectory, '');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const closed = new Set();
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this);
    closed.add(this);
  });
  const options = { databasePath: ':memory:', authSecret: Buffer.alloc(32), recordings: { directory } };
  await assert.rejects(() => buildApp({ ...options, go2rtcUrl: 'file:///engine' }), /GO2RTC_URL/);
  assert.equal(closed.size, 4);
  closed.clear();
  await assert.rejects(() => buildApp({ ...options, go2rtcUrl: 'http://localhost', webDist: notDirectory }), /ENOTDIR|must be a directory/);
  assert.equal(closed.size, 7);
});

test('数据库架构初始化失败时释放当前连接和所有已构造的依赖', async t => {
  const schemaCounts = new Map([
    ['streams', 1], ['integration_apps', 4], ['camera_outages', 5], ['recording_records', 6], ['push_config', 7],
  ]);
  const closed = new Set();
  let current;
  const exec = DatabaseSync.prototype.exec;
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE TABLE IF NOT EXISTS ' + current + ' (')) throw new Error('模拟架构初始化失败');
    return exec.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this);
    closed.add(this);
  });

  for (const [table, count] of schemaCounts) {
    current = table;
    closed.clear();
    await assert.rejects(() => buildApp({
      databasePath: ':memory:', go2rtcUrl: 'http://localhost', authSecret: Buffer.alloc(32),
    }), /模拟架构初始化失败/);
    assert.equal(closed.size, count, table);
  }
});

test('应用预启动失败时停止周期采集，清理出错仍释放后续资源并保留启动错误', async t => {
  const engine = await fakeEngine(t);
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-ready-cleanup-'));
  const notDirectory = join(directory, 'file');
  await writeFile(notDirectory, '');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cleanup = [];
  const stop = RuntimeMonitor.prototype.stop;
  const settle = Engine.prototype.settle;
  const close = DatabaseSync.prototype.close;
  t.mock.method(RuntimeMonitor.prototype, 'stop', async function () {
    await stop.call(this);
    cleanup.push('monitor');
    throw new Error('injected cleanup failure');
  });
  t.mock.method(Engine.prototype, 'settle', async function () {
    await settle.call(this);
    cleanup.push('engine');
  });
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this);
    cleanup.push('db');
  });

  const app = await buildApp({ databasePath: ':memory:', go2rtcUrl: engine.url,
    authSecret: Buffer.alloc(32), recordings: { directory: notDirectory } });
  await assert.rejects(() => app.ready(), { code: 'EEXIST' });
  const expected = ['monitor', 'db', 'db', 'db', 'db', 'engine', 'db', 'db', 'db'];
  assert.deepEqual(cleanup, expected);
  await assert.rejects(() => app.close(), /Could not release application resources/);
  assert.deepEqual(cleanup, expected);
});

test('H.264 SPS 可读取带裁切的分辨率，坏 SDP 保留视频编码', () => {
  const probe = sdp => readMedia({ producers: [{ medias: ['video, recvonly, H264'], sdp }] });
  // FFmpeg libx264 encodes a height of 350 with a bottom crop from 352 macroblock lines.
  const sps = 'Z2QAHqzZQKAt+sBEAAADAAQAAAMAyDxYtlg=';
  assert.deepEqual(probe('a=fmtp:96 sprop-parameter-sets=' + sps + ',aP3G'), {
    videoCodec: 'H264', audioCodec: null, width: 640, height: 350,
  });
  assert.deepEqual(probe('a=fmtp:96 sprop-parameter-sets=AAAA,aP3G'), {
    videoCodec: 'H264', audioCodec: null, width: null, height: null,
  });
});

async function poll(condition) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('状态未在预期时间内更新');
}

test('相同播放错误跨连接去重，协商恢复后再次失败应立即告警', async t => {
  const engine = await fakeEngine(t);
  const app = await listen(engine);
  t.after(() => app.close());
  await insert(app);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const events = [];
  /** 只收集播放模块事件，避免后台引擎同步干扰断言。 */
  const capture = entry => { if (entry.event?.startsWith('playback.')) events.push(entry); };
  t.mock.method(app.log, 'warn', capture);
  t.mock.method(app.log, 'info', capture);
  for (const value of ['bad', 'bad', 'v=0', 'bad']) {
    const player = new WebSocket(address.replace('http', 'ws') + '/api/play/camera/rtc');
    t.after(() => player.terminate());
    await once(player, 'open');
    player.send(JSON.stringify({ type: 'webrtc/offer', value }));
    const [response] = await once(player, 'message');
    assert.equal(JSON.parse(response.toString()).type, value === 'bad' ? 'error' : 'webrtc/answer');
    player.close();
    await once(player, 'close');
  }
  assert.deepEqual(events.map(item => item.event), ['playback.interrupted', 'playback.recovered', 'playback.interrupted']);
  assert.equal(events[1].retries, 1);
  assert.equal(events[2].retries, 0);
  assert.doesNotMatch(JSON.stringify(events), /rtsp:|camera-password/);
});
