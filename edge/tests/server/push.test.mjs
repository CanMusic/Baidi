import { createRequire } from 'node:module';
const require = createRequire(new URL('../../server/package.json', import.meta.url));
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
const { WebSocketServer } = require('ws');
import { buildApp } from '../../server/dist/app.js';
import { PushStore } from '../../server/dist/push/store.js';
import { uploadArgs } from '../../server/dist/push/media.js';
import { StreamStore } from '../../server/dist/streams/store.js';
import { Engine } from '../../server/dist/streams/engine.js';

const origin = 'https://video.example';
const configPath = '/api/push/config';
const exportsPath = '/api/push/exports';
const config = { enabled: true, url: 'https://video.example/site/edge', nodeId: randomUUID(), token: 'a'.repeat(64), ignoreCertificateErrors: false };

async function admin(app) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/bootstrap', headers: { origin },
    payload: { username: 'admin', password: 'strong-password-1' } });
  const headers = { origin, cookie: cookie(response, 'webrtsp_session'), 'x-csrf-token': response.json().csrfToken };
  return Object.assign((method, url, payload) => app.inject({ method, url, payload, headers }), { headers });
}

function cookie(response, name) {
  return [response.headers['set-cookie']].flat().find(value => value.startsWith(name + '=')).split(';')[0];
}

test('发布清单拒绝过期版本并兼容旧客户端', async t => {
  const call = await fixture(t);
  for (const token of ['north', 'east']) {
    assert.equal((await call('POST', '/api/streams', {
      token, name: token, rtspUrl: 'rtsp://camera.local/' + token,
    })).statusCode, 201);
  }
  const read = async () => {
    const response = await call('GET', exportsPath);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    return response.json();
  };
  const first = await read();
  const second = await read();
  assert.equal(first.version, second.version);
  const updated = await call('PUT', exportsPath, { sources: ['north'], version: first.version });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.notEqual(updated.json().version, first.version);
  const stale = await call('PUT', exportsPath, { sources: ['east'], version: second.version });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'PUSH_EXPORTS_CONFLICT');
  assert.deepEqual(await read(), updated.json());
  assert.equal((await call('PUT', exportsPath, { sources: ['east'], version: 'invalid' })).statusCode, 400);

  const legacy = await call('PUT', exportsPath, { sources: ['east'] });
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.deepEqual(legacy.json().items.filter(item => item.exported).map(item => item.token), ['east']);
  assert.notEqual(legacy.json().version, updated.json().version);
  const { confirmation } = (await call('GET', '/api/streams/east/deletion')).json();
  assert.equal((await call('DELETE', '/api/streams/east', { confirmation })).statusCode, 204);
  const afterDeletion = await call('PUT', exportsPath, { sources: ['east'], version: legacy.json().version });
  assert.equal(afterDeletion.statusCode, 409);
  assert.equal(afterDeletion.json().error.code, 'PUSH_EXPORTS_CONFLICT');
});

function tempDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'webrtsp-push-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t, databasePath = ':memory:', authSecret = Buffer.alloc(32)) {
  const engine = createServer((_request, response) => response.end('{}'));
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  t.after(() => engine.close());
  const app = await buildApp({ databasePath, go2rtcUrl: 'http://127.0.0.1:' + engine.address().port, authSecret, publicUrl: origin });
  t.after(() => app.close());
  return admin(app);
}

test('升级隔离旧级联配置，密钥只存密文并与目标绑定，实例密钥错误时本地功能可用', async t => {
  const filename = join(tempDirectory(t), 'db.sqlite');
  const old = new DatabaseSync(filename);
  old.exec("CREATE TABLE cascade_exports (token TEXT PRIMARY KEY); INSERT INTO cascade_exports VALUES ('camera');");
  old.close();
  const store = new PushStore(filename, Buffer.alloc(32, 1));
  assert.equal(store.read().enabled, false);
  assert.deepEqual(store.exports().tokens, []);
  store.save(config, store.read());
  store.close();
  assert.equal(readFileSync(filename).includes(config.token), false);
  const reopened = new PushStore(filename, Buffer.alloc(32, 1));
  assert.deepEqual(reopened.read(), config);
  assert.throws(() => reopened.save({ ...config, token: '', url: 'https://other.example' }, reopened.read()), /Re-enter the secret/);
  reopened.close();
  const call = await fixture(t, filename);
  assert.match((await call('GET', configPath)).json().error, /key/);
  assert.equal((await call('GET', '/api/streams')).statusCode, 200);
  assert.equal((await call('PUT', configPath, { ...config, enabled: false })).statusCode, 200);
});

