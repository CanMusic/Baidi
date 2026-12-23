import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { buildApp } from '../../../apps/edge/server/dist/app.js';
import { probeRtsp } from '../../../apps/edge/server/dist/onvif/rtsp.js';
import { OnvifService } from '../../../apps/edge/server/dist/onvif/service.js';
import { httpAuthorization, requestSoap } from '../../../apps/edge/server/dist/onvif/transport.js';
import { StreamStore } from '../../../apps/edge/server/dist/streams/store.js';

const scans = '/api/onvif/scans';
const host = '192.168.30.10';
const streamUri = `rtsp://${host}:8554/main?mode=1`;
// Explicit receiver stub for API tests. A separate integration test exercises FFmpeg decoding.
const preview = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const namespaces = {
  dev: 'http://www.onvif.org/ver10/device/wsdl',
  med: 'http://www.onvif.org/ver10/media/wsdl',
  tt: 'http://www.onvif.org/ver10/schema',
  s: 'http://www.w3.org/2003/05/soap-envelope',
  ter: 'http://www.onvif.org/ver10/error',
};
function soap(contents, status = 200) {
  const xmlns = Object.entries(namespaces).map(([key, value]) => `xmlns:${key}="${value}"`).join(' ');
  return { status, challenge: null, body: `<s:Envelope ${xmlns}><s:Body>${contents}</s:Body></s:Envelope>` };
}
const unauthorized = soap('<s:Fault><s:Code><s:Value>s:Sender</s:Value><s:Subcode><s:Value>ter:NotAuthorized</s:Value></s:Subcode></s:Code></s:Fault>', 500);
const profiles = `
  <med:GetProfilesResponse>
    <med:Profiles token="main"><tt:Name>主码流 &amp; 高清</tt:Name><tt:VideoEncoderConfiguration>
      <tt:Encoding>H264</tt:Encoding><tt:Resolution><tt:Width>1280</tt:Width><tt:Height>720</tt:Height></tt:Resolution>
    </tt:VideoEncoderConfiguration></med:Profiles>
    <med:Profiles token="other"/>
  </med:GetProfilesResponse>`;
function device({ required = false, uri = streamUri, mediaUrl = `http://${host}/onvif/media_service`, clock = false, model = '型号', serial = 'SN-0123', profilesXml = profiles } = {}) {
  return ({ url, action, body, authorization }) => {
    if (required && !body.includes('UsernameToken') && !authorization) return unauthorized;
    if (action.endsWith('/GetSystemDateAndTime') && clock) return soap('<dev:GetSystemDateAndTimeResponse/>');
    if (action.endsWith('/GetDeviceInformation')) return soap(`<dev:GetDeviceInformationResponse><dev:Manufacturer>厂家</dev:Manufacturer><dev:Model>${model}</dev:Model><dev:SerialNumber>${serial}</dev:SerialNumber></dev:GetDeviceInformationResponse>`);
    if (action.endsWith('/GetServices')) return soap(`<dev:GetServicesResponse><dev:Service><dev:Namespace>${namespaces.med}</dev:Namespace><dev:XAddr>${mediaUrl}</dev:XAddr></dev:Service></dev:GetServicesResponse>`);
    if (action.endsWith('/GetProfiles')) {
      assert.equal(url.pathname, '/onvif/media_service');
      return soap(profilesXml);
    }
    if (action.endsWith('/GetStreamUri')) {
      const name = body.includes('>other<') ? uri.replace('/main', '/other') : uri;
      return soap(`<med:GetStreamUriResponse><med:MediaUri><tt:Uri>${name}</tt:Uri></med:MediaUri></med:GetStreamUriResponse>`);
    }
    return { status: 404, challenge: null, body: '' };
  };
}

