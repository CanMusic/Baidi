import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../../server/dist/app.js';

const base = '/api/recordings';
const camera = { token: 'camera', name: '一号摄像头', rtspUrl: 'rtsp://camera/main' };

async function fixture(t, { inspectFile, ...limits } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'webrtsp-recordings-'));
  const streams = {};
  const workers = [];
  let now = new Date('2026-12-07T15:30:00Z');
  let freeBytes = 1000;
  const engine = createServer((request, reply) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/preload') return reply.end('{}');
    if (request.method === 'PUT') streams[url.searchParams.get('name')] = {};
    if (request.method === 'DELETE') delete streams[url.searchParams.get('src')];
    reply.setHeader('content-type', 'application/json');
    reply.end(JSON.stringify(streams));
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  let app;
  const media = {
    start({ url, directory, onProgress, segmentSeconds }) {
      let done;
      const finished = new Promise(resolve => { done = resolve; });
      const worker = { directory, url, onProgress, segmentSeconds, finished, stop: () => { worker.stopped = true; done(); }, drop: done };
      workers.push(worker);
      return worker;
    },
    async inspectFile(path) {
      if (inspectFile) return inspectFile(path);
      if (path.endsWith('000001.mp4')) return null;
      return path.endsWith('000004.mp4') ? 0.001 : 12.5;
    },
  };
  async function start() {
    app = await buildApp({
      databasePath: join(directory, 'app.db'),
      go2rtcUrl: 'http://127.0.0.1:' + engine.address().port,
      syncIntervalMs: 10,
      recordings: {
        directory: join(directory, 'recordings'), media, minFreeBytes: 50,
        now: () => now, freeBytes: () => freeBytes, retryMs: 10, intervalMs: 10, ...limits,
      },
    });
    await app.ready();
  }
  await start();
  t.after(async () => {
    await app.close();
    await new Promise(resolve => engine.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  async function call(method, url, payload, headers) {
    return app.inject({ method, url, payload, headers });
  }
  async function list(path) {
    const result = await call('GET', base + path);
    assert.equal(result.statusCode, 200, result.body);
    return result.json().items;
  }
  const sessions = () => list('/sessions');
  const create = (entry = camera) => call('POST', '/api/streams', entry);
  const record = (token = 'camera') => call('POST', base + '/sessions', { token });
  const stop = id => call('POST', base + '/sessions/' + id + '/stop');
  const savePlan = (overrides = {}) => call('POST', base + '/plans', { token: 'camera', name: '旧计划', enabled: true, days: [1], startTime: '23:00', endTime: '01:00', ...overrides });
  const rolling = (enabled = true, tokens = ['camera']) => call('PUT', base + '/rolling', { tokens, enabled });
  const remove = async (token = 'camera') => {
    const path = '/api/streams/' + token;
    const { confirmation } = (await call('GET', path + '/deletion')).json();
    return call('DELETE', path, { confirmation });
  };
  return {
    directory, call, list, create, record, stop, sessions, rolling, remove, workers, streams,
    time(value) { now = new Date(value); },
    disk(value) { freeBytes = value; },
    async restart() { await app.close(); await start(); },
  };
}

function attemptRecords(directory) {
  const db = new DatabaseSync(join(directory, 'app.db'));
  try {
    return db.prepare("SELECT body FROM recording_records WHERE kind = 'attempt'").all()
      .map(row => JSON.parse(row.body));
  } finally { db.close(); }
}

async function until(check, timeout = 3500) {
  const limit = performance.now() + timeout;
  while (performance.now() < limit) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('状态未在限定时间内出现');
}

test('同源并发开始只建立一路手动录像，结束后可再次开始', async t => {
  const f = await fixture(t);
  await f.create();
  await f.create({ ...camera, token: 'other' });
  const attempts = await Promise.all([f.record(), f.record(), f.record()]);
  assert.deepEqual(attempts.map(result => result.statusCode).sort(), [201, 409, 409]);
  const manual = attempts.find(result => result.statusCode === 201).json();
  for (const result of attempts.filter(result => result.statusCode === 409)) {
    assert.equal(result.json().error.code, 'MANUAL_RECORDING_EXISTS');
  }
  assert.equal((await f.call('GET', '/api/streams')).json().items.find(item => item.token === 'camera').manualRecordingId, manual.id);
  assert.equal((await f.record('other')).statusCode, 201);
  assert.equal((await f.stop(manual.id)).statusCode, 204);
  assert.equal((await f.call('GET', '/api/streams/camera')).json().manualRecordingId, null);
  const next = await f.record();
  assert.equal(next.statusCode, 201);
  assert.notEqual(next.json().id, manual.id);
  assert.equal((await f.stop('missing')).statusCode, 404);
});

test('一路录像进度写入失败后可在下次进度恢复，其他路照常工作', async t => {
  const f = await fixture(t);
  await f.create();
  await f.create({ ...camera, token: 'other' });
  assert.equal((await f.record()).statusCode, 201);
  assert.equal((await f.record('other')).statusCode, 201);
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER reject_progress BEFORE INSERT ON recording_records
    WHEN NEW.kind = 'session' AND NEW.body->>'$.token' = 'camera' AND NEW.body->>'$.status' = 'recording'
    BEGIN SELECT RAISE(FAIL, '进度暂时不可写'); END`);
  const [first, second] = f.workers;
  first.onProgress();
  first.onProgress();
  second.onProgress();
  const state = async token => (await f.sessions()).find(session => session.token === token).status;
  assert.equal(await state('camera'), 'starting');
  assert.equal(await state('other'), 'recording');
  db.exec('DROP TRIGGER reject_progress');
  first.onProgress();
  assert.equal(await state('camera'), 'recording');
  assert.equal(first.stopped, undefined);
});

test('手动和滚动录像保存后返回成功并在下一轮恢复调度，写入失败仍返回错误', async t => {
  const f = await fixture(t);
  await f.create();
  await f.create({ ...camera, token: 'other' });
  const other = (await f.record('other')).json();
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER reject_schedule BEFORE INSERT ON recording_records
    WHEN NEW.kind = 'session' AND NEW.body->>'$.token' = 'camera' AND NEW.body->>'$.status' <> 'waiting'
    BEGIN SELECT RAISE(FAIL, '调度状态暂时不可写'); END`);
  const accepted = await f.record();
  assert.equal(accepted.statusCode, 201, accepted.body);
  const session = accepted.json();
  assert.equal(session.status, 'waiting');
  assert.equal((await f.record()).json().error.code, 'MANUAL_RECORDING_EXISTS');
  assert.equal((await f.stop(other.id)).statusCode, 204);
  assert.deepEqual((await f.sessions()).map(({ id }) => id), [session.id]);

  const rolling = await f.rolling();
  assert.equal(rolling.statusCode, 200, rolling.body);
  assert.equal((await f.sessions()).filter(item => item.kind === 'rolling').length, 1);
  assert.equal((await f.rolling(false)).statusCode, 200);
  db.exec(`CREATE TRIGGER reject_rolling BEFORE UPDATE OF rollingEnabled ON streams
    BEGIN SELECT RAISE(FAIL, '录像开关不可写'); END`);
  assert.equal((await f.rolling()).statusCode, 500);
  assert.equal((await f.sessions()).filter(item => item.kind === 'rolling').length, 0);
  db.exec('DROP TRIGGER reject_schedule');
  await until(() => f.workers.length > 1);
  const worker = f.workers.at(-1);
  worker.onProgress();
  assert.deepEqual((await f.sessions()).map(({ id, status }) => [id, status]), [[session.id, 'recording']]);
});

test('滚动与手动录像并行，使用同一上游并独立分段和启停', async t => {
  const f = await fixture(t, { perSourceLimit: 2, totalLimit: 2 });
  await f.create();
  await f.create({ ...camera, token: 'other' });
  await f.rolling();
  f.workers[0].onProgress();
  const [planned] = await f.sessions();
  assert.equal(planned.kind, 'rolling');
  assert.equal(f.workers[0].segmentSeconds, 1800);
  assert.equal(f.workers[1], undefined);
  assert.equal((await f.call('GET', '/api/streams/camera')).json().manualRecordingId, null);
  const response = await f.record();
  assert.equal(response.statusCode, 201);
  const manual = response.json();
  assert.equal(manual.kind, 'manual');
  assert.equal(f.workers[0].url, f.workers[1].url);
  assert.notEqual(f.workers[0].directory, f.workers[1].directory);
  const full = await f.record('other');
  assert.equal(full.statusCode, 409);
  assert.equal(full.json().error.code, 'RECORDING_CAPACITY');
  assert.equal((await f.stop(manual.id)).statusCode, 204);
  assert.deepEqual((await f.sessions()).map(item => item.id), [planned.id]);
  assert.equal(f.workers[0].stopped, undefined);
  assert.equal(f.workers[1].stopped, true);
});

test('升级停止旧计划并将旧尾段归入历史录像，第二次启动仍不调度计划', async t => {
  const f = await fixture(t);
  await f.create();
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  const attemptId = 'old-scheduled-attempt';
  const directory = join(f.directory, 'recordings', attemptId);
  await mkdir(directory);
  await writeFile(join(directory, '000000.mp4'), '历史视频');
  const save = db.prepare('INSERT INTO recording_records VALUES (?, ?, ?)');
  save.run('plan', 'old-plan', JSON.stringify({ id: 'old-plan', token: 'camera', enabled: true, days: [1], startTime: '23:00', endTime: '01:00' }));
  save.run('session', 'old-session', JSON.stringify({ id: 'old-session', token: 'camera', kind: 'scheduled', planId: 'old-plan', status: 'recording' }));
  save.run('attempt', attemptId, JSON.stringify({ id: attemptId, token: 'camera', sourceName: '一号摄像头', sessionId: 'old-session' }));
  db.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.restart();
    assert.deepEqual(await f.sessions(), []);
    assert.equal(f.workers.length, 0);
    assert.deepEqual((await f.list('/files?history=true')).map(item => [item.id, item.kind]), [[attemptId + '-000000', 'scheduled']]);
    assert.equal((await f.call('GET', base + '/plans')).statusCode, 404);
  }
});

test('滚动录像等待单路名额，重启保留开关并可从会话独立停录', async t => {
  const f = await fixture(t, { perSourceLimit: 1 });
  await f.create();
  const { id: manual } = (await f.record()).json();
  assert.equal((await f.rolling()).statusCode, 200);
  assert.equal((await f.sessions()).find(item => item.kind === 'rolling').status, 'waiting');
  await f.stop(manual);
  await until(() => f.workers.length === 2);
  const { id } = (await f.sessions())[0];
  await f.restart();
  assert.equal((await f.sessions())[0].id, id);
  assert.equal((await f.stop(id)).statusCode, 204);
  assert.equal((await f.call('GET', '/api/streams/camera')).json().rollingEnabled, false);
  await f.restart();
  assert.deepEqual(await f.sessions(), []);
});

test('自动清理先按结束时间淘汰过期滚动录像，磁盘不足时清理最早可用片段', async t => {
  let free = 1000;
  const f = await fixture(t, { freeBytes: async () => free });
  await f.create();
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  const save = db.prepare('INSERT INTO recording_records VALUES (?, ?, ?)');
  for (const [id, kind, linked, endedAt] of [
    ['expired', 'rolling', true, '2026-12-06T15:30:00.000Z'],
    ['oldest', 'rolling', true, '2026-12-06T16:00:00.000Z'],
    ['latest', 'rolling', true, '2026-12-07T10:00:00.000Z'],
    ['manual', 'manual', true, '2026-12-05T02:00:00.000Z'],
    ['history', 'scheduled', false, '2026-12-05T02:00:00.000Z'],
  ]) {
    const path = join(f.directory, 'recordings', id);
    await mkdir(path);
    await writeFile(join(path, 'segment-000000.mp4'), '录像');
    const file = { id, token: 'camera', kind, linked, attemptId: id, basename: 'segment-000000.mp4',
      sourceName: '一号摄像头', name: id, createdAt: new Date(Date.parse(endedAt) - 1000).toISOString(),
      endedAt, durationSeconds: 1, sizeBytes: 6 };
    save.run('file', id, JSON.stringify(file));
  }
  db.close();
  await until(async () => !(await f.list('/files')).some(item => item.id === 'expired'));
  assert.deepEqual(new Set((await f.list('/files')).map(item => item.id)), new Set(['oldest', 'latest', 'manual', 'history']));
  const absent = path => stat(join(f.directory, 'recordings', path)).then(() => false, () => true);
  free = 0;
  await f.rolling();
  await until(async () => (await f.sessions())[0]?.status === 'paused');
  assert.equal(await absent('oldest'), true);
  assert.equal(await absent('latest'), true);
  assert.deepEqual(new Set((await f.list('/files')).map(item => item.id)), new Set(['manual', 'history']));
  free = 1000;
  await until(() => f.workers.length === 1);
});

test('探测暂时失败时保留已停止的有效片段和待索引记录，重启后可重试', async t => {
  let unavailable = true;
  let probes = 0;
  const f = await fixture(t, { async inspectFile(path) {
    probes++;
    if (path.endsWith('000001.mp4')) return null;
    return unavailable ? 'unavailable' : 12.5;
  } });
  await f.create();
  const session = (await f.record()).json();
  const pending = join(f.workers[0].directory, 'segment-000000.mp4');
  const invalid = join(f.workers[0].directory, 'segment-000001.mp4');
  await writeFile(pending, '有效媒体');
  await writeFile(invalid, '损坏媒体');
  assert.equal((await f.stop(session.id)).statusCode, 204);
  assert.deepEqual(await f.list('/files'), []);
  assert.equal(await readFile(pending, 'utf8'), '有效媒体');
  assert.equal(attemptRecords(f.directory)[0].interrupted, false);
  const beforeRestart = probes;
  await f.restart();
  assert.ok(probes > beforeRestart);
  assert.equal(await readFile(pending, 'utf8'), '有效媒体');
  assert.equal(attemptRecords(f.directory).length, 1);
  unavailable = false;
  await until(() => attemptRecords(f.directory).length === 0);
  const [file] = await f.list('/files');
  assert.equal(file.durationSeconds, 12.5);
  assert.equal(await readFile(pending, 'utf8'), '有效媒体');
  await assert.rejects(stat(invalid), { code: 'ENOENT' });
});

test('前一轮有效片段暂时无法探测时继续录制，恢复后为首段补齐缺口', async t => {
  let unavailable = true;
  let first;
  const f = await fixture(t, { async inspectFile(path) {
    if (path === first) return unavailable ? 'unavailable' : 0.001;
    return 12.5;
  } });
  await f.create();
  const session = (await f.record()).json();
  first = join(f.workers[0].directory, 'segment-000000.mp4');
  await writeFile(first, '中断前的有效分段');
  const startedAt = new Date((await stat(first)).birthtime.getTime() + 1).toISOString();
  f.workers[0].drop();
  await until(() => f.workers.length === 2);
  const resumed = join(f.workers[1].directory, 'segment-000002.mp4');
  await writeFile(resumed, '恢复后的有效分段');
  await writeFile(join(f.workers[1].directory, 'segment-000003.mp4'), '恢复后的第二段');
  const endedAt = (await stat(resumed)).birthtime.toISOString();
  assert.equal((await f.stop(session.id)).statusCode, 204);
  assert.equal(attemptRecords(f.directory).length, 2);
  assert.deepEqual(await f.list('/files'), []);
  unavailable = false;
  await until(() => attemptRecords(f.directory).length === 0);
  const files = await f.list('/files');
  assert.equal(files.length, 3);
  assert.deepEqual(files.filter(file => file.gapBefore).map(file => [file.id.slice(-6), file.gapBefore]), [
    ['000002', { startedAt, endedAt }],
  ]);
});

test('一路目录读取失败时其他路仍停止并释放路数，恢复后索引保留片段', async t => {
  const f = await fixture(t, { totalLimit: 2 });
  await f.create();
  await f.create({ ...camera, token: 'other' });
  await f.create({ ...camera, token: 'third' });
  const manual = (await f.record()).json();
  await f.record('other');
  await f.rolling(true, ['third']);
  const [broken, healthy] = f.workers;
  const backup = broken.directory + '.saved';
  await writeFile(join(broken.directory, 'segment-000000.mp4'), '保留的分段');
  await rename(broken.directory, backup);
  await writeFile(broken.directory, '目录暂时无法访问');
  await writeFile(join(healthy.directory, 'segment-000000.mp4'), '正常分段');
  const stop = await f.stop(manual.id);
  assert.equal(stop.statusCode, 204, stop.body);
  assert.equal(broken.stopped, true);
  assert.equal(f.workers.length, 3);
  assert.equal((await f.sessions()).find(item => item.token === 'third').status, 'starting');
  f.disk(10);
  await until(() => healthy.stopped && f.workers[2].stopped);
  await until(async () => (await f.list('/files')).some(file => file.token === 'other'));
  assert.equal((await f.list('/files')).some(file => file.token === 'camera'), false);
  assert.equal(attemptRecords(f.directory).filter(attempt => attempt.token === 'camera').length, 1);
  await rm(broken.directory);
  await rename(backup, broken.directory);
  await until(async () => (await f.list('/files')).some(file => file.token === 'camera'));
});

test('同时停止两路时单路索引写入失败可重试，另一路仍能完成', async t => {
  const f = await fixture(t);
  await f.create();
  await f.create({ ...camera, token: 'other' });
  await f.record();
  await f.record('other');
  const [first, second] = f.workers;
  const pending = join(first.directory, 'segment-000000.mp4');
  await writeFile(pending, '待重试的有效片段');
  await writeFile(join(second.directory, 'segment-000000.mp4'), '正常片段');
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  try {
    db.exec(`CREATE TRIGGER fail_index BEFORE INSERT ON recording_records
      WHEN NEW.kind = 'file' AND json_extract(NEW.body, '$.token') = 'camera'
      BEGIN SELECT RAISE(ABORT, '写入失败'); END`);
    f.disk(10);
    await until(async () => (await f.list('/files')).length > 0);
    assert.ok(first.stopped && second.stopped);
    assert.deepEqual((await f.list('/files')).map(file => file.token), ['other']);
    assert.equal(await readFile(pending, 'utf8'), '待重试的有效片段');
    assert.deepEqual(attemptRecords(f.directory).map(attempt => attempt.token), ['camera']);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_index');
    db.close();
  }
  await until(async () => (await f.list('/files')).length === 2);
  await until(() => attemptRecords(f.directory).length === 0);
});

test('断流、重启及释放磁盘后恢复有效手动会话', async t => {
  const f = await fixture(t);
  await f.create();
  const session = (await f.record()).json();
  f.workers[0].onProgress();
  assert.equal((await f.sessions())[0].status, 'recording');
  assert.equal((await f.call('GET', '/api/system/status')).json().recordingCount, 1);
  f.workers[0].drop();
  await until(() => f.workers.length === 2);
  f.disk(10);
  await until(async () => (await f.sessions())[0].status === 'paused');
  assert.ok(f.workers[1].stopped);
  assert.equal((await f.record()).json().error.code, 'MANUAL_RECORDING_EXISTS');
  f.disk(1000);
  await until(() => f.workers.length === 3);
  await f.restart();
  assert.equal((await f.sessions())[0].id, session.id);
  assert.equal(f.workers.length, 4);
});

test('断流后跨多次失败重试仍只给首个有效续录片段标注缺口', async t => {
  const f = await fixture(t);
  await f.create();
  const session = (await f.record()).json();
  const previous = join(f.workers[0].directory, 'segment-000004.mp4');
  await writeFile(previous, '中断前分段');
  const previousStart = (await stat(previous)).birthtime.toISOString();
  f.workers[0].onProgress();
  f.workers[0].drop();
  await until(() => f.workers.length === 2);
  f.workers[1].drop();
  await until(() => f.workers.length === 3);
  const recovered = join(f.workers[2].directory, 'segment-000002.mp4');
  await writeFile(join(f.workers[2].directory, 'segment-000001.mp4'), '无效分段');
  await writeFile(recovered, '续录首段');
  await writeFile(join(f.workers[2].directory, 'segment-000003.mp4'), '续录次段');
  const recoveredStart = (await stat(recovered)).birthtime.toISOString();
  f.workers[2].onProgress();
  await f.stop(session.id);
  const files = await f.list('/files');
  assert.equal(files.length, 3);
  const resumed = files.find(file => file.id.endsWith('-segment-000002'));
  assert.notEqual(files.find(file => file.createdAt === previousStart).id.slice(0, 36), resumed.id.slice(0, 36));
  assert.deepEqual(resumed.gapBefore, {
    startedAt: new Date(Date.parse(previousStart) + 1).toISOString(),
    endedAt: recoveredStart,
  });
  assert.equal(files.filter(file => file.gapBefore).length, 1);
});

test('录制已出帧但媒体进程未退出时，持续无视频也开始新一轮录制', async t => {
  const f = await fixture(t);
  await f.create();
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const session = (await f.record()).json();
  const [worker] = f.workers;
  worker.onProgress();
  clock.mock.mockImplementation(() => now + 9000);
  await until(async () => (await f.sessions())[0].status === 'retrying', 300);
  assert.equal(worker.stopped, true);
  clock.mock.mockImplementation(() => now + 9020);
  await until(() => f.workers.length === 2);
  assert.equal((await f.sessions())[0].id, session.id);
});

test('源地址变更续录，禁用结束手动并暂停滚动，删除源清理会话', async t => {
  const f = await fixture(t);
  await f.create();
  await f.record();
  await f.rolling();
  assert.equal(f.workers.length, 2);
  await f.call('PUT', '/api/streams/camera', { transport: 'udp' });
  await until(() => f.workers.length === 4);
  assert.notEqual(f.workers[0].url, f.workers[2].url);
  await f.call('PUT', '/api/streams/camera', { enabled: false });
  assert.deepEqual(await f.sessions(), []);
  assert.equal((await f.call('GET', '/api/streams/camera')).json().rollingEnabled, true);
  assert.equal((await f.record()).statusCode, 403);
  await f.call('PUT', '/api/streams/camera', { enabled: true });
  await until(() => f.workers.length === 5);
  assert.equal((await f.remove()).statusCode, 204);
  assert.deepEqual(await f.sessions(), []);
});

test('已完成文件可筛选、改名、按字节回放、下载和删除', async t => {
  const f = await fixture(t);
  await f.create();
  const session = (await f.record()).json();
  const directory = f.workers[0].directory;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, '000000.mp4'), '0123456789');
  await writeFile(join(directory, '000001.mp4'), '损坏的片段');
  await until(async () => (await f.list('/files')).length === 1);
  await f.stop(session.id);
  const files = await f.list('/files?q=一号&token=camera&page=1&pageSize=1');
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file.sourceName, '一号摄像头');
  assert.equal(file.kind, 'manual');
  assert.equal(file.durationSeconds, 12.5);
  assert.equal(file.sizeBytes, 10);
  const path = base + '/files/' + file.id;
  assert.equal((await f.call('PATCH', path, { name: '无效\uD800名称' })).statusCode, 400);
  assert.equal((await f.call('PATCH', path, { name: '早班录像' })).json().name, '早班录像');
  assert.equal((await f.list('/files?q=早班')).length, 1);
  assert.equal((await f.list('/files?token=other')).length, 0);
  const range = await f.call('GET', path + '/content', undefined, { range: 'bytes=2-4' });
  assert.equal(range.statusCode, 206);
  assert.equal(range.headers['content-range'], 'bytes 2-4/10');
  assert.equal(range.body, '234');
  assert.equal((await f.call('GET', path + '/content', undefined, { range: 'bytes=-3' })).body, '789');
  assert.equal((await f.call('GET', path + '/content', undefined, { range: 'bytes=12-' })).statusCode, 416);
  const download = await f.call('GET', path + '/content?download=true');
  assert.equal(decodeURIComponent(download.headers['content-disposition'].split("UTF-8''")[1]), '早班录像.mp4');
  assert.equal(download.body, '0123456789');
  const head = await f.call('HEAD', path + '/content');
  assert.equal(head.headers['content-length'], '10');
  assert.equal(head.body, '');
  assert.equal((await f.call('DELETE', path)).statusCode, 204);
  assert.deepEqual(await f.list('/files'), []);
  assert.equal((await f.call('GET', path + '/content')).statusCode, 404);
});