test('推流配置默认关闭，拒绝错误地址和凭据，保留同一节点的原密钥，HTTP 强制关闭证书选项', async t => {
  const call = await fixture(t);
  const initial = await call('GET', configPath);
  assert.deepEqual(initial.json(), { enabled: false, url: '', nodeId: '', hasToken: false,
    ignoreCertificateErrors: false, connected: false, active: [] });
  assert.equal(initial.headers['cache-control'], 'no-store');
  for (const invalid of [{ token: 'foo' }, { nodeId: 'foo' }, { token: '' }, { enabled: 1 }, { ignoreCertificateErrors: 1 },
    ...['wss://host', 'https://admin@host', 'https://host?a', 'https://host#x', 'https://host/%d', 'http://host:bad'].map(url => ({ url }))]) {
    assert.equal((await call('PUT', configPath, { ...config, ...invalid })).statusCode, 400);
  }
  const saved = await call('PUT', configPath, { ...config, enabled: false, ignoreCertificateErrors: true });
  assert.equal(saved.json().ignoreCertificateErrors, true);
  assert.equal(saved.body.includes(config.token), false);
  assert.equal((await call('PUT', configPath, { ...config, enabled: false, token: '' })).json().hasToken, true);
  const updated = await call('PUT', configPath, { ...config, url: 'http://host:8080/', ignoreCertificateErrors: true, enabled: false, token: '' });
  assert.equal(updated.json().url, 'http://host:8080');
  assert.equal(updated.json().ignoreCertificateErrors, false);
  assert.equal(updated.json().hasToken, false);
  assert.equal((await call('GET', '/api/auth/audit')).body.includes(config.token), false);
});

test('HLS 直传保留前缀和原视频，复制 AAC、转码其他音轨，无音轨时只传视频', () => {
  for (const [audio, codec] of [['aac', 'copy'], ['pcmu', 'aac'], [undefined, undefined]]) {
    const args = uploadArgs(config, 'id', 'upload', 'rtsp://localhost/source', audio);
    const arg = name => args[args.indexOf(name) + 1];
    const base = config.url + '/api/push/streams/id';
    assert.equal(arg('-i'), 'rtsp://localhost/source');
    assert.equal(arg('-c:v'), 'copy');
    if (codec) assert.equal(arg('-c:a'), codec);
    else assert.ok(args.includes('-an'));
    assert.equal(arg('-method'), 'PUT');
    assert.equal(arg('-headers'), 'Authorization: Bearer upload\r\n');
    assert.equal(arg('-hls_segment_type'), 'fmp4');
    assert.equal(arg('-hls_flags'), 'omit_endlist');
    assert.equal(arg('-hls_start_number_source'), 'epoch');
    assert.equal(arg('-hls_time'), '2');
    assert.equal(arg('-hls_list_size'), '6');
    assert.equal(arg('-hls_fmp4_init_filename'), 'init.mp4');
    assert.equal(arg('-hls_segment_filename'), base + '/%d.m4s');
    assert.equal(arg('-hls_tls_verify'), '1');
    assert.equal(args.at(-1), base + '/index.m3u8');
  }
  const ignore = uploadArgs({ ...config, ignoreCertificateErrors: true }, 'id', 'upload', 'rtsp://localhost/source');
  assert.equal(ignore[ignore.indexOf('-hls_tls_verify') + 1], '0');
  assert.equal(uploadArgs({ ...config, url: 'http://host' }, 'id', 'upload', 'source').includes('-hls_tls_verify'), false);
});

async function wait(check) {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await delay(15);
  }
  assert.fail('等待推流状态超时');
}

async function controlFixture(t) {
  const dir = tempDirectory(t);
  const log = join(dir, 'calls');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'ffprobe'), `#!/bin/sh
cat "${dir}/probe"
`, { mode: 0o755 });
  writeFileSync(join(dir, 'ffmpeg-push'), `#!/bin/sh
echo "$@" | tr -d '\\r\\n' >> "${log}"
if test -f "${dir}/denied"; then echo 'HTTP error 403 Forbidden' >&2; fi
echo >> "${log}"
exec sleep 30
`, { mode: 0o755 });
  const probe = codec => writeFileSync(join(dir, 'probe'), JSON.stringify({ streams: [{ codec_name: codec, codec_type: 'video' }] }));
  probe('h264');
  const original = process.env.PATH;
  process.env.PATH = dir + ':' + original;
  t.after(() => { process.env.PATH = original; });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: (info, accept) =>
    info.req.url.endsWith('/v2') ? accept(false, 404) : accept(true) });
  await once(server, 'listening');
  const messages = [];
  const connections = [];
  server.on('connection', (socket, request) => {
    connections.push({ socket, request });
    socket.on('message', (data, binary) => {
      assert.equal(binary, false);
      messages.push(JSON.parse(data.toString()));
    });
  });
  t.after(() => server.close());
  const call = await fixture(t);
  const sourceId = 'A'.repeat(64);
  for (const token of [sourceId, 'disabled', 'private']) {
    const result = await call('POST', '/api/streams', { token, name: '北门', rtspUrl: 'rtsp://camera/' + token, enabled: token !== 'disabled' });
    assert.equal(result.statusCode, 201, result.body);
  }
  const select = sources => call('PUT', exportsPath, { sources });
  assert.equal((await select([sourceId, 'disabled'])).statusCode, 200);
  const settings = { ...config, url: 'http://127.0.0.1:' + server.address().port + '/one/two/' };
  assert.equal((await call('PUT', configPath, settings)).statusCode, 200);
  const next = () => wait(() => messages.shift());
  const manifest = { type: 'sources', sources: [{ id: sourceId, name: '北门' }] };
  assert.deepEqual(await next(), manifest);
  const { request } = connections[0];
  assert.equal(request.url, '/one/two/api/push/streams/control');
  assert.equal(request.headers['x-webrtsp-node'], settings.nodeId);
  assert.equal(request.headers['x-webrtsp-token'], settings.token);
  const status = async () => (await call('GET', configPath)).json();
  const send = message => connections.at(-1).socket.send(JSON.stringify(message));
  const start = { type: 'start', sourceId, streamId: randomUUID(), uploadToken: 'b'.repeat(64) };
  return { call, dir, log, select, probe, connections, next, status, send, start, manifest, settings };
}