async function fixture(t, request = device(), options = {}) {
  const engineRequests = [];
  const sources = new Map();
  const video = [];
  const onvifRequests = [];
  const engine = createServer((req, reply) => {
    const url = new URL(req.url, 'http://localhost');
    const src = url.searchParams.get('src');
    const name = url.searchParams.get('name');
    engineRequests.push([req.method, url.pathname, src, name]);
    if (req.method === 'PUT' && name) sources.set(name, src);
    if (req.method === 'DELETE') sources.delete(src);
    if (req.method === 'GET' && options.diagnostic && url.searchParams.has('video')) {
      return reply.writeHead(500).end(options.diagnostic);
    }
    if (req.method === 'GET') return reply.end(JSON.stringify(Object.fromEntries([...sources.keys()].map(key => [key, {}]))));
    return reply.end();
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const app = await buildApp({
    databasePath: ':memory:', go2rtcUrl: `http://127.0.0.1:${engine.address().port}`,
    onvif: {
      request: input => { onvifRequests.push(input); return request(input); },
      probeRtsp: async () => false,
      ...options,
    },
    receiveVideo: async (url, signal) => {
      const key = new URL(url).pathname.slice(1);
      assert.ok(sources.has(key));
      video.push(sources.get(key));
      return options.receiveVideo?.(url, signal) ?? preview;
    },
  });
  t.after(async () => {
    await app.close();
    engine.close();
  });
  const call = (method, url, payload) => app.inject({ method, url, payload });
  async function start(data = { cidr: host + '/32' }) {
    const response = await call('POST', scans, data);
    assert.equal(response.statusCode, 202, response.body);
    return response.json();
  }
  async function finish(current) {
    for (let attempt = 0; attempt < 100 && current.status === 'running'; attempt++) {
      await wait(5);
      const response = await call('GET', scans + '/' + current.id);
      assert.equal(response.statusCode, 200, response.body);
      current = response.json();
    }
    assert.notEqual(current.status, 'running');
    return current;
  }
  async function open(data) {
    const scan = await finish(await start(data));
    assert.ok(scan.devices.length);
    return { scan, path: scans + '/' + scan.id, deviceId: scan.devices[0].id };
  }
  return { app, call, start, finish, open, video, sources, engineRequests, onvifRequests };
}
function code(result) { return result.json().error.code; }

test('设备连接失败日志可关联操作和扫描设备，过滤外部错误正文', async t => {
  const store = new StreamStore(':memory:');
  const entries = [];
  let fail = false;
  const onvif = new OnvifService(store, () => Promise.resolve(preview), { info: value => entries.push(value) }, {
    request: input => {
      if (fail) return Promise.reject(Object.assign(new Error('rtsp://operator:secret@camera 私有 SOAP 正文'), { code: 'ECONNRESET' }));
      return Promise.resolve(device()(input));
    },
    probeRtsp: async () => false,
  });
  t.after(async () => { await onvif.close(); store.close(); });
  const { id: scanId } = onvif.start({ cidr: host + '/32' });
  let scan = onvif.get(scanId);
  for (let attempt = 0; attempt < 50 && scan.status === 'running'; attempt++) {
    await wait(5);
    scan = onvif.get(scanId);
  }
  assert.equal(scan.status, 'completed');
  const [{ id: deviceId }] = scan.devices;
  fail = true;
  await assert.rejects(onvif.autoPreview(scanId, { deviceId }), { code: 'ONVIF_UNREACHABLE' });
  assert.deepEqual(entries.at(-1), { event: 'onvif.failed', scanId, deviceId, stage: 'auto-preview', failure: { kind: 'internal', code: 'ECONNRESET' } });
});

test('扫描只接收一个 RFC 1918 网段和有效端口', async t => {
  const { call, onvifRequests } = await fixture(t);
  for (const input of [
    null, [], {}, { cidr: '10.0.0.0/7' }, { cidr: '10.0.0.0/0' }, { cidr: '172.15.0.0/24' }, { cidr: '172.32.0.0/32' },
    { cidr: '192.169.0.0/24' }, { cidr: '169.254.1.2/32' }, { cidr: '127.0.0.1/32' }, { cidr: '::1/128' },
    { cidr: '10.2.3.400/32' }, { cidr: '10.2.3.4/33' }, { cidr: '10.02.3.4/32' },
    { cidr: '10.0.0.0/22,192.168.0.0/24' }, { cidr: '10.0.0.0/32', port: '80' },
    { cidr: '10.0.0.0/32', port: 0 }, { cidr: '10.0.0.0/32', port: 65536 }, { cidr: '10.0.0.0/32', host },
    { cidr: '10.0.0.0/32', rtspPort: 0 }, { cidr: '10.0.0.0/32', rtspPort: 65536 }, { cidr: '10.0.0.0/32', rtspPort: '554' },
  ]) assert.equal((await call('POST', scans, input)).statusCode, 400, JSON.stringify(input));
  assert.equal(onvifRequests.length, 0);
});

test('扫描跨子网的起止 IPv4 地址，包含首尾且不超出范围', async t => {
  const startIp = '172.16.10.254';
  const endIp = '172.16.11.1';
  const { start, finish, onvifRequests } = await fixture(t, input => device({ serial: input.url.hostname })(input));
  const done = await finish(await start({ startIp, endIp, port: 8000, rtspPort: 8554 }));
  const expected = [startIp, '172.16.10.255', '172.16.11.0', endIp];
  assert.equal(done.total, expected.length);
  assert.equal(done.completed, expected.length);
  assert.deepEqual(onvifRequests.map(({ url }) => url.hostname), expected);
  assert.deepEqual(done.devices.map(({ host }) => host), expected);

  const single = await finish(await start({ startIp: endIp, endIp }));
  assert.equal(single.total, 1);
  assert.deepEqual(single.devices.map(({ host }) => host), [endIp]);
});

test('拒绝缺失、反向、跨私有地址段或与 CIDR 混用的起止地址', async t => {
  const { call, onvifRequests } = await fixture(t);
  const startIp = '172.16.10.1';
  const endIp = '172.16.10.5';
  for (const input of [
    { startIp }, { endIp }, { startIp: null, endIp }, { startIp, endIp: 5 },
    { startIp: '172.16.010.1', endIp }, { startIp, endIp: '172.16.10.256' },
    { startIp: endIp, endIp: startIp }, { startIp: '10.255.255.255', endIp },
    { startIp, endIp: '172.32.0.1' }, { startIp: '8.8.8.8', endIp: '8.8.8.8' },
    { cidr: startIp + '/32', startIp, endIp },
  ]) assert.equal((await call('POST', scans, input)).statusCode, 400, JSON.stringify(input));
  assert.equal(onvifRequests.length, 0);
});

test('扫描跳过已登记视频源的 IP，禁用源和不同端口均按 IP 排除', async t => {
  const newHost = '192.168.30.11';
  const probed = [];
  const { call, start, finish, onvifRequests } = await fixture(t, request =>
    [host, newHost].includes(request.url.hostname) ? device()(request) : { status: 404, challenge: null, body: '' },
  {
    probeRtsp: async (ip, port) => {
      probed.push(ip);
      return ip === host && port === 554;
    },
  });
  const added = await call('POST', '/api/streams', {
    token: 'registered', name: '已登记设备', enabled: false, rtspUrl: `rtsp://operator:fixture@${host}:10554/live?channel=1`,
  });
  assert.equal(added.statusCode, 201, added.body);
  const done = await finish(await start({ cidr: host + '/30' }));
  assert.equal(done.completed, done.total);
  assert.deepEqual(done.devices.map(device => device.host), [newHost]);
  assert.ok(onvifRequests.every(request => request.url.hostname !== host));
  assert.ok(!probed.includes(host));
});

test('扫描进度返回仍在探测的最早启动地址，跳过已登记和已完成的 IP', async t => {
  const skipped = '192.168.30.8';
  const first = '192.168.30.9';
  const last = '192.168.30.11';
  const probes = new Map([first, host, last].map(ip => [ip, Promise.withResolvers()]));
  const { call, start, finish } = await fixture(t, () => ({ status: 404, challenge: null, body: '' }), {
    probeRtsp: async ip => {
      await probes.get(ip)?.promise;
      return false;
    },
  });
  try {
    const added = await call('POST', '/api/streams', {
      token: 'registered', name: '已登记设备', enabled: false, rtspUrl: `rtsp://${skipped}/live`,
    });
    assert.equal(added.statusCode, 201, added.body);
    const running = await start({ cidr: host + '/30', rtspPort: 554 });
    const progress = async completed => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const response = await call('GET', scans + '/' + running.id);
        assert.equal(response.statusCode, 200, response.body);
        const current = response.json();
        if (current.completed === completed) return current;
        await wait(5);
      }
      assert.fail(`扫描进度未达到 ${completed}`);
    };
    assert.equal(running.currentHost, first);
    assert.equal(running.completed, 1);

    probes.get(host).resolve();
    assert.equal((await progress(2)).currentHost, first);

    probes.get(first).resolve();
    assert.equal((await progress(3)).currentHost, last);

    probes.get(last).resolve();
    assert.equal((await finish(running)).currentHost, null);
    assert.equal((await finish(await start({ cidr: skipped + '/32' }))).currentHost, null);
  } finally {
    for (const probe of probes.values()) probe.resolve();
  }
});

