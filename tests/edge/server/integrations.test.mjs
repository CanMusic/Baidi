import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../apps/edge/server/package.json', import.meta.url));
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
const { WebSocket, WebSocketServer } = require('ws');
import { buildApp } from '../../../apps/edge/server/dist/app.js';
import { createToken } from '../../../apps/edge/server/dist/auth/crypto.js';

const origin = 'https://video.example';

test('第三方直播授权隔离管理接口，并在轮换密钥后终止已连接播放器', { timeout: 8000 }, async t => {
  const streams = new Set();
  let managedPeers = true;
  const engine = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api') return response.end(JSON.stringify({ webrtsp_peer_cleanup: managedPeers }));
    if (request.method === 'PUT') streams.add(url.searchParams.get('name'));
    response.end(JSON.stringify(Object.fromEntries([...streams].map(name => [name, {}]))));
  });
  const upstream = new WebSocketServer({ server: engine });
  let mediaSocket;
  upstream.on('connection', socket => {
    mediaSocket = socket;
    socket.on('message', () => socket.send(Buffer.from([7])));
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const app = await buildApp({
    databasePath: ':memory:', go2rtcUrl: 'http://127.0.0.1:' + engine.address().port,
    authSecret: Buffer.alloc(32), publicUrl: origin,
  });
  t.after(async () => {
    await app.close();
    upstream.close();
    engine.close();
  });
  const inject = (method, url, payload, headers) => app.inject({ method, url, payload, headers });
  const setup = await inject('POST', '/api/auth/bootstrap', { username: 'operator', password: 'test-password-123' }, { origin });
  const admin = { origin, cookie: cookie(setup, 'webrtsp_session'), 'x-csrf-token': setup.json().csrfToken };

  assert.equal((await inject('GET', '/api/integrations/apps')).statusCode, 401);
  assert.equal((await inject('POST', '/api/streams', {
    token: 'camera', name: '入口', rtspUrl: 'rtsp://camera-user:camera-pass@camera.local/main',
  }, admin)).statusCode, 201);
  await inject('POST', '/api/streams', {
    token: 'disabled', name: '停用设备', enabled: false, rtspUrl: 'rtsp://other.local/main',
  }, admin);

  const added = await inject('POST', '/api/integrations/apps', { name: '业务系统' }, admin);
  assert.equal(added.statusCode, 201);
  const { id, client_id, client_secret } = added.json();
  assert.equal((await inject('GET', '/api/integrations/apps', undefined, admin)).body.includes(client_secret), false);

  const authenticate = (secret, grant = 'client_credentials') => inject(
    'POST', '/api/live/token', 'grant_type=' + grant,
    { authorization: 'Basic ' + Buffer.from(client_id + ':' + secret).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded' },
  );
  assert.equal((await authenticate(client_secret, 'password')).statusCode, 400);
  assert.equal((await authenticate('invalid')).statusCode, 401);
  const issued = await authenticate(client_secret);
  assert.equal(issued.statusCode, 200);
  const bearer = { authorization: 'Bearer ' + issued.json().access_token };
  assert.equal((await inject('GET', '/api/streams', undefined, bearer)).statusCode, 401);
  assert.equal((await inject('GET', '/api/recordings/files', undefined, bearer)).statusCode, 401);
  assert.equal((await inject('GET', '/api/live/sources', undefined, admin)).statusCode, 401);
  assert.deepEqual((await inject('GET', '/api/live/sources', undefined, bearer)).json().items,
    [{ id: 'camera', name: '入口', available: false }]);
  assert.equal((await inject('POST', '/api/live/sessions', { sourceId: 'disabled' }, bearer)).statusCode, 404);
  assert.equal((await inject('POST', '/api/live/sessions', { sourceId: 'camera', mode: 'other' }, bearer)).statusCode, 400);
  assert.equal((await inject('POST', '/api/integrations/apps', { name: '  ' }, admin)).statusCode, 400);
  assert.equal((await inject('PATCH', '/api/integrations/apps/' + id, { enabled: 1 }, admin)).statusCode, 400);
  assert.equal((await inject('DELETE', '/api/integrations/apps/missing', undefined, admin)).statusCode, 404);
  const created = await inject('POST', '/api/live/sessions', { sourceId: 'camera', mode: 'mse' }, bearer);
  assert.equal(created.statusCode, 201);
  const { id: sessionId, url } = created.json();
  const session = new URL(url).searchParams.get('session');
  assert.equal(new URL(url).origin, origin);
  assert.equal((await inject('POST', '/api/live/sessions/' + sessionId + '/keepalive', {}, bearer)).statusCode, 200);
  managedPeers = false;
  assert.equal((await inject('POST', '/api/live/sessions', { sourceId: 'camera', mode: 'rtc' }, bearer)).statusCode, 503);
  managedPeers = true;
  const temporary = await inject('POST', '/api/live/sessions', { sourceId: 'camera' }, bearer);
  assert.equal(new URL(temporary.json().url).pathname, '/rtc.html');
  const temporaryPath = '/api/live/sessions/' + temporary.json().id;
  assert.equal((await inject('DELETE', temporaryPath, undefined, bearer)).statusCode, 204);
  assert.equal((await inject('POST', temporaryPath + '/keepalive', {}, bearer)).statusCode, 404);

  const rtc = (await inject('POST', '/api/live/sessions', { sourceId: 'camera' }, bearer)).json();
  const player = createToken();
  const connect = await app.listen({ host: '127.0.0.1', port: 0 });
  const rtcUrl = new URL('/api/live/play/rtc', connect.replace(/^http/, 'ws'));
  rtcUrl.searchParams.set('session', new URL(rtc.url).searchParams.get('session'));
  rtcUrl.searchParams.set('player', player);
  managedPeers = false;
  const rejected = new WebSocket(rtcUrl);
  t.after(() => rejected.terminate());
  assert.match((await once(rejected, 'error'))[0].message, /503/);
  managedPeers = true;
  const rtcSocket = new WebSocket(rtcUrl);
  t.after(() => rtcSocket.terminate());
  await once(rtcSocket, 'open');
  const rtcClosed = once(rtcSocket, 'close');
  assert.equal((await inject('DELETE', '/api/live/sessions/' + rtc.id, undefined, bearer)).statusCode, 204);
  assert.equal((await rtcClosed)[0], 4003);

  const playerUrl = connect.replace(/^http/, 'ws') + '/api/live/play/mse?session=' + session;
  const open = key => {
    const socket = new WebSocket(playerUrl + '&player=' + key);
    t.after(() => socket.terminate());
    return socket;
  };
  const rejectedLink = new WebSocket(playerUrl);
  t.after(() => rejectedLink.terminate());
  assert.equal((await once(rejectedLink, 'close'))[0], 4003);
  const first = open(player);
  await once(first, 'open');
  const frame = once(first, 'message');
  first.send(JSON.stringify({ type: 'mse', value: 'avc1' }));
  assert.deepEqual((await frame)[0], Buffer.from([7]));

  const copied = open(createToken());
  assert.equal((await once(copied, 'close'))[0], 4003);
  const disconnected = once(first, 'close');
  const upstreamDisconnected = once(mediaSocket, 'close');
  first.terminate();
  await Promise.all([disconnected, upstreamDisconnected]);
  const resumed = open(player);
  await once(resumed, 'open');
  const resumedFrame = once(resumed, 'message');
  resumed.send(JSON.stringify({ type: 'mse', value: 'avc1' }));
  assert.deepEqual((await resumedFrame)[0], Buffer.from([7]));

  const badStop = await inject('POST', '/api/live/play/end', { session, player: createToken() });
  assert.equal(badStop.statusCode, 204);
  assert.equal((await inject('POST', '/api/live/sessions/' + sessionId + '/keepalive', {}, bearer)).statusCode, 200);

  const closed = once(resumed, 'close');
  const rotated = await inject('POST', '/api/integrations/apps/' + id + '/rotate', {}, admin);
  assert.equal(rotated.statusCode, 200);
  assert.equal((await closed)[0], 4003);
  assert.equal((await inject('GET', '/api/live/sources', undefined, bearer)).statusCode, 401);
  assert.equal((await authenticate(client_secret)).statusCode, 401);
  assert.equal((await authenticate(rotated.json().client_secret)).statusCode, 200);
  assert.equal((await inject('PATCH', '/api/integrations/apps/' + id, { name: '新名称', enabled: false }, admin)).statusCode, 200);
  assert.equal((await authenticate(rotated.json().client_secret)).statusCode, 401);
  assert.equal((await inject('DELETE', '/api/integrations/apps/' + id, undefined, admin)).statusCode, 204);
  const audit = (await inject('GET', '/api/auth/audit?limit=30', undefined, admin)).json().items;
  assert.ok(audit.some(entry => entry.action === 'live.session.create' && entry.target === sessionId));
  assert.ok(audit.some(entry => entry.action === 'live.session.end'));
  assert.equal(JSON.stringify(audit).includes(session), false);
  assert.equal(JSON.stringify(audit).includes(client_secret), false);
});

function cookie(response, name) {
  return [response.headers['set-cookie']].flat()
    .find(value => value?.startsWith(name + '=')).split(';')[0];
}

test('保活超时断开媒体，会话归属及续播窗口独立校验', async () => {
  const { Integrations } = await import('../../../apps/edge/server/dist/integrations/store.js');
  let now = 0;
  const integrations = new Integrations(':memory:', () => now);
  try {
    const app = integrations.create('主应用');
    const other = integrations.create('其他应用');
    const player = createToken();
    const session = integrations.createSession(app.id, 'camera', 'rtc');
    assert.throws(() => integrations.keepalive(other.id, session.id), /不存在/);
    assert.throws(() => integrations.end(other.id, session.id), /不存在/);
    assert.equal(integrations.connect(session.key, player, 'mse', () => {}), undefined);
    let closed = 0;
    const connection = integrations.connect(session.key, player, 'rtc', () => { closed += 1; });
    assert.equal(connection.sourceId, 'camera');
    assert.equal(integrations.connect(session.key, player, 'rtc', () => {}), 'pending');
    assert.equal(integrations.endPlayer(session.key, createToken()), undefined);

    now = 30_000;
    assert.deepEqual(integrations.keepalive(app.id, session.id), { expiresAt: 120_000 });
    now = 119_999;
    integrations.sweep();
    assert.equal(closed, 0);
    now = 120_000;
    integrations.sweep();
    assert.equal(closed, 1);
    assert.throws(() => integrations.keepalive(app.id, session.id), /已过期/);

    const next = integrations.createSession(app.id, 'camera', 'rtc');
    const nextConnection = integrations.connect(next.key, player, 'rtc', () => {});
    nextConnection.release();
    now += 60_000;
    integrations.keepalive(app.id, next.id);
    assert.equal(integrations.connect(next.key, createToken(), 'rtc', () => {}), undefined);
    now += 30_000;
    assert.equal(integrations.connect(next.key, player, 'rtc', () => {}), undefined);

    const unopened = integrations.createSession(app.id, 'camera', 'mse');
    assert.equal(integrations.endPlayer(unopened.key, player), unopened.id);
    assert.throws(() => integrations.keepalive(app.id, unopened.id), /不存在/);
    const explicit = integrations.createSession(app.id, 'camera', 'mse');
    integrations.connect(explicit.key, player, 'mse', () => { closed += 1; });
    assert.equal(integrations.endPlayer(explicit.key, player), explicit.id);
    assert.equal(integrations.endPlayer(explicit.key, player), undefined);
    assert.equal(closed, 2);
    const removed = integrations.createSession(app.id, 'other-camera', 'rtc');
    integrations.connect(removed.key, player, 'rtc', () => { closed += 1; });
    integrations.closeSource('other-camera');
    assert.equal(closed, 3);
    assert.throws(() => integrations.keepalive(app.id, removed.id), /不存在/);
    const token = integrations.issue(app.client_id, app.client_secret).access_token;
    now += 300_000;
    assert.throws(() => integrations.authorize(token), /已过期/);
  } finally {
    integrations.close();
  }
});