test('多级地址握手和全量清单，重连只复用已确认任务，重复启停幂等，撤回立即停止', async t => {
  const { call, log, select, connections, next, status, send, start, manifest, settings } = await controlFixture(t);
  const { streamId, sourceId } = start;
  const running = { type: 'status', streamId, sourceId, state: 'running' };
  assert.deepEqual((await status()).active, []);
  connections[0].socket.send('invalid');
  send({ ...start, streamId: '../../invalid' });
  send({ ...start, uploadToken: 'bad\r\nheader' });
  send({ ...start, sourceId: 'private' });
  assert.equal((await next()).code, 'SOURCE_UNAVAILABLE');
  send({ ...start, resume: true });
  assert.equal((await next()).code, 'TASK_MISSING');
  send(start);
  assert.deepEqual(await next(), running);
  send(start);
  assert.deepEqual(await next(), running);
  assert.deepEqual((await status()).active, [sourceId]);
  await wait(() => readFileSync(log, 'utf8').includes('index.m3u8'));
  connections[0].socket.terminate();
  await wait(async () => !(await status()).connected);
  assert.deepEqual((await status()).active, [sourceId]);
  assert.deepEqual(await next(), manifest);
  send({ ...start, resume: true });
  assert.deepEqual(await next(), running);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes(settings.url + 'api/push/streams/' + streamId + '/index.m3u8'));
  assert.equal(calls[0].includes(settings.token), false);
  send({ type: 'stop', streamId });
  send({ type: 'stop', streamId });
  await wait(async () => (await status()).active.length === 0);
  send({ ...start, streamId: randomUUID() });
  assert.equal((await next()).state, 'running');
  await select([]);
  assert.deepEqual(await next(), { type: 'sources', sources: [] });
  assert.deepEqual((await status()).active, []);
  assert.equal((await call('PUT', configPath, { ...settings, token: '', enabled: false })).json().connected, false);
});

test('首次探测拒绝 H.265 和空轨道，上传明确拒绝后终止，后续新任务可重新启动', async t => {
  const { dir, probe, next, status, send, start, call } = await controlFixture(t);
  probe('hevc');
  send(start);
  assert.equal((await next()).code, 'UNSUPPORTED_VIDEO');
  assert.match((await status()).error, /H\.264/);
  probe(undefined);
  send({ ...start, streamId: randomUUID() });
  assert.equal((await next()).code, 'SOURCE_UNAVAILABLE');
  probe('h264');
  writeFileSync(join(dir, 'denied'), '');
  send({ ...start, streamId: randomUUID() });
  assert.equal((await next()).state, 'running');
  assert.equal((await next()).code, 'UPLOAD_DENIED');
  assert.deepEqual((await status()).active, []);
  rmSync(join(dir, 'denied'));
  send({ ...start, streamId: randomUUID() });
  assert.equal((await next()).state, 'running');
  assert.equal((await status()).error, undefined);
  await call('PUT', '/api/streams/' + start.sourceId, { enabled: false });
  assert.deepEqual(await next(), { type: 'sources', sources: [] });
  assert.deepEqual((await status()).active, []);
});

test('已知 H.265 禁止选中，非法清单回滚，原有发布项不变', async t => {
  const { call, select, start } = await controlFixture(t);
  t.mock.method(Engine.prototype, 'status', () => ({ videoCodec: 'H265' }));
  assert.equal((await select(['private'])).json().error.code, 'UNSUPPORTED_VIDEO');
  assert.equal((await select(['missing'])).statusCode, 400);
  assert.equal((await select([1])).statusCode, 400);
  const items = (await call('GET', exportsPath)).json().items;
  assert.ok(items.every(item => item.unsupported));
  assert.ok(items.find(item => item.token === start.sourceId).exported);
});