test('只发现有 ONVIF 响应证据的设备，过滤通用 HTTP 和 SOAP 认证', async t => {
  const fixtureResult = await fixture(t, input => {
    if (input.url.hostname === '192.168.30.8') return { status: 401, challenge: 'Basic realm="test"', body: '' };
    if (input.url.hostname === '192.168.30.9') return { ...unauthorized, body: unauthorized.body.replace(namespaces.ter, 'urn:generic') };
    if (input.url.hostname === host && input.url.protocol === 'https:') return device()(input);
    if (input.url.hostname === '192.168.30.11' && input.url.protocol === 'http:') return unauthorized;
    if (input.url.hostname === '192.168.30.12' && input.url.protocol === 'http:') {
      return input.action.endsWith('/GetSystemDateAndTime') ? soap('<dev:GetSystemDateAndTimeResponse/>') : { status: 403, challenge: null, body: '' };
    }
    return { status: 404, challenge: null, body: 'html' };
  });
  const running = await fixtureResult.start({ cidr: host + '/29' });
  assert.equal(running.completed, 0);
  assert.equal(running.total, 8);
  const done = await fixtureResult.finish(running);
  assert.equal(done.status, 'completed');
  assert.equal(done.completed, 8);
  const outcomes = done.devices.map(({ id, ...view }) => ({ ...view, opaque: typeof id === 'string' }))
    .sort((a, b) => a.port - b.port || a.host.localeCompare(b.host, undefined, { numeric: true }));
  assert.deepEqual(outcomes, [
    { host: '192.168.30.11', port: 80, name: null, status: 'auth-required', opaque: true, rtspPorts: [], verifiedRtspPorts: [] },
    { host: '192.168.30.12', port: 80, name: null, status: 'confirmed', opaque: true, rtspPorts: [], verifiedRtspPorts: [] },
    { host, port: 443, name: '型号', status: 'confirmed', opaque: true, rtspPorts: [], verifiedRtspPorts: [] },
  ]);
});

