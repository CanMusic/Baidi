import { systemRoutes } from './system/routes.js';
import { registerAudit } from './auth/audit.js';
import { registerErrors } from './core/errors.js';
import { Faults, diagnostic, loggerOptions, monitorRequests } from './core/logger.js';
import { streamRoutes } from './streams/routes.js';
import { staticRoutes } from './core/static.js';
import { dirname, join } from 'node:path';
import fastify, { type FastifyInstance, LogController } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { VideoReceiver } from './streams/video.js';
import { Reachability, canReadMedia, type CameraProbeOptions } from './streams/reachability.js';
import { Mp4Files } from './streams/mp4.js';
import { Distribution } from './streams/distribution.js';
import { Engine } from './streams/engine.js';
import { DiagnosticFailure, failureDetails } from './core/diagnostics.js';
import { onvifRoutes } from './onvif/routes.js';
import { OnvifService, type OnvifOptions } from './onvif/service.js';
import { recordingRoutes } from './recordings/routes.js';
import type { RecordingSettings } from './recordings/settings.js';
import { Recordings } from './recordings/service.js';
import { parseHttpOrigin, SettingsStore } from './settings/store.js';
import { Playback } from './streams/playback.js';
import { StreamStore } from './streams/store.js';
import { Integrations } from './integrations/store.js';
import { integrationRoutes } from './integrations/routes.js';
import { AuthStore } from './auth/store.js';
import { PushService } from './push/service.js';
import { pushRoutes } from './push/routes.js';
import { authRequestHook, authRoutes } from './auth/routes.js';
import { RuntimeMonitor } from './system/runtime.js';

interface Settings {
  databasePath: string;
  go2rtcUrl: string;
  parallelRtspProbes?: boolean;
  rtspDistribution?: boolean;
  mediaDirectory?: string;
  cameraProbe?: CameraProbeOptions;
  publicUrl?: string;
  basePath?: string;
  webDist?: string;
  syncIntervalMs?: number;
  logger?: boolean;
  recordings?: RecordingSettings;
  onvif?: OnvifOptions;
  receiveVideo?: VideoReceiver;
  tls?: { cert: Buffer; key: Buffer };
  authSecret?: Buffer;
  deviceNetworks?: string[];
  trustedProxies?: string[];
  containerNetworkCountersPath?: string;
  appVersion?: string;
}

/** 校验部署参数并组装服务，初始化失败时释放已创建的资源。 */
export async function buildApp(settings: Settings) {
  const managementUrl = settings.publicUrl ? parseHttpOrigin(settings.publicUrl) : null;
  if (settings.publicUrl && !managementUrl) throw new DiagnosticFailure('configuration', 'INVALID_PUBLIC_URL');
  const rawBasePath = settings.basePath ?? '';
  const basePath = rawBasePath.replace(/\/$/, '');
  if (rawBasePath !== basePath && rawBasePath !== '/' || basePath && !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(basePath)) {
    throw new DiagnosticFailure('configuration', 'INVALID_BASE_PATH');
  }
  const configuredSettings = { ...settings, basePath };
  const options = {
    rewriteUrl: basePath ? /** 去除部署前缀并隔离前缀之外的路径。 */ (request: { url?: string }) => {
      const url = request.url ?? '/';
      if (url === basePath || url.startsWith(basePath + '?')) return '/' + url.slice(basePath.length);
      if (url.startsWith(basePath + '/')) return url.slice(basePath.length);
      return '/__outside_webrtsp_base_path__';
    } : undefined,
    logger: settings.logger ? loggerOptions() : false,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false as const,
    bodyLimit: 16384,
    trustProxy: settings.trustedProxies?.length ? settings.trustedProxies : false,
  };
  // HTTP 和 HTTPS 共用同一组请求处理器。
  const app = settings.tls
    ? fastify({ ...options, https: settings.tls }) as unknown as FastifyInstance
    : fastify(options);
  monitorRequests(app);
  const cleanup = appCleanup(app);
  try {
    await configureApp(app, configuredSettings, managementUrl, cleanup);
    return app;
  } catch (error) {
    await cleanup.release();
    await app.close().catch(/** 记录启动回滚期间的关闭失败。 */ closeError => {
      app.log.error({ operation: 'startup.close', ...failureDetails(closeError) }, 'Could not close the HTTP server after startup failed');
    });
    throw error;
  }
}

type Cleanup = () => void | Promise<void>;