test('控制连接丢失后最多保留六十秒，未确认复用的任务自动终止', async t => {
  const { connections, status, send, start, next } = await controlFixture(t);
  send(start);
  assert.equal((await next()).state, 'running');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  connections[0].socket.terminate();
  await wait(async () => (await status()).error);
  t.mock.timers.tick(59_999);
  assert.deepEqual((await status()).active, [start.sourceId]);
  t.mock.timers.tick(1);
  assert.deepEqual((await status()).active, []);
  t.mock.timers.reset();
});

test('握手遭拒时显示认证失败，停用推流后停止重试并清除错误', async t => {
  const server = createServer((_, response) => response.writeHead(401).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const call = await fixture(t);
  const url = 'http://127.0.0.1:' + server.address().port;
  await call('PUT', configPath, { ...config, url });
  const reason = await wait(async () => (await call('GET', configPath)).json().error);
  assert.match(reason, /authentication failed/);
  assert.equal((await call('PUT', configPath, { ...config, url, enabled: false })).json().error, undefined);
});

test('服务重启后自动连接并上报一百路长名称视频源，保留收藏置顶、筛选和本地地址', async t => {
  const filename = join(tempDirectory(t), 'db.sqlite');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const settings = { ...config, url: 'http://127.0.0.1:' + server.address().port };
  const store = new PushStore(filename, Buffer.alloc(32));
  const streams = new StreamStore(filename);
  const sources = Array.from({ length: 100 }, (_, i) => ({
    id: String(i).padStart(64, 'a'), name: String(i).padStart(100, '北'),
  }));
  for (const { id, name } of sources) streams.create({ token: id, name, rtspUrl: 'rtsp://camera/' + id });
  const favorite = sources.at(-1).id;
  streams.setFavorite(favorite, true);
  store.save(settings, store.read());
  store.setExports(sources.map(source => source.id), undefined, grant => streams.require(grant.token));
  streams.close();
  store.close();
  const received = [];
  server.on('connection', socket => socket.on('message', data => received.push(JSON.parse(data.toString()))));
  const call = await fixture(t, filename);
  const manifest = await wait(() => received.shift());
  assert.equal(manifest.type, 'sources.v2');
  assert.equal(manifest.part, 0);
  assert.equal(manifest.final, false);
  const last = await wait(() => received.shift());
  assert.equal(last.revision, manifest.revision);
  assert.equal(last.part, 1);
  assert.equal(last.final, true);
  assert.deepEqual([...manifest.sources, ...last.sources].map(({ id, name }) => ({ id, name })), sources.sort((a, b) => a.id < b.id ? -1 : 1));
  assert.deepEqual((await call('GET', configPath)).json().active, []);
  const list = (await call('GET', '/api/streams')).json();
  assert.equal(list.total, 100);
  assert.equal(list.items[0].token, favorite);
  assert.equal(list.items[0].rtspUrl, 'rtsp://camera/' + favorite);
  assert.equal((await call('GET', '/api/streams?favorite=true')).json().total, 1);
  assert.equal((await call('PUT', '/api/streams/' + favorite, { favorite: false })).json().favorite, false);
  assert.equal((await call('GET', '/api/streams?favorite=true')).json().total, 0);
});

test('单目标升级保留凭据和证书设置，旧发布清单只允许直播且不会重复迁移', t => {
  const filename = join(tempDirectory(t), 'upgrade.sqlite');
  const key = Buffer.alloc(32, 5);
  const saved = { ...config, ignoreCertificateErrors: true };
  const store = new PushStore(filename, key);
  store.save(saved, store.read());
  store.close();
  // 将同一实例加密保存的记录放入升级前的单行表。
  const db = new DatabaseSync(filename);
  db.exec(`INSERT INTO push_config SELECT 1, enabled, url, nodeId, token, ignoreCertificateErrors FROM push_targets;
    INSERT INTO push_exports VALUES ('cam');
    DROP TABLE push_target_exports;
    DROP TABLE push_targets;`);
  db.close();
  const migrated = new PushStore(filename, key);
  assert.deepEqual(migrated.targetIds(), ['default']);
  assert.deepEqual(migrated.read(), saved);
  const { grants, version } = migrated.exports();
  assert.deepEqual(grants, [{ token: 'cam', live: true, playback: false, playbackVersion: '' }]);
  migrated.setExports([{ token: 'cam', live: false, playback: true }], version, () => {});
  const changed = migrated.exports();
  assert.ok(changed.grants[0].playbackVersion);
  migrated.close();
  const reopened = new PushStore(filename, key);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.exports(), changed);
  assert.deepEqual(reopened.read(), saved);
});