test('包含孤立代理项的历史录像仍支持下载和范围 HEAD', async t => {
  const f = await fixture(t);
  await f.create();
  const session = (await f.record()).json();
  await writeFile(join(f.workers[0].directory, '000000.mp4'), '0123456789');
  await f.stop(session.id);
  const [file] = await f.list('/files');
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  try {
    const record = JSON.parse(db.prepare('SELECT body FROM recording_records WHERE kind = ? AND id = ?').get('file', file.id).body);
    const body = JSON.stringify({ ...record, name: '旧\uD800录像' });
    db.prepare('UPDATE recording_records SET body = ? WHERE kind = ? AND id = ?').run(body, 'file', file.id);
  } finally { db.close(); }
  const path = base + '/files/' + file.id + '/content?download=true';
  for (const method of ['GET', 'HEAD']) {
    const response = await f.call(method, path, undefined, { range: 'bytes=2-4' });
    assert.equal(response.statusCode, 206, response.body);
    assert.equal(response.headers['content-range'], 'bytes 2-4/10');
    assert.equal(response.headers['content-length'], '3');
    assert.equal(decodeURIComponent(response.headers['content-disposition'].split("UTF-8''")[1]), '旧�录像.mp4');
    assert.equal(response.body, method === 'GET' ? '234' : '');
  }
});