/** 注册分阶段清理任务，重复关闭时复用同一执行结果。 */
function appCleanup(app: FastifyInstance) {
  const beforeClose: Cleanup[] = [];
  const afterClose: Cleanup[] = [];
  let stopped: Promise<boolean> | undefined;
  let released: Promise<boolean> | undefined;

  /** 顺序执行清理任务，单项失败时继续处理其余资源。 */
  async function run(tasks: Cleanup[]) {
    let success = true;
    for (const close of tasks) {
      try {
        await close();
      } catch (error) {
        success = false;
        app.log.error({ operation: 'app.cleanup', ...failureDetails(error) }, 'Could not release application resources');
      }
    }
    return success;
  }

  /** 确保关闭前任务只执行一次。 */
  const stop = () => stopped ??= run(beforeClose);
  /** 先终止后台任务，再释放数据库等资源。 */
  const release = () => released ??= stop().then(/** 等待后置清理完成并合并执行结果。 */ async success => await run(afterClose) && success);
  app.addHook('preClose', /** 停止接收新任务。 */ async () => { await stop(); });
  app.addHook('onClose', /** 关闭连接后释放存储和进程。 */ async () => {
    if (!await release()) throw new Error('Could not release application resources');
  });
  return { beforeClose, afterClose, release };
}

/** 按依赖顺序创建服务。每项资源创建后立即登记清理任务，允许启动中途回滚。 */
function createServices(app: FastifyInstance, settings: Settings, managementUrl: URL | null, cleanup: ReturnType<typeof appCleanup>) {
  const runtime = new RuntimeMonitor(settings.containerNetworkCountersPath, app.log);
  const store = new StreamStore(settings.databasePath, settings.deviceNetworks, app.log);
  cleanup.afterClose.unshift(() => store.close());
  const initial = settings.recordings;
  const system = new SettingsStore(settings.databasePath, {
    publicUrl: managementUrl?.origin,
    timeZone: initial?.timeZone,
    segmentSeconds: initial?.segmentSeconds,
    minFreeBytes: initial?.minFreeBytes,
    perSourceLimit: initial?.perSourceLimit,
    totalLimit: initial?.totalLimit,
    retentionDays: initial?.retentionDays,
  });
  cleanup.afterClose.unshift(() => system.close());
  const auth = settings.authSecret ? new AuthStore(settings.databasePath, settings.authSecret) : undefined;
  if (auth) cleanup.afterClose.unshift(() => auth.close());
  const integrations = auth && new Integrations(settings.databasePath);
  if (integrations) cleanup.beforeClose.push(() => integrations.close());
  const engine = new Engine(settings.go2rtcUrl, store, app.log, settings.parallelRtspProbes, settings.mediaDirectory);
  cleanup.afterClose.unshift(() => engine.settle());
  const distribution = settings.rtspDistribution && settings.authSecret
    ? new Distribution(settings.databasePath, settings.authSecret, settings.go2rtcUrl, store, app.log) : undefined;
  if (distribution) cleanup.afterClose.unshift(() => distribution.close());
  const mp4 = settings.mediaDirectory
    ? new Mp4Files(settings.mediaDirectory, store, () => system.values.minFreeBytes, app.log) : undefined;
  const playback = new Playback(app.log);
  cleanup.beforeClose.push(() => playback.close());
  const rtspUrl = settings.recordings?.rtspUrl ?? 'rtsp://127.0.0.1:8554/';
  let push: PushService | undefined;
  const camera = new Reachability(settings.databasePath, store, app.log,
    file => mp4 && engine.online ? canReadMedia(mp4.path(file)) : Promise.resolve(false), () => push?.refresh(), settings.cameraProbe);
  cleanup.beforeClose.unshift(() => camera.close());
  const onvif = new OnvifService(store, (source, signal) =>
    engine.verifyVideo(source, rtspUrl, signal, settings.receiveVideo),
  app.log, { ...settings.onvif, allowedNetworks: settings.deviceNetworks });
  cleanup.beforeClose.push(() => onvif.close());
  const recordings = new Recordings(settings.databasePath, store, settings.recordings ?? {
    directory: join(dirname(settings.databasePath === ':memory:' ? 'data/webrtsp.db' : settings.databasePath), 'recordings'),
  }, app.log, () => system.values);
  cleanup.afterClose.unshift(() => recordings.close());
  push = settings.authSecret && new PushService(settings.databasePath, settings.authSecret, store, engine,
    rtspUrl, app.log, recordings, camera);
  if (push) cleanup.beforeClose.push(() => push?.close());

  app.log.info({ event: 'database.ready' }, 'Database and application storage are ready');
  return { runtime, store, system, auth, integrations, engine, playback, push, onvif, recordings, distribution, mp4, rtspUrl, camera };
}

