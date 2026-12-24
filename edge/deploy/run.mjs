import { Faults } from '../../edge/server/dist/core/logger.js';
import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const engineHealthUrl = 'http://127.0.0.1:1984/api';

/** 容器启动器先于应用启动，只输出退出码等安全字段。 */
function report(level, event, message, details = {}) {
  const levels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];
  const limit = levels.indexOf(process.env.LOG_LEVEL ?? 'info');
  if (limit >= 0 && levels.indexOf(level) > limit) return;
  console.error(JSON.stringify({ time: Date.now(), service: 'edge', module: 'process', level, event, message, ...details }));
}

/** 监听子进程的启动异常和退出状态。 */
function watch(child, name) {
  const closed = new AbortController();
  child.once('error', error => report('error', 'process.failed', name + ' process failed', { code: error.code }));
  const exited = new Promise(resolve => child.once('close', (exitCode, signal) => {
    closed.abort();
    resolve({ exitCode, signal });
  }));
  return { child, exited, closed: closed.signal };
}

/** 先请求正常退出，宽限期结束后再强制终止。 */
async function terminate(service, graceMs) {
  if (!service || service.closed.aborted) return;
  service.child.kill('SIGTERM');
  const finished = await Promise.race([service.exited.then(() => true), delay(graceMs, false, { ref: false })]);
  if (!finished) {
    service.child.kill('SIGKILL');
    await service.exited;
  }
}

/** 在截止时间内检查流媒体引擎是否可用。 */
async function engineReady(url, signal) {
  try {
    const response = await fetch(url, { signal });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** 轮询引擎就绪状态，收到退出信号时终止等待。 */
async function waitForEngine(url, signal) {
  while (!signal.aborted) {
    if (await engineReady(url, signal)) return !signal.aborted;
    try {
      await delay(150, undefined, { signal });
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  }
  return false;
}

/** 协调媒体引擎和管理服务的启动、重启及关闭顺序。 */
export async function supervise({ startEngine, startApp, engineUrl = engineHealthUrl, signal }) {
  if (signal.aborted) return 0;
  let engine;
  let app;
  let retryTimer;
  let retryDelay = 1000;
  let stopping = false;
  const faults = new Faults();

  /** 重新启动成功须以引擎健康检查为准，避免把进程创建当作故障恢复。 */
  async function reportRecovery(current) {
    const ready = await waitForEngine(engineUrl, AbortSignal.any([signal, current.closed]));
    if (!ready || stopping || engine !== current) return;
    const restored = faults.recover('engine');
    if (restored) report('info', 'process.engine.recovered', 'Streaming engine recovered', restored);
  }

  /** 启动引擎并按退避时间处理异常退出。 */
  function launchEngine() {
    engine = watch(startEngine(), 'Streaming engine');
    const startedAt = performance.now();
    if (app) void reportRecovery(engine);
    void engine.exited.then(/** 对连续异常退出进行汇总并安排重启。 */ details => {
      if (!app || stopping || signal.aborted) return;
      if (performance.now() - startedAt >= 10_000) retryDelay = 1000;
      const summary = faults.fail('engine', details.signal ?? String(details.exitCode));
      if (summary) report('warn', 'process.engine.exited', 'Streaming engine exited. Waiting to restart', { ...details, retryDelay, ...summary });
      retryTimer = setTimeout(launchEngine, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 8000);
    });
  }

  try {
    launchEngine();
    const engineStartup = AbortSignal.any([signal, engine.closed, AbortSignal.timeout(15_000)]);
    const ready = await waitForEngine(engineUrl, engineStartup);
    if (signal.aborted) return 0;
    if (!ready || engine.closed.aborted) {
      report('fatal', 'process.engine.failed', 'Streaming engine failed to start');
      return 1;
    }

    app = watch(startApp(), 'Management server');
    let listener;
    const shutdown = new Promise(resolve => { listener = addAbortListener(signal, resolve); });
    try {
      await Promise.race([app.exited, shutdown]);
    } finally {
      listener[Symbol.dispose]();
    }
    if (signal.aborted) return 0;
    report('fatal', 'process.app.exited', 'Management server exited', await app.exited);
    return 1;
  } finally {
    stopping = true;
    clearTimeout(retryTimer);
    // 先让管理服务关闭播放和录像，再停止上游媒体进程。
    await terminate(app, 25_000);
    await terminate(engine, 5_000);
  }
}

/** 检查本机管理端口是否接受连接。 */
function appListening() {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port: 8080 });
    /** 完成探测后立即释放连接。 */
    const finish = ready => {
      socket.destroy();
      resolve(ready);
    };
    socket.setTimeout(2000);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

/** 执行健康检查或启动容器内的服务进程。 */
async function main() {
  if (process.argv[2] === '--healthcheck') {
    const checks = await Promise.all([appListening(), engineReady(engineHealthUrl, AbortSignal.timeout(2000))]);
    return checks.every(Boolean) ? 0 : 1;
  }

  const shutdown = new AbortController();
  /** 将容器退出信号转交给进程管理逻辑。 */
  const onSignal = () => shutdown.abort();
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  const config = await mkdtemp(join(tmpdir(), 'webrtsp-go2rtc-'));
  try {
    const options = { stdio: ['ignore', 'inherit', 'inherit'] };
    const engineOptions = {
      stdio: 'ignore',
      env: { PATH: process.env.PATH, WEBRTC_CANDIDATE: process.env.WEBRTC_CANDIDATE || '127.0.0.1:8555' },
    };
    return await supervise({
      startEngine: () => spawn('go2rtc', ['-config', join(config, 'streams.yaml'), '-config', '/opt/baidi/deploy/go2rtc.yaml'], engineOptions),
      startApp: () => spawn(process.execPath, [
        '/opt/baidi/edge/server/dist/index.js', '--container',
      ], options),
      signal: shutdown.signal,
    });
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    await rm(config, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    report('fatal', 'process.startup.failed', 'Container launcher failed', { code: error.code });
    process.exitCode = 1;
  }
}
