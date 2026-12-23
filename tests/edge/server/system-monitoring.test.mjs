import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { mkdtemp, rm, statfs, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildApp } from '../../../apps/edge/server/dist/app.js';
import { StreamStore } from '../../../apps/edge/server/dist/streams/store.js';
import { RuntimeMonitor } from '../../../apps/edge/server/dist/system/runtime.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'webrtsp-monitor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'net-dev');
  const network = rows => writeFile(path, 'Inter-| Receive\n' + rows.map(([name, rx, tx]) =>
    ` ${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0\n`).join(''));
  return { root, path, network, monitor: new RuntimeMonitor(path) };
}

test('固定周期采集管理进程 CPU 和 RSS，并汇总多个非回环网卡', async t => {
  const { monitor, network } = await fixture(t);
  const baseline = 90071992547409930n;
  await network([['lo', 100, 100], ['eth0', baseline, 2000], ['eth1', 1000, 1000]]);
  await monitor.sample(1000, { user: 500, system: 300 });
  assert.equal(monitor.status.cpuPercent, null);
  assert.deepEqual(monitor.status.network, { uploadMbps: null, downloadMbps: null });
  await network([['lo', 987000000, 654000000], ['eth1', 125001000, 250001000],
    ['eth0', baseline + 250000000n, 125002000]]);
  await monitor.sample(3000, { user: 2500500, system: 500300 });
  assert.equal(monitor.status.cpuPercent, 150);
  assert.ok(monitor.status.memoryBytes > 0);
  assert.deepEqual(monitor.status.network, { uploadMbps: 1500, downloadMbps: 1500 });
  await monitor.sample(6000, { user: 2500500, system: 500300 });
  assert.equal(monitor.status.cpuPercent, 0);
  assert.deepEqual(monitor.status.network, { uploadMbps: 0, downloadMbps: 0 });
});

test('网卡变动、计数回退或文件缺失时重新建立网络采样基线', async t => {
  const { monitor, path, network } = await fixture(t);
  for (const [at, rows] of [
    [1000, [['eth0', 1000, 500]]],
    [2000, [['eth0', 1010, 510], ['eth1', 50, 50]]],
    [3000, [['eth0', 5, 5], ['eth1', 60, 60]]],
    [4000, [['eth0', 10, 10], ['eth1', 'bad', 70]]],
    [5000, null],
    [6000, [['lo', 10, 10]]],
    [7000, [['eth0', 1000, 500]]],
  ]) {
    if (rows) await network(rows);
    else await rm(path);
    await monitor.sample(at);
    assert.deepEqual(monitor.status.network, { uploadMbps: null, downloadMbps: null });
  }
  await network([['eth0', 376000, 75500]]);
  await monitor.sample(10000);
  assert.deepEqual(monitor.status.network, { uploadMbps: 0.2, downloadMbps: 1 });
});

