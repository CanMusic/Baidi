import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { buildApp as cloudApp } from '../../server/dist/app.js';
import { buildApp as edgeApp } from '../../../edge/server/dist/app.js';

async function ready(check) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  assert.fail('服务未在限定时间内同步');
}

function api(base, defaults = {}) {
  return async (path, method = 'GET', body, headers = {}) => {
    const response = await fetch(base + '/api' + path, {
      method,
      headers: { origin: base, 'x-requested-with': 'changfeng', ...defaults, ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response;
  };
}

async function json(response, expected = 200) {
  const body = await response.json();
  assert.equal(response.status, expected, JSON.stringify(body));
  return body;
}

async function setupEdge(directory, engine) {
  await mkdir(directory, { recursive: true });
  const app = await edgeApp({ databasePath: join(directory, 'data.sqlite'), go2rtcUrl: engine,
    authSecret: Buffer.alloc(32, 9), syncIntervalMs: 50, recordings: { directory: join(directory, 'recordings') } });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const setup = await api(base)('/auth/bootstrap', 'POST', { username: 'admin', password: 'local-acceptance-password' });
  const { csrfToken } = await json(setup, 201);
  const call = api(base, { cookie: setup.headers.get('set-cookie').split(';')[0], 'x-csrf-token': csrfToken });
  await json(await call('/streams', 'POST', { token: 'shared', name: '入口', rtspUrl: 'rtsp://127.0.0.1:18554/source' }), 201);
  return { app, call };
}

async function addTarget(edge, cloud, name, grant) {
  const { node, token } = await json(await cloud.call('/push/nodes', 'POST', { name: 'Edge ' + name }), 201);
  const target = await json(await edge('/push/targets', 'POST', { name, enabled: true, url: cloud.base, nodeId: node.id, token }), 201);
  assert.equal('token' in target, false);
  const path = '/push/targets/' + target.id + '/exports';
  const { version } = await json(await edge(path));
  await json(await edge(path, 'PUT', { version, sources: [{ token: 'shared', ...grant }] }));
  return { id: 'cascade:' + node.id + ':shared', path, target };
}

async function seedRecording(root, id, linked, bytes) {
  const directory = join(root, 'recordings', id);
  await mkdir(directory);
  await writeFile(join(directory, '000000.mp4'), bytes);
  const createdAt = '2026-12-24T15:59:55.000Z';
  const file = { id, token: 'shared', sourceName: '入口', name: '跨日录像', kind: 'manual',
    attemptId: id, basename: '000000.mp4', durationSeconds: 20, createdAt, endedAt: '2026-12-24T16:00:15.000Z',
    sizeBytes: bytes.length, linked };
  const db = new DatabaseSync(join(root, 'data.sqlite'));
  try { db.prepare("INSERT INTO recording_records VALUES ('file', ?, ?)").run(file.id, JSON.stringify(file)); }
  finally { db.close(); }
}

async function issue(cloud, application) {
  const bearer = Buffer.from(application.client_id + ':' + application.client_secret).toString('base64');
  const response = await fetch(cloud.base + '/api/live/token', {
    method: 'POST', headers: { authorization: 'Basic ' + bearer, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const { access_token } = await json(response);
  return api(cloud.base, { authorization: 'Bearer ' + access_token });
}

test('两个 Edge 和两个 Cloud 交叉授权，分块回放校验 Range、应用权限和撤权', async t => {
  const root = await mkdtemp(join(tmpdir(), 'baidi-services-e2e-'));
  const engine = createServer((_request, response) => response.end('{}'));
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve));
  const apps = [];
  t.after(async () => {
    for (const app of apps.reverse()) await app.close();
    await new Promise(resolve => engine.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  const clouds = [];
  for (const name of ['a', 'b']) {
    const app = await cloudApp({ databasePath: join(root, 'cloud-' + name + '.sqlite'), auth: { mode: 'local' } });
    apps.push(app);
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    clouds.push({ base, call: api(base) });
  }
  const [one, two] = clouds;
  const url = 'http://127.0.0.1:' + engine.address().port;
  const edgeRoot = join(root, 'edge-east');
  const first = await setupEdge(edgeRoot, url);
  const second = await setupEdge(join(root, 'edge-west'), url);
  apps.push(first.app, second.app);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 31, 0x3c);
  bytes[1024 * 1024 + 11] = 0x66;
  await seedRecording(edgeRoot, 'new', true, bytes);
  await seedRecording(edgeRoot, 'old', false, Buffer.from('historical'));
  const eastOne = await addTarget(first.call, one, 'east-one', { live: true, playback: true });
  const eastTwo = await addTarget(first.call, two, 'east-two', { live: true, playback: false });
  const westOne = await addTarget(second.call, one, 'west-one', { live: false, playback: true });
  const westTwo = await addTarget(second.call, two, 'west-two', { live: true, playback: true });
  await ready(async () => (await json(await two.call('/playback/sources'))).items.some(item => item.id === westTwo.id && item.connected));
  assert.deepEqual((await json(await one.call('/streams'))).items.map(item => item.id), [eastOne.id]);
  assert.deepEqual(new Set((await json(await two.call('/streams'))).items.map(item => item.id)), new Set([eastTwo.id, westTwo.id]));
  assert.deepEqual(new Set((await json(await one.call('/playback/sources'))).items.map(item => item.id)), new Set([eastOne.id, westOne.id]));
  assert.equal((await two.call('/playback/files?sourceId=' + eastTwo.id)).status, 403);

  const appLive = await json(await one.call('/integrations/apps', 'POST', { name: '原直播应用' }), 201);
  const appVod = await json(await one.call('/integrations/apps', 'POST', { name: '录像应用', live: false, playback: true }), 201);
  const live = await issue(one, appLive);
  const vod = await issue(one, appVod);
  assert.equal((await live('/playback/sources')).status, 403);
  assert.equal((await vod('/live/sources')).status, 403);
  const list = await json(await vod('/playback/files?sourceId=' + eastOne.id + '&date=2026-12-25'));
  assert.deepEqual(list.items.map(item => item.id), ['new']);
  assert.equal(list.from, '2026-12-24T16:00:00.000Z');
  assert.equal(list.to, '2026-12-25T16:00:00.000Z');
  await json(await first.call('/streams/shared', 'PUT', { enabled: false }));
  await ready(async () => (await json(await one.call('/streams'))).items.length === 0);

  for (const selection of [{ startAt: '2026-02-30T15:00:00Z' }, { from: list.to, to: list.from },
    { startAt: list.to, to: list.to }, { fileId: 'new', from: list.from }]) {
    assert.equal((await vod('/playback/sessions', 'POST', { sourceId: eastOne.id, ...selection })).status, 400);
  }
  const timeline = await json(await vod('/playback/sessions', 'POST', { sourceId: eastOne.id, startAt: list.from }), 201);
  const timelinePath = '/playback/sessions/' + timeline.id;
  async function access(file) {
    return json(await vod(timelinePath + '/files/' + file + '/access', 'POST', {}));
  }
  const playback = await access('new');
  const media = await fetch(playback.url, { headers: { range: 'bytes=32-64' } });
  assert.equal(media.status, 206);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), bytes.subarray(32, 65));
  const renewed = await json(await vod(timelinePath + '/keepalive', 'POST'));
  assert.ok(renewed.expiresAt > playback.expiresAt);
  const historical = await access('old');
  assert.equal((await fetch(historical.url)).status, 404);
  assert.equal((await fetch(playback.url)).status, 403);
  const restarted = await access('new');
  assert.equal((await fetch(restarted.url, { method: 'HEAD' })).status, 200);
  assert.equal((await vod(timelinePath, 'DELETE')).status, 204);
  assert.equal((await fetch(restarted.url)).status, 403);
  const session = await json(await vod('/playback/sessions', 'POST', { sourceId: eastOne.id, fileId: 'new' }), 201);
  const sessionKey = new URLSearchParams(new URL(session.url).hash.slice(1)).get('session');
  const player = api(one.base, { authorization: 'Bearer ' + sessionKey, 'x-player-id': 'a'.repeat(43) });
  assert.equal((await json(await player('/playback/player/files'))).selection.fileId, 'new');
  const peer = api(one.base, { authorization: 'Bearer ' + sessionKey, 'x-player-id': 'b'.repeat(43) });
  assert.equal((await peer('/playback/player/files')).status, 403);
  const denied = await vod('/playback/sessions/' + session.id + '/files/old/access', 'POST', {});
  assert.equal(denied.status, 403);
  const ticket = await json(await player('/playback/player/files/new/access', 'POST', { download: true }));
  const head = await fetch(ticket.url, { method: 'HEAD', headers: { range: 'bytes=-20' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), '20');
  const range = await fetch(ticket.url, { headers: { range: 'bytes=12-1500012' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), 'bytes 12-1500012/' + bytes.length);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(12, 1500013));
  const badRange = await fetch(ticket.url, { headers: { range: 'bytes=9999999-' } });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers.get('content-range'), 'bytes */' + bytes.length);
  const full = await fetch(ticket.url);
  assert.equal(full.status, 200);
  assert.match(full.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  await json(await first.call(eastOne.path, 'PUT', { sources: [] }));
  await ready(async () => !(await json(await one.call('/playback/sources'))).items.some(item => item.id === eastOne.id));
  assert.equal((await fetch(ticket.url)).status, 403);
  assert.equal((await two.call('/playback/files?sourceId=' + westTwo.id)).status, 200);
});