/** 在业务路由之前配置生命周期、认证和 WebSocket 支持。 */
async function configureApp(app: FastifyInstance, settings: Settings, managementUrl: URL | null, cleanup: ReturnType<typeof appCleanup>) {
  const services = createServices(app, settings, managementUrl, cleanup);
  const { runtime, store, system, auth, integrations, engine, playback, push, onvif, recordings, distribution, mp4, rtspUrl, camera } = services;
  configureLifecycle(app, cleanup, services, settings.syncIntervalMs);
  if (auth) {
    // 数据库中的播放地址可能与管理页面使用不同主机。
    const secureCookies = Boolean(settings.tls) || managementUrl?.protocol === 'https:';
    app.addHook('onRequest', authRequestHook(auth, managementUrl?.origin, secureCookies));
    authRoutes(app, auth, {
      secureCookies,
      cookiePath: settings.basePath || '/',
    });
    registerAudit(app, auth);
  }
  /** 返回健康检查结果。 */
  app.get('/api/health', async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return { status: 'ok' };
  });
  registerErrors(app);
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 128 * 1024, perMessageDeflate: false },
  });

  if (integrations && auth) {
    integrationRoutes(app, integrations, store, engine, playback, request =>
      (system.values.publicUrl ?? `${request.protocol}://${request.host}`) + (settings.basePath ?? ''), /** 写入直播会话的审计事件。 */ event => {
      try {
        auth.audit(event);
      } catch (error) {
        app.log.error({ event: 'audit.live.failed', exception: diagnostic(error) }, 'Could not write live session audit entry');
      }
    });
  }
  if (push) pushRoutes(app, push);
  recordingRoutes(app, recordings);
  distribution?.routes(app);
  const summarize = streamRoutes(app, store, engine, recordings, playback, settings.deviceNetworks, push, integrations, distribution, mp4, rtspUrl, settings.receiveVideo, camera);
  await onvifRoutes(app, onvif, /** 同步发现的设备后返回视频源摘要。 */ async stream => {
    await engine.sync({ trigger: 'discovery' });
    await distribution?.sync();
    return summarize(stream);
  });

  systemRoutes(app, system, runtime, store, engine, recordings, settings.appVersion);
  if (settings.webDist) await staticRoutes(app, settings.webDist, settings.basePath);

  app.setNotFoundHandler(/** 统一处理未知地址。 */ (_request, reply) => {
    void reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Request path not found.' } });
  });
}

/** 按依赖顺序启动后台服务，避免轮询与关闭流程竞争。 */
function configureLifecycle(app: FastifyInstance, cleanup: ReturnType<typeof appCleanup>,
  { engine, runtime, recordings, push, distribution, mp4, camera }: ReturnType<typeof createServices>, interval?: number) {
  let timer: NodeJS.Timeout | undefined;
  let polling = false;
  const pollingFaults = new Faults();
  cleanup.beforeClose.unshift(/** 先停止轮询再等待正在执行的刷新。 */ () => {
    clearInterval(timer);
    return runtime.stop();
  });
  app.addHook('onReady', /** 先同步媒体状态，再启动采样、录像和推流。 */ async () => {
    try {
      await mp4?.start();
      await engine.sync({ trigger: 'startup' });
      await distribution?.sync();
      await runtime.start();
      await recordings.start();
      push?.start();
      camera.start();
    } catch (error) {
      await cleanup.release();
      throw error;
    }
    timer = setInterval(/** 避免上一轮未结束时重复刷新。 */ () => {
      if (polling) return;
      polling = true;
      void engine.sync({ trigger: 'periodic' }).then(/** 引擎刷新后同步分发和推流状态。 */ async () => { await distribution?.sync(); push?.refresh(); })
        .then(/** 成功刷新后记录故障恢复。 */ () => {
          const restored = pollingFaults.recover('poll');
          if (restored) app.log.info({ event: 'stream.poll.recovered', ...restored }, 'Stream status polling recovered');
        }, /** 按异常类型合并刷新失败。 */ error => {
          const details = failureDetails(error);
          const reason = JSON.stringify(details);
          const summary = pollingFaults.fail('poll', reason);
          if (summary) {
            app.log.error({ operation: 'stream.sync', trigger: 'periodic', ...details, ...summary }, 'Stream status polling failed');
          }
        })
        .finally(() => { polling = false; });
    }, interval ?? 1500);
    timer.unref();
  });
}
