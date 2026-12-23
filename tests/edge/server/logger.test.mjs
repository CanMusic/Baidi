import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildApp } from '../../../apps/edge/server/dist/app.js';
import { Faults, diagnostic, loggerOptions, monitorRequests } from '../../../apps/edge/server/dist/core/logger.js';

const require = createRequire(new URL('../../../apps/edge/server/package.json', import.meta.url));
const Fastify = require('fastify');

test('故障按资源去重，五分钟边界汇总，原因改变立即上报，恢复后重新计时', () => {
  let now = 0;
  const faults = new Faults(() => now);
  assert.equal(faults.recover('A'), undefined);
  assert.deepEqual(faults.fail('A', 'timeout'), { retries: 0 });
  assert.deepEqual(faults.fail('B', 'timeout'), { retries: 0 });
  now = 299999;
  assert.equal(faults.fail('A', 'timeout'), undefined);
  now++;
  assert.deepEqual(faults.fail('A', 'timeout'), { retries: 2, durationMs: 300000 });
  assert.equal(faults.fail('A', 'timeout'), undefined);
  assert.deepEqual(faults.fail('A', 'offline'), { retries: 0 });
  now += 100;
  assert.deepEqual(faults.recover('A'), { retries: 0, durationMs: 300100 });
  assert.deepEqual(faults.fail('A', 'offline'), { retries: 0 });
  assert.deepEqual(faults.recover('B'), { retries: 0, durationMs: 300100 });
});

test('仅保留安全的错误码和堆栈位置，过滤异常正文与非法字段', () => {
  const error = Object.assign(new TypeError('rtsp://admin:private@cam'), { code: 'ECONNRESET' });
  const details = diagnostic(error);
  assert.equal(details.name, 'TypeError');
  assert.equal(details.code, 'ECONNRESET');
  assert.ok(details.stack.length);
  assert.doesNotMatch(JSON.stringify(details), /private|admin|rtsp:|Users/);
  assert.equal(diagnostic('private').code, 'INTERNAL_ERROR');
  assert.equal(diagnostic(new SyntaxError('private')).name, 'SyntaxError');
  assert.throws(() => loggerOptions('verbose'), /LOG_LEVEL/);
});

test('日志按等级过滤并脱敏，保留结构化事件和请求关联信息', async t => {
  const logs = [];
  const stream = { write: line => logs.push(JSON.parse(line)) };
  const app = Fastify({logger:{...loggerOptions('warn'),stream}});
  t.after(() => app.close());
  app.log.info('不应出现');
  const err = new Error('private');
  app.log.warn({ event:'push.failed', requestId:'req-1', token:'private', password:'private',
    headers:{ authorization:'private' }, nested:{session:'private'}, err, error:err }, '推流失败');
  assert.equal(logs.length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
  assert.equal(logs[0].message, '推流失败');
  assert.equal(logs[0].level, 'warn');
  assert.equal(logs[0].service, 'edge');
  assert.equal(logs[0].module, 'push');
  assert.equal(logs[0].event, 'push.failed');
  assert.equal(logs[0].requestId, 'req-1');
  app.log.error({operation:'db.read'}, '读取失败');
  assert.equal(logs[1].event, 'db.read');
});

test('忽略高频请求，记录配置变更、授权失败及慢请求的路由模板', async () => {
  const logs = [];
  let hook;
  /** 收集钩子实际写出的字段，便于验证脱敏和降噪。 */
  const capture = entry => logs.push(entry);
  monitorRequests({addHook(name, callback) { assert.equal(name, 'onResponse'); hook = callback; },
    log: { info: capture, warn: capture }});
  /** 模拟响应完成，路由参数和查询串不应进入日志。 */
  const send = (url, statusCode, elapsedTime, method = 'GET') =>
    hook({routeOptions:{url}, id:'1', method, url:'/private?token=private'}, {statusCode,elapsedTime});
  await send(undefined, 404, 1);
  await send('/api/health', 200, 2);
  await send('/api/integrations/apps/:id', 500, 3, 'DELETE');
  await send('/api/live/hls/:id/:file', 200, 6000);
  assert.equal(logs.length, 0);
  await send('/api/integrations/apps/:id', 204, 12, 'DELETE');
  await send('/api/live/token', 401, 20, 'POST');
  await send('/api/auth/password', 403, 12, 'POST');
  await send('/api/streams', 200, 5000);
  assert.deepEqual(logs.map(log => log.event), ['integrations.change', 'integrations.denied', 'auth.denied', 'http.slow']);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test('第三方接口按方法和路由汇总失败，恢复后重新首报，不记录凭据和分片', async t => {
  const logs = [];
  let now = 0;
  const app = Fastify({ logger: { ...loggerOptions('info'), stream: { write: line => logs.push(JSON.parse(line)) } },
    logController: new Fastify.LogController({ disableRequestLogging: true }) });
  t.after(() => app.close());
  monitorRequests(app, () => now);
  for (const url of ['/api/live/token', '/api/live/sessions', '/api/live/sessions/:id/keepalive',
    '/api/play/sessions', '/api/live/hls/:id/:file']) {
    // 通过实际响应钩子检查路由模板和序列化后的日志。
    app.route({ method: ['POST', 'DELETE'], url, handler: (request, reply) => reply.code(request.body.status).send() });
  }
  /** 发送带敏感字段的请求，验证日志只使用路由模板。 */
  const send = async (url, status, method = 'POST') => {
    const res = await app.inject({
      method, url: '/api/' + url + '?token=private', payload: { status }, headers: { authorization: 'Bearer private' },
    });
    assert.equal(res.statusCode, status);
  };
  await send('live/token', 401);
  await send('live/token', 503);
  await send('live/token', 200, 'DELETE');
  await send('live/sessions', 201);
  now = 299999;
  await send('live/token', 401);
  now++;
  await send('live/token', 401);
  await send('live/token', 400);
  await send('live/token', 400);
  await send('live/token', 200);
  await send('live/token', 200);
  await send('live/token', 401);
  await send('live/sessions', 401);
  await send('live/sessions/private/keepalive', 403);
  await send('live/sessions', 404);
  await send('play/sessions', 401);
  await send('live/hls/private/part', 403);
  assert.deepEqual(logs.map(log => [log.event, log.status, log.retries]), [
    ['integrations.denied', 401, 0], ['integrations.denied', 401, 2],
    ['integrations.denied', 400, 0], ['integrations.recovered', 200, 1],
    ['integrations.denied', 401, 0], ['integrations.denied', 401, 0],
    ['integrations.denied', 403, 0], ['integrations.failed', 404, 0],
  ]);
  assert.equal(logs[1].durationMs, 300000);
  assert.equal(logs[3].durationMs, 300000);
  assert.equal(logs[6].route, '/api/live/sessions/:id/keepalive');
  assert.ok(logs.every(log => log.requestId));
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test('直播源和创建会话拒绝无效令牌时分别告警，重复请求合并', async t => {
  const app = await buildApp({ databasePath: ':memory:', authSecret: Buffer.alloc(32), go2rtcUrl: 'http://127.0.0.1:1' });
  t.after(() => app.close());
  await app.ready();
  const logs = [];
  t.mock.method(app.log, 'warn', entry => logs.push(entry));
  for (const method of ['GET', 'POST']) {
    const url = method === 'GET' ? '/api/live/sources' : '/api/live/sessions';
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method, url, headers: { authorization: 'Bearer private' } });
      assert.equal(res.statusCode, 401);
    }
  }
  assert.deepEqual(logs.filter(item => item.event === 'integrations.denied').map(item => item.route),
    ['/api/live/sources', '/api/live/sessions']);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});
