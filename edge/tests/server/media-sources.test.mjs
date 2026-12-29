import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { buildApp } from '../../server/dist/app.js';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'baidi-import-'));
  const media = join(root, 'media');
  await mkdir(media);
  await writeFile(join(media, randomUUID() + '.upload'), 'abandoned');
  const state = { snapshots: [], offline: false, clients: [] };
  const engine = createServer(async (req, res) => {
    if (req.url !== '/api/webrtsp/distribution') return res.end('{}');
    let body = '';
    for await (const chunk of req) body += chunk;
    state.snapshots.push(JSON.parse(body));
    if (state.offline) res.statusCode = 503;
    res.end(JSON.stringify(state.clients));
  });
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve));
  const app = await buildApp({ databasePath: join(root, 'edge.sqlite'), mediaDirectory: media, rtspDistribution: true,
    authSecret: Buffer.alloc(32, 1), go2rtcUrl: 'http://127.0.0.1:' + engine.address().port, syncIntervalMs: 60_000,
    receiveVideo: async () => Buffer.from('ffd8ffd9', 'hex') });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const original = process.env.PATH;
  t.after(async () => {
    process.env.PATH = original;
    await app.close();
    await new Promise(resolve => engine.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  const login = await fetch(base + '/api/auth/bootstrap', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-1234' }) });
  assert.equal(login.status, 201);
  const headers = { origin: base, cookie: login.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await login.json()).csrfToken };
  const call = (url, method = 'GET', body) => fetch(base + '/api/' + url, { method,
    headers: { ...headers, ...(body ? { 'content-type': Buffer.isBuffer(body) ? 'video/mp4' : 'application/json' } : {}) },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  return { base, headers, call, media, root, state };
}

test('上传超过普通请求限制时边接收边写盘，客户端断开后回收半成品', async t => {
  const { base, headers, media, call } = await setup(t);
  assert.deepEqual(await readdir(media), []);
  const path = 'streams/mp4?token=cam&name=Camera';
  const req = request(base + '/api/' + path, { method: 'POST',
    headers: { ...headers, 'content-type': 'video/mp4', 'content-length': 512 * 1024 } });
  req.on('error', () => {});
  t.after(() => req.destroy());
  req.write(Buffer.alloc(128 * 1024));
  for (let i = 0; i < 100 && !(await readdir(media)).length; i++) await delay(20);
  const [file] = await readdir(media);
  assert.match(file, /\.upload$/);
  for (let i = 0; i < 100 && !(await stat(join(media, file))).size; i++) await delay(20);
  assert.ok((await stat(join(media, file))).size > 0);
  assert.equal((await call(path, 'POST', Buffer.from('another'))).status, 409);
  req.destroy();
  for (let i = 0; i < 100 && (await readdir(media)).length; i++) await delay(20);
  assert.deepEqual(await readdir(media), []);
  assert.equal((await call('streams/cam')).status, 404);
  assert.equal((await call(path, 'POST', {})).status, 415);
  assert.equal((await call('settings', 'PATCH', { minFreeBytes: Number.MAX_SAFE_INTEGER })).status, 200);
  assert.equal((await call(path, 'POST', Buffer.from('too large'))).status, 507);
  assert.deepEqual(await readdir(media), []);
});

test('兼容文件原样保存，转码失败保留旧文件，替换和删除只清理关联媒体', async t => {
  const { root, media, call } = await setup(t);
  process.env.PATH = root + ':' + process.env.PATH;
  // 固定探测器输出，真实编解码在容器验收中验证。
  await writeFile(join(root, 'ffprobe'), `#!/bin/sh
for file; do :; done
codec=h264
frames=0
case "$(cat "$file")" in
  damaged) exit 1;;
  convert) codec=mpeg4;;
  reordered) frames=2;;
esac
echo '{"streams":[{"codec_type":"video","codec_name":"'$codec'","pix_fmt":"yuv420p","has_b_frames":'$frames'}],"format":{"duration":3,"format_name":"mov,mp4"}}'
`, { mode: 0o700 });
  const ffmpeg = join(root, 'ffmpeg');
  await writeFile(ffmpeg, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const create = 'streams/mp4?token=cam&name=Camera';
  const replace = 'streams/cam/mp4';
  assert.equal((await call(create, 'POST', Buffer.from('original'))).status, 201);
  const [old] = await readdir(media);
  assert.equal(await readFile(join(media, old), 'utf8'), 'original');
  assert.equal((await call(create, 'POST', Buffer.from('duplicate'))).status, 409);
  for (const input of ['damaged', 'convert', 'reordered']) {
    assert.equal((await call(replace, 'PUT', Buffer.from(input))).status, 422);
    assert.deepEqual(await readdir(media), [old]);
  }
  await writeFile(ffmpeg, '#!/bin/sh\nfor file; do :; done\nprintf final > "$file"\n');
  const response = await call(replace, 'PUT', Buffer.from('convert'));
  assert.equal(response.status, 200);
  const stream = await response.json();
  assert.equal(stream.sourceType, 'mp4');
  assert.equal(stream.token, 'cam');
  assert.equal('mediaFile' in stream, false);
  const files = await readdir(media);
  assert.equal(files.length, 1);
  assert.notEqual(files[0], old);
  assert.equal(await readFile(join(media, files[0]), 'utf8'), 'final');
  const { confirmation, createdAt } = await (await call('streams/cam/deletion')).json();
  assert.equal(createdAt, stream.createdAt);
  await writeFile(ffmpeg, '#!/bin/sh\nfor file; do :; done\ntouch "$file"\nexec sleep 10\n');
  const replacing = call(replace, 'PUT', Buffer.from('convert'));
  for (let i = 0; i < 100 && !(await readdir(media)).some(file => file.endsWith('.convert')); i++) await delay(20);
  assert.ok((await readdir(media)).some(file => file.endsWith('.convert')));
  assert.equal((await call('streams/cam', 'DELETE', { confirmation })).status, 204);
  assert.equal((await replacing).status, 409);
  assert.deepEqual(await readdir(media), []);
});

test('分发凭据按需返回，统计忽略未知源，同步故障清空授权并可恢复', async t => {
  const { call, state } = await setup(t);
  const settings = 'settings/rtsp';
  const route = 'streams/cam/distribution';
  assert.equal((await (await call(settings)).json()).authenticated, false);
  await call('streams', 'POST', { token: 'cam', name: '入口', rtspUrl: 'rtsp://127.0.0.1:8554/camera' });
  const credentials = { username: 'reader', password: 'p@ss', host: '::1' };
  assert.equal((await call(settings, 'PUT', { ...credentials, password: '' })).status, 400);
  assert.equal((await call(settings, 'PUT', { ...credentials, host: 'invalid/path' })).status, 400);
  const client = { id: 3, token: 'cam', startedAt: new Date(Date.now() - 5000).toISOString(), ip: '10.0.0.1' };
  state.clients = [client, { ...client, token: 'unknown' }, { ...client, startedAt: 'invalid' }];
  const saved = await (await call(settings, 'PUT', credentials)).json();
  assert.equal(saved.ready, true);
  assert.equal('password' in saved, false);
  assert.match(state.snapshots.at(-1).sources.cam, /^webrtsp_/);
  const publicInfo = await (await call(route)).json();
  assert.equal(publicInfo.url, 'rtsp://[::1]:8554/cam');
  assert.equal(publicInfo.clients.length, 1);
  assert.ok(publicInfo.clients[0].durationSeconds >= 5);
  const full = await call(route + '?credentials=true');
  assert.equal(full.headers.get('cache-control'), 'no-store');
  assert.equal((await full.json()).url, 'rtsp://reader:p%40ss@[::1]:8554/cam');
  state.offline = true;
  assert.equal((await (await call(settings, 'PUT', { ...credentials, password: '' })).json()).ready, false);
  assert.deepEqual(state.snapshots.at(-1), { username: '', password: '', sources: {} });
  assert.deepEqual((await (await call(route)).json()).clients, []);
  state.offline = false;
  assert.equal((await (await call(settings, 'PUT', { ...credentials, password: '' })).json()).ready, true);
  assert.equal(state.snapshots.at(-1).password, credentials.password);
  await call('streams/cam', 'PUT', { enabled: false });
  assert.deepEqual(state.snapshots.at(-1).sources, {});
});