async function startApp(t, root, config = {}, versionGate = Promise.resolve()) {
  const engine = createServer((request, response) => {
    if (request.url === '/api') {
      void versionGate.then(() => response.end(JSON.stringify({ version: '1.10.0', config_path: '/internal/secret' })));
      return;
    }
    response.end('{}');
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  t.after(() => { engine.closeAllConnections(); return new Promise(resolve => engine.close(resolve)); });
  const directory = join(root, 'recordings');
  const app = await buildApp({
    databasePath: join(root, 'webrtsp.sqlite'),
    go2rtcUrl: 'http://127.0.0.1:' + engine.address().port,
    recordings: { directory, minFreeBytes: 0 },
    ...config,
  });
  t.after(() => app.close());
  return { app, directory };
}

test('状态接口保留进程字段，并报告固定周期快照、版本和真实录像文件系统', async t => {
  const { root, path, network } = await fixture(t);
  await network([['eth0', 1000, 500]]);
  const { app, directory } = await startApp(t, root, {
    appVersion: '1.2.3', containerNetworkCountersPath: path,
  });
  await app.ready();
  const filesystem = await statfs(directory);
  const response = await waitForVersion(app);
  assert.equal(response.statusCode, 200);
  const status = response.json();
  assert.equal(typeof status.memoryBytes, 'number');
  assert.equal(typeof status.uptimeSeconds, 'number');
  assert.equal(typeof status.cpuPercent, 'number');
  assert.equal(status.runtime.memoryBytes, status.memoryBytes);
  assert.deepEqual(status.runtime.network, { uploadMbps: null, downloadMbps: null });
  assert.equal('host' in status, false);
  assert.deepEqual(status.software, { appVersion: '1.2.3', engineVersion: '1.10.0' });
  assert.equal(status.recordingDisk.totalBytes, filesystem.blocks * (filesystem.frsize || filesystem.bsize));
  assert.ok(status.recordingDisk.usedBytes >= 0);
  assert.ok(status.recordingDisk.availableBytes > 0);
  assert.equal(status.recordingDisk.lowSpace, false);
  assert.equal(status.recordingDisk.minimumFreeBytes, 0);
  assert.equal(JSON.stringify(status).includes('/internal/secret'), false);
  const later = (await app.inject('/api/system/status')).json();
  assert.deepEqual(later.runtime, status.runtime);
});

test('录像空间提示应用设置阈值，单项采集失败仍返回管理状态', async t => {
  const root = await mkdtemp(join(tmpdir(), 'webrtsp-monitor-unavailable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'recordings');
  const { app } = await startApp(t, root, {
    recordings: { directory, minFreeBytes: Number.MAX_SAFE_INTEGER },
  });
  const low = (await app.inject('/api/system/status')).json();
  assert.equal(low.runtime.network, null);
  assert.equal(low.recordingDisk.lowSpace, true);
  assert.equal(low.recordingDisk.minimumFreeBytes, Number.MAX_SAFE_INTEGER);
  await rm(directory, { recursive: true });
  const missing = await app.inject('/api/system/status');
  assert.equal(missing.statusCode, 200);
  assert.equal(missing.json().recordingDisk, null);
  assert.equal(missing.json().engineOnline, true);
  assert.equal(missing.json().totalStreams, 0);
});

test('录像空间在传输块大于文件系统块时仍按文件系统块计算容量和阈值', async t => {
  const root = await mkdtemp(join(tmpdir(), 'webrtsp-monitor-blocks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'recordings');
  const { app } = await startApp(t, root, { recordings: { directory, minFreeBytes: 8192 } });
  const stub = t.mock.method(fs, 'statfs', async path => {
    assert.equal(path, directory);
    return { bsize: 1048576, frsize: 4096, blocks: 100, bfree: 4, bavail: 2 };
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const response = await app.inject('/api/system/status');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().recordingDisk, {
    totalBytes: 409600, usedBytes: 393216, availableBytes: 8192, minimumFreeBytes: 8192, lowSpace: true,
  });
});

async function waitForVersion(app) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await app.inject('/api/system/status');
    if (response.json().software.engineVersion) return response;
    await delay(10);
  }
  assert.fail('等待 go2rtc 版本刷新超时');
}

test('引擎版本响应延迟时仍可读取管理状态', { timeout: 1800 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'webrtsp-version-delay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { app } = await startApp(t, root, {}, gate.promise);
  const first = (await app.inject('/api/system/status')).json();
  assert.equal(first.engineOnline, true);
  assert.equal(first.software.engineVersion, null);
  assert.ok(first.recordingDisk);
  gate.resolve();
  const next = await waitForVersion(app);
  assert.equal(next.json().software.engineVersion, '1.10.0');
});

test('意外的服务错误返回通用响应，日志只保留服务端请求标识、方法、路由模板和安全错误码', async t => {
  const { root } = await fixture(t);
  const { app } = await startApp(t, root);
  const logs = [];
  const secret = 'secret-rtsp-credential';
  t.mock.method(app.log, 'error', entry => logs.push(entry));
  app.post('/api/failure/:resource', async () => {
    const cause = Object.assign(new Error('rtsp://root:' + secret + '@camera.local'), { code: 'EACCES' });
    throw Object.assign(new Error(secret, { cause }), { code: secret });
  });
  const response = await app.inject({ method: 'POST', url: `/api/failure/${secret}?password=${secret}`,
    headers: { 'request-id': secret }, payload: { password: secret } });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { error: { code: 'INTERNAL_ERROR', message: '服务暂时无法处理请求' } });
  assert.ok(response.headers['x-request-id']);
  assert.equal(logs[0].event, 'http.failed');
  assert.ok(logs[0].exception.stack.length > 0);
  assert.deepEqual(logs.map(({ event, exception, ...fields }) => fields), [{ requestId: response.headers['x-request-id'], method: 'POST', route: '/api/failure/:resource',
    kind: 'internal', code: 'EACCES' }]);
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(secret));
});

test('周期刷新遇到内部错误时仅记录故障状态变化，成功后允许同类错误再次记录', async t => {
  const { root } = await fixture(t);
  const { app } = await startApp(t, root, { syncIntervalMs: 20 });
  const logs = [];
  t.mock.method(app.log, 'error', entry => logs.push(entry));
  await app.ready();
  const all = StreamStore.prototype.all;
  let fail = true;
  const attempts = t.mock.method(StreamStore.prototype, 'all', function () {
    if (fail) throw Object.assign(new Error('private database filename'), { code: 'ERR_SQLITE_ERROR' });
    return all.call(this);
  });
  const wait = async condition => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail('周期刷新未在预期时间内推进');
  };
  await wait(() => attempts.mock.callCount() >= 3);
  const expected = { retries: 0, operation: 'stream.sync', trigger: 'periodic', kind: 'internal', code: 'ERR_SQLITE_ERROR' };
  assert.deepEqual(logs, [expected]);
  const retry = attempts.mock.callCount();
  fail = false;
  await wait(() => attempts.mock.callCount() >= retry + 2);
  fail = true;
  await wait(() => logs.length === 2);
  assert.deepEqual(logs, [expected, expected]);
});

test('启动诊断仅报告配置阶段与安全错误码，隐藏认证环境和文件路径', async t => {
  const { root } = await fixture(t);
  const run = promisify(execFile);
  const script = fileURLToPath(new URL('../../../apps/edge/server/dist/index.js', import.meta.url));
  const secret = 'environment-private-value';
  const environment = { ...process.env, AUTH_ENCRYPTION_KEY: secret, CASCADE_UPSTREAM_URL: 'https://' + secret + '.example', CASCADE_NODE_ID: secret, CASCADE_NODE_TOKEN: secret };
  for (const [overrides, stage, kind, code] of [
    [{ AUTH_ENCRYPTION_KEY: secret }, 'environment', 'configuration', 'INVALID_AUTH_ENCRYPTION_KEY'],
    [{ AUTH_ENCRYPTION_KEY: 'a'.repeat(64), CASCADE_UPSTREAM_URL: '', CASCADE_NODE_ID: '', CASCADE_NODE_TOKEN: '', PUBLIC_URL: 'invalid-' + secret },
      'application_initialization', 'configuration', 'INVALID_PUBLIC_URL'],
  ]) {
    await assert.rejects(run(process.execPath, [script], { cwd: root, env: { ...environment, ...overrides } }), error => {
      assert.equal(error.code, 1);
      const details = JSON.parse(error.stderr.split('\n').find(line => line.startsWith('{')));
      assert.equal(details.event, 'startup.failed');
      assert.equal(details.stage, stage);
      assert.equal(details.kind, kind);
      assert.equal(details.code, code);
      assert.equal(error.stderr.includes(secret), false);
      assert.equal(error.stderr.includes('cascade.pem'), false);
      return true;
    });
  }
});