test('录像按来源、时间交集和文件类型查询后分页', async t => {
  const f = await fixture(t);
  await f.create();
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  try {
    const save = db.prepare("INSERT INTO recording_records VALUES ('file', ?, ?)");
    for (const record of [
      { id: 'before', kind: 'scheduled', createdAt: '2026-01-02T02:59:59.999Z' },
      { id: 'from', kind: 'scheduled', createdAt: '2026-01-02T03:00:00.000Z' },
      { id: 'next', kind: 'scheduled', createdAt: '2026-01-02T03:04:59.999Z' },
      { id: 'to', kind: 'scheduled', createdAt: '2026-01-02T03:05:00.000Z' },
      { id: 'manual', kind: 'manual', createdAt: '2026-01-02T03:02:00.000Z' },
      { id: 'legacy', createdAt: '2026-01-02T03:03:00.000Z' },
    ]) save.run(record.id, JSON.stringify({ ...record, token: 'camera', name: '跨日测试', sourceName: '一号摄像头', durationSeconds: 1 }));
  } finally { db.close(); }
  const time = 'from=2026-01-02T11%3A00%3A00%2B08%3A00&to=2026-01-02T03%3A05%3A00Z';
  const filtered = await f.call('GET', base + '/files?kind=scheduled&token=camera&q=跨日&pageSize=1&page=2&' + time);
  assert.equal(filtered.statusCode, 200, filtered.body);
  assert.equal(filtered.json().total, 3);
  assert.deepEqual(filtered.json().items.map(item => item.id), ['from']);
  assert.deepEqual((await f.list('/files?token=camera&' + time)).map(item => [item.id, item.kind]), [
    ['next', 'scheduled'], ['legacy', null], ['manual', 'manual'], ['from', 'scheduled'], ['before', 'scheduled'],
  ]);
  assert.deepEqual((await f.list('/files?kind=manual&q=跨日&to=2026-01-02T03:05:00Z')).map(item => item.id), ['manual']);
  assert.deepEqual((await f.list('/files?kind=scheduled&q=跨日&from=2026-01-02T03:05:00Z')).map(item => item.id), ['to', 'next']);
  for (const filter of ['kind=other', 'from=bad', 'from=2026-02-30T00:00:00Z', 'to=2026-01-02T00:00:00', 'from=2026-01-02T04:00:00Z&to=2026-01-02T03:00:00Z']) {
    assert.equal((await f.call('GET', base + '/files?' + filter)).statusCode, 400, filter);
  }
});

