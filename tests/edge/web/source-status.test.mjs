import assert from 'node:assert/strict';
import test from 'node:test';
import { readSource, watchSource } from '../../../apps/edge/web/src/player/source-status.ts';

test('源状态补查仅将管理认证失败识别为需要登录', async (context) => {
  const replies = [
    Response.json({ error: { code: 'AUTHENTICATION_REQUIRED' } }, { status: 401 }),
    Response.json({ error: { code: 'OTHER' } }, { status: 401 }),
    new Response('offline', { status: 401 }),
    new Response(null, { status: 404 }),
    Response.json({ enabled: true, status: { videoCodec: 'H.264', audioCodec: 'AAC' } }),
  ];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/streams/camera%2F1');
    assert.equal(options.cache, 'no-store');
    return replies.shift();
  });
  const signal = new AbortController().signal;
  const read = () => readSource('camera/1', signal);
  assert.equal(await read(), 'authentication-required');
  assert.equal(await read(), undefined);
  assert.equal(await read(), undefined);
  assert.deepEqual(await read(), { enabled: false });
  assert.deepEqual(await read(), { enabled: true, status: { videoCodec: 'H.264', audioCodec: 'AAC' } });
});

test('首个采样未发现音轨时补查，收到源音轨后更新而不重建播放', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const results = [{ audioCodec: null }, { audioCodec: 'AAC' }];
  const observed = [];
  let reads = 0;
  const stop = watchSource(async () => results[reads++], (status) => observed.push(status));
  context.after(stop);

  await Promise.resolve();
  assert.deepEqual(observed, [{ audioCodec: null }]);
  context.mock.timers.tick(4000);
  await Promise.resolve();
  assert.deepEqual(observed, [{ audioCodec: null }, { audioCodec: 'AAC' }]);
  stop();
  context.mock.timers.tick(12000);
  assert.equal(reads, 2);
});

test('停止源状态刷新会中止在途请求和丢弃迟到结果', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const observed = [];
  let requestSignal;
  let finish;
  const stop = watchSource((signal) => {
    requestSignal = signal;
    return new Promise((resolve) => { finish = resolve; });
  }, (status) => observed.push(status));

  stop();
  assert.equal(requestSignal.aborted, true);
  finish({ audioCodec: 'AAC' });
  await Promise.resolve();
  context.mock.timers.tick(4000);
  assert.deepEqual(observed, []);
});