test('每个地址合并为一行，优先保留已确认的 ONVIF 服务并列出 RTSP 端口', async t => {
  const probes = [];
  const { start, finish, video, onvifRequests } = await fixture(t, input => {
    if (input.url.hostname !== host) return { status: 404, challenge: null, body: '' };
    return input.url.protocol === 'https:' ? device()(input) : unauthorized;
  }, {
    probeRtsp: async (address, port) => {
      probes.push([address, port]);
      return address === host || (address === '192.168.30.11' && port === 8554);
    },
  });
  const done = await finish(await start({ cidr: host + '/30' }));
  assert.equal(done.completed, 4);
  assert.equal(probes.length, 8);
  assert.deepEqual(done.devices.map(({ id, ...row }) => row).sort((a, b) => a.host.localeCompare(b.host)), [
    { host, port: 443, name: '型号', status: 'confirmed', rtspPorts: [554, 8554], verifiedRtspPorts: [] },
    { host: '192.168.30.11', port: null, name: null, status: 'not-detected', rtspPorts: [8554], verifiedRtspPorts: [] },
  ]);
  assert.equal(video.length, 0);
  assert.ok(onvifRequests.every(({ body, authorization }) => !body.includes('UsernameToken') && !authorization));
});

test('自定义 RTSP 端口只发送匿名 OPTIONS，并排除网页、裸 TCP 和无效 RTSP 应答', async t => {
  const responses = [
    'RTSP/1.0 401 Unauthorized\r\ncseq: 1\r\n\r\n',
    'HTTP/1.1 200 OK\r\nCSeq: 1\r\n\r\n',
    '',
    'RTSP/1.0 200 OK\r\nCSeq: 2\r\n\r\n',
    'RTSP/1.0 200 OK\r\nCSeq: 1\r\nCSeq: 1\r\n\r\n',
    'RTSP/1.0 999 Invalid\r\nCSeq: 1\r\n\r\n',
    'RTSP/1.0 200 OK\r\nServer: ' + 'a'.repeat(9000),
  ];
  const requests = [];
  const server = createSocketServer(socket => {
    socket.once('data', request => {
      requests.push(request.toString());
      const response = responses.shift();
      if (!response) return socket.end();
      socket.write(response.slice(0, 12));
      socket.end(response.slice(12));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const probe = () => probeRtsp('127.0.0.1', port, AbortSignal.timeout(1000));
  const { start, finish } = await fixture(t, () => ({ status: 404, challenge: null, body: '<html/>' }), {
    probeRtsp: async (address, selectedPort) => {
      assert.equal(address, host);
      assert.equal(selectedPort, port);
      return probe();
    },
  });
  const scan = await finish(await start({ cidr: host + '/32', rtspPort: port }));
  assert.deepEqual(scan.devices[0].rtspPorts, [port]);
  while (responses.length) assert.equal(await probe(), false);
  assert.ok(requests.every(request => request === 'OPTIONS * RTSP/1.0\r\nCSeq: 1\r\n\r\n'));
});

test('中止未应答的 RTSP 探测后关闭套接字', async t => {
  const received = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createSocketServer(socket => {
    socket.once('data', received.resolve);
    socket.once('close', closed.resolve);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const controller = new AbortController();
  const result = probeRtsp('127.0.0.1', port, controller.signal);
  await received.promise;
  controller.abort();
  assert.equal(await result, false);
  await closed.promise;
  assert.equal(await probeRtsp('127.0.0.1', port, controller.signal), false);
});

test('探测遗漏的 ONVIF 码流仅在成功解码后更新已取帧端口', async t => {
  let decodes = false;
  const uri = `rtsp://${host}/Streaming/Channels/101`;
  const { call, open } = await fixture(t, device({ uri }), {
    receiveVideo: async () => decodes ? preview : false,
  });
  const { path, deviceId, scan } = await open();
  assert.deepEqual(scan.devices[0].rtspPorts, []);
  const profiles = await call('POST', path + '/profiles', { deviceId });
  const payload = { deviceId, profileId: profiles.json().profiles[0].id, transport: 'tcp' };
  assert.equal(code(await call('POST', path + '/verify', payload)), 'ONVIF_NO_VIDEO');
  assert.deepEqual((await call('GET', path)).json().devices[0].verifiedRtspPorts, []);
  decodes = true;
  for (let attempts = 0; attempts < 2; attempts++) {
    const verified = await call('POST', path + '/verify', payload);
    assert.equal(verified.statusCode, 200, verified.body);
    assert.deepEqual(verified.json().verifiedRtspPorts, [554]);
  }
  const deviceAfter = (await call('GET', path)).json().devices[0];
  assert.deepEqual(deviceAfter.rtspPorts, []);
  assert.deepEqual(deviceAfter.verifiedRtspPorts, [554]);
});

test('用户仅能验证所选设备上已探测到的 RTSP 地址并保存一次', async t => {
  const { call, open, video, sources } = await fixture(t, () => ({ status: 404, challenge: null, body: '' }), {
    probeRtsp: async (_host, port) => port === 8554,
  });
  const { path, deviceId } = await open();
  assert.equal(code(await call('POST', path + '/profiles', { deviceId })), 'ONVIF_DEVICE_NOT_FOUND');
  const verify = values => call('POST', path + '/verify', { deviceId, transport: 'udp', ...values });
  for (const values of [
    {}, { rtspUrl: streamUri, profileId: 'some-profile' }, { rtspUrl: streamUri.replace('rtsp:', 'rtsps:') },
    { rtspUrl: streamUri.replace(host, '192.168.30.11') }, { rtspUrl: streamUri.replace(':8554', '') },
    { rtspUrl: streamUri.replace('rtsp://', 'rtsp://existing:secret@') }, { rtspUrl: streamUri.replace('rtsp://', 'rtsp://@') },
  ]) assert.equal((await verify(values)).statusCode, 400);
  assert.equal(video.length, 0);
  const verified = await verify({ rtspUrl: streamUri, rtspCredentials: { username: 'operator', password: 'fixture-pass' } });
  assert.equal(verified.statusCode, 200, verified.body);
  assert.equal(verified.json().rtspAddress, streamUri);
  assert.equal(verified.json().previewJpeg, preview.toString('base64'));
  assert.doesNotMatch(verified.body, /operator|fixture-pass/);
  assert.deepEqual(video, [streamUri.replace('rtsp://', 'rtsp://operator:fixture-pass@') + '#transport=udp#backchannel=0#timeout=5']);
  assert.equal(sources.size, 0);
  const save = (token, verificationId) => call('POST', path + '/streams', {
    verificationId, token, name: '摄像机', pullMode: 'always',
  });
  const { verificationId } = verified.json();
  const saved = await save('direct', verificationId);
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(saved.json().pullMode, 'always');
  assert.equal(saved.json().transport, 'udp');
  assert.deepEqual((await call('GET', path)).json().devices, []);
  assert.equal(code(await save('another', verificationId)), 'ONVIF_DUPLICATE');
  assert.equal(code(await verify({ rtspUrl: streamUri })), 'ONVIF_DUPLICATE');
});

test('跨过前 1024 个地址后继续扫描，直到整个网段完成', async t => {
  const last = '172.16.7.255';
  const { start, finish } = await fixture(t, input => input.url.hostname === last && input.url.protocol === 'http:'
    ? device()(input) : { status: 404, challenge: null, body: '' });
  const done = await finish(await start({ cidr: '172.16.0.0/21', port: 8000 }));
  assert.equal(done.status, 'completed');
  assert.equal(done.completed, 2048);
  assert.deepEqual(done.devices.map(device => device.host), [last]);
});

test('取消扫描会中止请求并废弃原扫描标识', async t => {
  const allStarted = Promise.withResolvers();
  let started = 0;
  let aborted = 0;
  const { start, call } = await fixture(t, async () => ({ status: 404, challenge: null, body: '' }), {
    requestTimeoutMs: 5000,
    probeRtsp: async (_host, _port, signal) => {
      if (++started === 48) allStarted.resolve();
      try {
        await wait(1000, undefined, { signal });
      } catch {
        if (signal.aborted) aborted++;
      }
      return false;
    },
  });
  const scan = await start({ cidr: '172.16.0.0/16', port: 8080 });
  assert.equal(scan.total, 65536);
  await allStarted.promise;
  assert.equal((await call('DELETE', scans + '/' + scan.id)).statusCode, 204);
  assert.equal((await call('GET', scans + '/' + scan.id)).statusCode, 404);
  assert.equal((await call('DELETE', scans + '/' + scan.id)).statusCode, 404);
  assert.equal(aborted, 48);
});

test('两个失联扫描会中止探测并释放运行名额', { timeout: 3000 }, async t => {
  const bothAborted = Promise.withResolvers();
  let aborted = 0;
  const input = { cidr: host + '/32', rtspPort: 8554 };
  const { start, call } = await fixture(t, device(), {
    scanIdleMs: 200,
    requestTimeoutMs: 5000,
    probeRtsp: async (_host, _port, signal) => {
      await wait(5000, undefined, { signal }).catch(() => {
        if (signal.aborted && ++aborted === 2) bothAborted.resolve();
      });
      return false;
    },
  });
  const abandoned = await Promise.all([start(input), start(input)]);
  assert.equal(code(await call('POST', scans, input)), 'ONVIF_BUSY');
  await bothAborted.promise;
  for (const { id } of abandoned) {
    assert.equal(code(await call('GET', scans + '/' + id)), 'ONVIF_SCAN_NOT_FOUND');
  }
  const replacements = await Promise.all([start(input), start(input)]);
  assert.ok(replacements.every(scan => scan.status === 'running'));
});

test('轮询维持运行中的扫描，完成后改用固定的结果保留期', { timeout: 3000 }, async t => {
  const complete = Promise.withResolvers();
  const scanIdleMs = 180;
  const resultsTtlMs = 300;
  const { start, call } = await fixture(t, device(), {
    scanIdleMs, ttlMs: resultsTtlMs,
    probeRtsp: (_host, _port, signal) => wait(5000, undefined, { signal }).catch(() => false),
  });
  const { id } = await start({ cidr: host + '/32', rtspPort: 8554 });
  const path = scans + '/' + id;
  for (let attempt = 0; attempt < 6; attempt++) {
    await wait(45);
    const response = await call('GET', path);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().status, 'running');
  }
  assert.equal((await call('DELETE', path)).statusCode, 204);

  const { start: startCompleting, call: callCompleting, finish: finishCompleting } = await fixture(t, device(), {
    scanIdleMs, ttlMs: resultsTtlMs, probeRtsp: () => complete.promise,
  });
  const running = await startCompleting({ cidr: host + '/32', rtspPort: 8554 });
  complete.resolve(false);
  const completed = await finishCompleting(running);
  await wait(scanIdleMs + 30);
  assert.equal((await callCompleting('GET', scans + '/' + completed.id)).json().status, 'completed');
  await wait(resultsTtlMs - scanIdleMs + 10);
  assert.equal(code(await callCompleting('GET', scans + '/' + completed.id)), 'ONVIF_SCAN_NOT_FOUND');
});

test('兼容双协议设备的手填 RTSP 地址，并在保存前再次检查重复项', async t => {
  const { call, open, video } = await fixture(t, device(), { probeRtsp: async (_host, port) => port === 554 });
  const { scan, path, deviceId } = await open();
  assert.equal(scan.devices[0].status, 'confirmed');
  const rtspUrl = `rtsp://${host}/main`;
  const selected = await call('POST', path + '/verify', { deviceId, rtspUrl, transport: 'tcp' });
  assert.equal(selected.statusCode, 200, selected.body);
  assert.equal(selected.json().rtspAddress, rtspUrl);
  assert.match(video[0], /^rtsp:\/\/192\.168\.30\.10\/main#transport=tcp/);
  const manual = await call('POST', '/api/streams', { token: 'manual', name: '手动源', rtspUrl: `rtsp://name:secret@${host}:554/main` });
  assert.equal(manual.statusCode, 201, manual.body);
  assert.deepEqual((await call('GET', path)).json().devices, []);
  const save = await call('POST', path + '/streams', { verificationId: selected.json().verificationId, token: 'direct', name: '摄像机' });
  assert.equal(code(save), 'ONVIF_DUPLICATE');
});

test('验证绑定所选配置和传输方式，并发保存只添加一次', async t => {
  const { call, open, onvifRequests, video, sources } = await fixture(t, device({ required: true }));
  const { path, deviceId } = await open();
  const auth = await call('POST', path + '/profiles', { deviceId });
  assert.deepEqual(auth.json(), { requiresAuth: true, profiles: [] });
  const credentials = { username: 'name', password: 'p%a&ss' };
  const result = await call('POST', path + '/profiles', { deviceId, credentials });
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json().profiles.map(({ id, ...view }) => view), [
    { name: '主码流 & 高清', encoding: 'H264', width: 1280, height: 720, addedToken: null },
    { name: null, encoding: null, width: null, height: null, addedToken: null },
  ]);
  const signed = onvifRequests.find(({ body }) => body.includes('UsernameToken')).body;
  const nonce = signed.match(/<wsse:Nonce[^>]*>([^<]+)/)[1];
  const created = signed.match(/<wsu:Created>([^<]+)/)[1];
  const digest = createHash('sha1').update(Buffer.from(nonce, 'base64')).update(created).update(credentials.password).digest('base64');
  assert.ok(signed.includes(digest));
  assert.ok(!signed.includes(credentials.password));
  const [main, other] = result.json().profiles;
  const verified = await call('POST', path + '/verify', { deviceId, profileId: main.id, transport: 'udp' });
  assert.equal(verified.statusCode, 200, verified.body);
  assert.equal(verified.json().rtspAddress, streamUri);
  assert.equal(verified.json().previewJpeg, preview.toString('base64'));
  assert.ok(!verified.body.includes('p%25a'));
  assert.match(video[0], /^rtsp:\/\/name:p%25a%26ss@.*#transport=udp/);
  assert.equal(sources.size, 0);
  const values = { verificationId: verified.json().verificationId, token: 'camera_main', name: '一号主码流', enabled: true, pullMode: 'on-demand' };
  assert.equal((await call('POST', path + '/streams', { ...values, rtspUrl: streamUri })).statusCode, 400);
  const saves = await Promise.all([call('POST', path + '/streams', values), call('POST', path + '/streams', { ...values, token: 'another' })]);
  assert.deepEqual(saves.map(reply => reply.statusCode).sort(), [201, 409]);
  const saved = saves.find(reply => reply.statusCode === 201).json();
  assert.equal(saved.transport, 'udp');
  assert.match(saved.rtspUrl, /^rtsp:\/\/name:p%25a%26ss@/);
  const override = await call('POST', path + '/verify', { deviceId, profileId: other.id, transport: 'tcp', rtspCredentials: { username: 'separate', password: 'secret' } });
  assert.equal(override.statusCode, 200, override.body);
  assert.match(video[1], /^rtsp:\/\/separate:secret@.*\/other\?mode=1#transport=tcp/);
  const after = await call('POST', path + '/profiles', { deviceId, credentials });
  assert.equal(after.json().profiles[0].addedToken, saved.token);
});

test('默认凭据按给定顺序尝试，认证成功后自动预览主码流', async t => {
  const order = ['admin', 'shgbit1234', 'password', 'Admin123'];
  const attempts = [];
  const accepted = 'Admin123';
  const { call, open, video } = await fixture(t, request => {
    const candidate = order.find(password => digestFor('admin', password, request.body));
    if (candidate && request.action.endsWith('/GetDeviceInformation')) attempts.push(candidate);
    if (candidate === accepted) return device()(request);
    if (request.body.includes('UsernameToken')) return unauthorized;
    return unauthorized;
  });
  const { path, deviceId } = await open();
  const result = await call('POST', path + '/auto-preview', { deviceId });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().requiresAuth, false);
  assert.match(result.json().preview.name, /主码流 & 高清/);
  assert.equal(result.json().preview.previewJpeg, preview.toString('base64'));
  assert.equal(new URL(result.json().preview.rtspAddress).username, '');
  assert.equal(new URL(result.json().preview.rtspAddress).password, '');
  assert.deepEqual(attempts, order);
  assert.match(video[0], /^rtsp:\/\/admin:Admin123@/);
  const updated = await call('GET', path);
  assert.equal(updated.json().devices[0].status, 'confirmed');
  assert.deepEqual(updated.json().devices[0].verifiedRtspPorts, [8554]);
});

test('默认凭据均无效时返回手动认证状态', async t => {
  const order = ['admin', 'shgbit1234', 'password', 'Admin123'];
  const attempts = [];
  const { call, open } = await fixture(t, request => {
    const password = order.find(value => digestFor('admin', value, request.body));
    if (password && request.action.endsWith('/GetDeviceInformation')) attempts.push(password);
    return unauthorized;
  });
  const { path, deviceId } = await open();
  const result = await call('POST', path + '/auto-preview', { deviceId });
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), { requiresAuth: true, preview: null });
  assert.deepEqual(attempts, order);
});

test('自动取帧失败后仍可手动读取并验证其他码流', async t => {
  let frameAttempts = 0;
  const { call, open } = await fixture(t, device(), {
    receiveVideo: () => ++frameAttempts === 1 ? Buffer.from('not a JPEG') : preview,
  });
  const { path, deviceId } = await open();
  assert.equal(code(await call('POST', path + '/auto-preview', { deviceId })), 'ONVIF_NO_VIDEO');
  const loaded = await call('POST', path + '/profiles', { deviceId });
  assert.equal(loaded.statusCode, 200, loaded.body);
  const { id: profileId } = loaded.json().profiles[1];
  const verified = await call('POST', path + '/verify', { deviceId, profileId, transport: 'tcp' });
  assert.equal(verified.statusCode, 200, verified.body);
  assert.match(verified.json().rtspAddress, /\/other\?mode=1$/);
  assert.equal(verified.json().previewJpeg, preview.toString('base64'));
});

test('重新读取媒体配置可使自动预览凭证失效，保留已取帧端口', async t => {
  const { call, open } = await fixture(t);
  const { path, deviceId } = await open();
  const automatic = await call('POST', path + '/auto-preview', { deviceId });
  assert.equal(automatic.statusCode, 200, automatic.body);
  const { verificationId } = automatic.json().preview;
  const loaded = await call('POST', path + '/profiles', { deviceId });
  assert.equal(loaded.statusCode, 200, loaded.body);
  const rejected = await call('POST', path + '/streams', { verificationId, token: 'camera_main', name: '摄像机' });
  assert.equal(rejected.statusCode, 409);
  assert.equal(code(rejected), 'ONVIF_VERIFICATION_REQUIRED');
  const current = await call('GET', path);
  assert.deepEqual(current.json().devices[0].verifiedRtspPorts, [8554]);
});

function digestFor(username, password, body) {
  const nonce = body.match(/<wsse:Nonce[^>]*>([^<]+)/)?.[1];
  const created = body.match(/<wsu:Created>([^<]+)/)?.[1];
  if (!nonce || !created || !body.includes(`<wsse:Username>${username}</wsse:Username>`)) return false;
  const digest = createHash('sha1').update(Buffer.from(nonce, 'base64')).update(created).update(password).digest('base64');
  return body.includes(`<wsse:Password Type="`) && body.includes(`>${digest}</wsse:Password>`);
}

test('真实 HTTP 请求发送 SOAP 并拒绝跟随重定向或接收超限正文', async t => {
  const server = createServer(async (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/unexpected' }).end();
      return;
    }
    if (req.url === '/large') return res.end('x'.repeat(300000));
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify({ method: req.method, action: req.headers.soapaction, body }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const invoke = path => requestSoap({ url: new URL(path, origin), action: 'action', body: '<test/>', signal: AbortSignal.timeout(2000) });
  assert.deepEqual(JSON.parse((await invoke('/soap')).body), { method: 'POST', action: '"action"', body: '<test/>' });
  assert.deepEqual(await invoke('/redirect'), { status: 302, body: '', challenge: null, fingerprint: undefined });
  await assert.rejects(invoke('/large'), /exceeds limit/);
});

test('Digest 使用 POST 路径和随机数计算响应', () => {
  const url = new URL('http://192.168.0.2/onvif/device_service?key=1');
  const credentials = { username: 'camera', password: 'secret' };
  const challenge = 'Digest realm="camera realm", nonce="test-nonce", qop="auth,auth-int", algorithm=SHA-256, opaque="test"';
  const authorization = httpAuthorization(challenge, url, credentials, '');
  const cnonce = authorization.match(/cnonce="([^"]+)/)[1];
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const requestHash = sha256('POST:/onvif/device_service?key=1');
  const accountHash = sha256('camera:camera realm:secret');
  assert.ok(authorization.includes(`response="${sha256(`${accountHash}:test-nonce:00000001:${cnonce}:auth:${requestHash}`)}"`));
  assert.equal(httpAuthorization('Basic realm="test"', url, credentials, ''), undefined);
});

test('扫描后登记同一 RTSP 地址时拒绝从旧结果重复添加', async t => {
  const { call, open, video } = await fixture(t);
  const { path, deviceId } = await open();
  const created = await call('POST', '/api/streams', { token: 'manual', name: '手动源', rtspUrl: streamUri.replace('rtsp://', 'rtsp://old:password@') });
  assert.equal(created.statusCode, 201, created.body);
  const { profiles } = (await call('POST', path + '/profiles', { deviceId })).json();
  assert.equal(profiles[0].addedToken, 'manual');
  const repeated = await call('POST', path + '/verify', { deviceId, profileId: profiles[0].id, transport: 'tcp' });
  assert.equal(code(repeated), 'ONVIF_DUPLICATE');
  assert.equal(video.length, 0);
});

test('无视频时禁止保存，失败的临时流会清理', async t => {
  const { call, open, sources } = await fixture(t, device(), { receiveVideo: () => Buffer.from('not a JPEG') });
  const { path, deviceId } = await open();
  const { profiles } = (await call('POST', path + '/profiles', { deviceId })).json();
  const failed = await call('POST', path + '/verify', { deviceId, profileId: profiles[0].id, transport: 'tcp' });
  assert.equal(code(failed), 'ONVIF_NO_VIDEO');
  assert.equal(sources.size, 0);
  assert.equal(code(await call('POST', path + '/streams', { verificationId: crypto.randomUUID() })), 'ONVIF_VERIFICATION_REQUIRED');
});

test('RTSP 认证失败报告可重试原因且不返回凭据', async t => {
  const { call, open, sources } = await fixture(t, device(), {
    receiveVideo: () => false, diagnostic: 'streams: wrong user/pass rtsp://hidden:secret@192.168.30.10:8554/main',
  });
  const { path, deviceId } = await open();
  const { profiles } = (await call('POST', path + '/profiles', { deviceId })).json();
  const failed = await call('POST', path + '/verify', { deviceId, profileId: profiles[0].id, transport: 'tcp' });
  assert.equal(code(failed), 'ONVIF_RTSP_AUTH_FAILED');
  assert.doesNotMatch(failed.body, /hidden|secret/);
  assert.equal(sources.size, 0);
});

test('手动改为其他 RTSP 地址后，原 ONVIF 码流可重新添加', async t => {
  const { call, open } = await fixture(t);
  const { path, deviceId } = await open();
  const list = async () => (await call('POST', path + '/profiles', { deviceId })).json().profiles;
  const [initial] = await list();
  const verified = await call('POST', path + '/verify', { deviceId, profileId: initial.id, transport: 'tcp' });
  const saved = await call('POST', path + '/streams', { verificationId: verified.json().verificationId, token: 'editable', name: '摄像机' });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal((await call('PUT', '/api/streams/editable', { rtspUrl: streamUri.replace('rtsp://', 'rtsp://new:password@') })).statusCode, 200);
  assert.equal((await list())[0].addedToken, 'editable');
  assert.equal((await call('PUT', '/api/streams/editable', { rtspUrl: streamUri.replace('/main', '/new') })).statusCode, 200);
  assert.equal((await list())[0].addedToken, null);
});

test('读取 Media2 码流并拒绝指向另一设备的 RTSP 地址', async t => {
  const media2 = 'http://www.onvif.org/ver20/media/wsdl';
  const { call, open, video } = await fixture(t, input => {
    if (input.action.endsWith('/GetServices')) {
      return soap(`<dev:GetServicesResponse><dev:Service><dev:Namespace>${media2}</dev:Namespace><dev:XAddr>http://${host}/onvif/media2_service</dev:XAddr></dev:Service></dev:GetServicesResponse>`);
    }
    if (input.action.endsWith('/GetProfiles')) {
      assert.equal(input.url.pathname, '/onvif/media2_service');
      assert.match(input.body, /<m:Type>VideoEncoder<\/m:Type>/);
      return soap(`<m:GetProfilesResponse xmlns:m="${media2}"><m:Profiles token="m2"><m:Name>Media2</m:Name><m:Configurations><tt:VideoEncoder><tt:Encoding>H265</tt:Encoding></tt:VideoEncoder></m:Configurations></m:Profiles></m:GetProfilesResponse>`);
    }
    if (input.action.endsWith('/GetStreamUri')) {
      assert.match(input.body, /<m:Protocol>RTSP<\/m:Protocol>/);
      return soap(`<m:GetStreamUriResponse xmlns:m="${media2}"><m:Uri>rtsp://192.168.30.99/live</m:Uri></m:GetStreamUriResponse>`);
    }
    return device()(input);
  });
  const { path, deviceId } = await open();
  const { profiles } = (await call('POST', path + '/profiles', { deviceId })).json();
  assert.equal(profiles[0].encoding, 'H265');
  const result = await call('POST', path + '/verify', { deviceId, profileId: profiles[0].id, transport: 'tcp' });
  assert.equal(code(result), 'ONVIF_UNSAFE_URI');
  assert.equal(video.length, 0);
});