test('升级后用尚存的会话识别旧录像片段的来源', async t => {
  const f = await fixture(t);
  await f.create();
  const { id: sessionId } = (await f.record()).json();
  const attempt = { id: 'old-attempt', token: 'camera', sourceName: '一号摄像头', sessionId };
  const directory = join(f.directory, 'recordings', attempt.id);
  await mkdir(directory);
  await writeFile(join(directory, '000000.mp4'), '已索引的分段');
  await writeFile(join(directory, '000002.mp4'), '恢复时索引的分段');
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  try {
    const save = db.prepare('INSERT INTO recording_records VALUES (?, ?, ?)');
    save.run('attempt', attempt.id, JSON.stringify(attempt));
    const id = attempt.id + '-000000';
    save.run('file', id, JSON.stringify({ id, attemptId: attempt.id, basename: '000000.mp4', token: attempt.token,
      name: '旧文件', sourceName: attempt.sourceName, createdAt: '2026-01-01T00:00:00.000Z' }));
  } finally { db.close(); }
  await f.restart();
  assert.deepEqual((await f.list('/files?kind=manual')).map(item => item.id).sort(), ['old-attempt-000000', 'old-attempt-000002']);
});

test('录制拉流增加活跃视频源，观看人数只计算网页播放消费者', async t => {
  const f = await fixture(t);
  await f.create();
  const key = Object.keys(f.streams)[0];
  f.streams[key] = { producers: [{ id: 1, bytes_recv: 500 }], consumers: [{ format_name: 'rtsp' }] };
  await until(async () => (await f.call('GET', '/api/system/status')).json().activeStreams === 1);
  assert.equal((await f.call('GET', '/api/system/status')).json().clients, 0);
  f.streams[key].consumers.push({ format_name: 'mse/fmp4' }, { format_name: 'webrtc' });
  await until(async () => (await f.call('GET', '/api/system/status')).json().clients === 2);
});

