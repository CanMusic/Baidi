import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { supervise } from '../../../edge/deploy/run.mjs';

/** 用真实子进程模拟引擎与管理服务的信号响应。 */
function service(name, events) {
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => {
      process.stdout.write('stopped', () => process.exit(0));
    });
    process.stdout.write('started');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.on('data', chunk => events.push(name + ':' + chunk));
  return child;
}

/** 等待异步进程完成状态切换。 */
async function until(predicate) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('等待进程状态超时');
}

/** 在临时端口提供可控的引擎健康检查。 */
async function healthServer(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/api`;
}

test('流媒体引擎就绪后启动管理进程，流媒体进程退出时独立恢复', { timeout: 8000 }, async t => {
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(JSON.parse(line)));
  const events = [];
  const signal = new AbortController();
  let ready = false;
  const engineUrl = await healthServer(t, (_request, response) => {
    response.writeHead(ready ? 200 : 503).end();
  });
  const children = [];
  const running = supervise({
    startEngine: () => {
      const child = service('engine' + (children.length + 1), events);
      children.push(child);
      return child;
    },
    startApp: () => service('app', events),
    engineUrl,
    signal: signal.signal,
  });
  t.after(() => signal.abort());
  await until(() => events.includes('engine1:started'));
  assert.deepEqual(events, ['engine1:started']);
  ready = true;
  await until(() => events.includes('app:started'));
  children[0].kill('SIGTERM');
  await until(() => events.includes('engine2:started'));
  await until(() => logs.some(item => item.event === 'process.engine.recovered'));
  assert.deepEqual(logs.map(item => item.event), ['process.engine.exited', 'process.engine.recovered']);
  assert.ok(logs[1].durationMs >= 1000);
  signal.abort();
  assert.equal(await running, 0);
  assert.deepEqual(events, ['engine1:started', 'app:started', 'engine1:stopped', 'engine2:started', 'app:stopped', 'engine2:stopped']);
});

test('流媒体引擎在首次就绪前退出时启动器报告失败', { timeout: 5000 }, async t => {
  const engineUrl = await healthServer(t, (_request, response) => response.writeHead(503).end());
  const exitCode = await supervise({
    startEngine: () => spawn(process.execPath, ['-e', 'process.exit(2)']),
    startApp: () => assert.fail('引擎故障时不能启动管理进程'),
    engineUrl,
    signal: new AbortController().signal,
  });
  assert.equal(exitCode, 1);
});

test('流媒体引擎就绪前停止容器时不启动管理进程', { timeout: 5000 }, async t => {
  const events = [];
  const shutdown = new AbortController();
  const engineUrl = await healthServer(t, (_request, response) => response.writeHead(503).end());
  const running = supervise({
    startEngine: () => service('engine', events),
    startApp: () => assert.fail('停止期间不能启动管理进程'),
    engineUrl,
    signal: shutdown.signal,
  });
  t.after(() => shutdown.abort());
  await until(() => events.includes('engine:started'));
  shutdown.abort();
  assert.equal(await running, 0);
  assert.deepEqual(events, ['engine:started', 'engine:stopped']);
});

test('管理进程异常退出时关闭流媒体引擎并报告失败', { timeout: 5000 }, async t => {
  const events = [];
  const engineUrl = await healthServer(t, (_request, response) => {
    response.writeHead(events.includes('engine:started') ? 200 : 503).end();
  });
  const exitCode = await supervise({
    startEngine: () => service('engine', events),
    startApp: () => spawn(process.execPath, ['-e', 'process.exit(2)']),
    engineUrl,
    signal: new AbortController().signal,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(events, ['engine:started', 'engine:stopped']);
});