test('录像管理路由支持直接访问，校验不存在的资源和不合法的输入', async t => {
  const webDist = await mkdtemp(join(tmpdir(), 'webrtsp-web-'));
  t.after(() => rm(webDist, { recursive: true, force: true }));
  await writeFile(join(webDist, 'index.html'), '<html>Baidi</html>');
  const app = await buildApp({ databasePath: ':memory:', go2rtcUrl: 'http://127.0.0.1:1', webDist });
  await app.ready();
  t.after(() => app.close());
  for (const url of ['/dashboard', '/recordings', '/recordings/files', '/settings']) {
    assert.equal((await app.inject(url)).body, '<html>Baidi</html>');
  }
  assert.equal((await app.inject({ method: 'POST', url: base + '/sessions', payload: { token: 'missing' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: base + '/plans', payload: { name: '缺少时间' } })).statusCode, 404);
  assert.equal((await app.inject(base + '/files?pageSize=101')).statusCode, 400);
});

test('视频源在分页前按启用、拉流及录像状态筛选', async t => {
  const f = await fixture(t);
  await f.create();
  await f.create({ ...camera, token: 'disabled', enabled: false });
  await f.create({ ...camera, token: 'idle' });
  await f.record();
  const pending = await f.call('GET', '/api/streams?recordingState=pending');
  assert.deepEqual(pending.json().items.map(item => item.token), ['camera']);
  const inactive = await f.call('GET', '/api/streams?state=not-pulling&recordingState=not-recording&pageSize=1');
  assert.equal(inactive.statusCode, 200);
  assert.equal(inactive.json().total, 3);
  assert.equal(inactive.json().items.length, 1);
  f.workers[0].onProgress();
  const response = await f.call('GET', '/api/streams?q=一号&enabled=true&recordingState=recording&pageSize=1');
  assert.equal(response.statusCode, 200, response.body);
  const recorded = response.json();
  assert.equal(recorded.total, 1);
  assert.equal(recorded.items[0].token, 'camera');
  assert.equal(recorded.items[0].recordingState, 'recording');
  const disabled = (await f.call('GET', '/api/streams?enabled=false&state=disabled&recordingState=idle')).json();
  assert.deepEqual(disabled.items.map(item => item.token), ['disabled']);
  assert.equal((await f.call('GET', '/api/streams?recordingState=bad')).statusCode, 400);
});

test('系统设置独立返回默认值，保存后立即生效并在重启后保留', async t => {
  const f = await fixture(t, { perSourceLimit: 3 });
  const before = (await f.call('GET', '/api/settings')).json();
  assert.equal(before.defaults.perSourceLimit, 4);
  assert.equal(before.values.perSourceLimit, 3);
  assert.equal((await f.call('PATCH', '/api/settings', { timeZone: 'invalid', totalLimit: 2 })).statusCode, 400);
  assert.equal((await f.call('GET', '/api/settings')).json().values.totalLimit, 0);
  for (const body of [{ publicUrl: 'https://host/path' }, { minFreeBytes: -1 }, { timeZone: 9 }, { unexpected: true }]) {
    assert.equal((await f.call('PATCH', '/api/settings', body)).statusCode, 400);
  }
  const updated = await f.call('PATCH', '/api/settings', { publicUrl: 'https://video.example', timeZone: 'UTC', totalLimit: 1, segmentSeconds: 15 });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal((await f.call('GET', '/api/system/status')).json().publicUrl, 'https://video.example');
  assert.equal((await f.call('GET', '/api/recordings/files?date=2026-12-07')).json().timeZone, 'UTC');
  await f.create();
  assert.equal((await f.record()).statusCode, 201);
  assert.equal((await f.record()).statusCode, 409);
  await f.restart();
  assert.deepEqual((await f.call('GET', '/api/settings')).json(), updated.json());
  const reset = await f.call('POST', '/api/settings/reset');
  assert.deepEqual(reset.json().values, reset.json().defaults);
  await f.restart();
  assert.deepEqual((await f.call('GET', '/api/settings')).json().values, reset.json().defaults);
});

test('批量启停滚动录像先验证全部视频源并在写入失败时回滚', async t => {
  const f = await fixture(t);
  await f.create();
  await f.create({ ...camera, token: 'other' });
  for (const tokens of [[], ['camera', 'invalid/token'], 'camera']) {
    assert.equal((await f.rolling(true, tokens)).statusCode, 400);
  }
  assert.equal((await f.rolling(true, ['camera', 'missing'])).statusCode, 404);
  assert.deepEqual(await f.sessions(), []);
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  try {
    db.exec(`CREATE TRIGGER fail_batch BEFORE UPDATE OF rollingEnabled ON streams WHEN NEW.token = 'other'
      BEGIN SELECT RAISE(ABORT, '保存失败'); END`);
    assert.equal((await f.rolling(true, ['camera', 'other'])).statusCode, 500);
    assert.deepEqual(await f.sessions(), []);
  } finally {
    db.exec('DROP TRIGGER fail_batch');
    db.close();
  }
  const result = await f.rolling(true, ['camera', 'other', 'camera']);
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json().items, ['camera', 'other']);
  assert.equal((await f.sessions()).length, 2);
  assert.equal((await f.rolling(false, ['camera', 'other'])).statusCode, 200);
  assert.deepEqual(await f.sessions(), []);
});

test('删除源仅清理新版录像和未索引尾段，故障后恢复并拒绝旧确认', async t => {
  const f = await fixture(t);
  await f.create();
  const path = '/api/streams/camera';
  const db = new DatabaseSync(join(f.directory, 'app.db'));
  const legacy = { id: 'legacy', attemptId: 'legacy', basename: '000000.mp4', token: 'camera',
    createdAt: '2026-01-01T00:00:00.000Z', durationSeconds: 2, sizeBytes: 6, name: '旧录像', sourceName: '旧源' };
  db.prepare("INSERT INTO recording_records VALUES ('file','legacy',?)").run(JSON.stringify(legacy));
  await mkdir(join(f.directory, 'recordings', 'legacy'));
  await writeFile(join(f.directory, 'recordings', 'legacy', '000000.mp4'), 'legacy');
  await f.rolling();
  await f.record();
  for (const worker of f.workers) await writeFile(join(worker.directory, '000000.mp4'), 'new');
  const preview = await f.call('GET', path + '/deletion');
  assert.equal(preview.statusCode, 200);
  const { confirmation, count } = preview.json();
  assert.equal(count, 0);
  assert.equal((await f.call('DELETE', path)).statusCode, 409);
  assert.equal((await f.sessions()).length, 2);
  db.exec(`CREATE TRIGGER fail_clear BEFORE DELETE ON recording_records WHEN OLD.kind='attempt'
    BEGIN SELECT RAISE(ABORT, '清理失败'); END`);
  assert.equal((await f.call('DELETE', path, { confirmation })).statusCode, 500);
  assert.equal((await f.call('GET', path)).json().deleting, true);
  assert.equal((await f.create()).statusCode, 409);
  db.exec('DROP TRIGGER fail_clear');
  db.close();
  await f.restart();
  assert.equal((await f.call('GET', path)).statusCode, 404);
  assert.equal((await f.call('GET', base + '/files/legacy/content')).body, 'legacy');
  assert.equal((await f.create()).statusCode, 201);
  assert.equal((await f.call('DELETE', path, { confirmation })).statusCode, 409);
  assert.equal((await f.call('GET', path)).statusCode, 200);
});
