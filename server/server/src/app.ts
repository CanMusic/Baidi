import { loggerOptions, monitorRequests } from './core/logger.js';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { migrateCloudDatabase } from './core/cloud-migration.js';
import fastify, { LogController, type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { AuditStore } from './auth/store.js';
import { registerAuth, type AuthConfig } from './auth/routes.js';
import { Integrations } from './integrations/store.js';
import { registerErrors } from './core/errors.js';
import { PushService } from './push/index.js';
import { playbackRoutes } from './playback/routes.js';
import { adminOwner, liveRoutes } from './live.js';

interface Settings {
  databasePath: string;
  legacyDatabasePath?: string;
  auth: AuthConfig;
  logger?: boolean;
  webDist?: string;
  publicUrl?: string;
  basePath?: string;
}

/** 校验部署前缀和管理端来源，并确定管理请求来源。 */
function deployment(settings: Settings) {
  const base = (settings.basePath ?? '').replace(/\/$/, '');
  if (base && !/^\/[\w-]+(?:\/[\w-]+)*$/.test(base)) throw new Error('WEBRTSP_BASE_PATH 格式无效');
  const origin = settings.publicUrl ? new URL(settings.publicUrl) : undefined;
  if (origin && (!/^https?:$/.test(origin.protocol) || origin.href !== origin.origin + '/')) {
    throw new Error('PUBLIC_URL 必须为 HTTP 或 HTTPS 源地址');
  }
  return { base, origin: origin?.origin };
}

/** 组装服务，初始化失败时释放已创建的资源。 */
export async function buildApp(settings: Settings) {
  const { base, origin } = deployment(settings);
  if (!settings.auth) throw new Error('必须指定认证模式');
  const app = fastify({
    logger: settings.logger ? loggerOptions() : false,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    bodyLimit: 16384,
    rewriteUrl: base ? /** 将公开路径映射到内部路由。 */ request => {
      const url = request.url ?? '/';
      if (url === base || url.startsWith(base + '?')) return '/' + url.slice(base.length);
      return url.startsWith(base + '/') ? url.slice(base.length) : '/__outside_base__';
    } : undefined,
  });
  monitorRequests(app);
  registerErrors(app);
  app.addHook('onRequest', /** 禁止缓存和跨站传递来源信息。 */ async (_request, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'same-origin');
  });
  try {
    await app.register(websocket, { options: { maxPayload: 512 * 1024 } });

    // SQLite 首次打开会创建空库，必须先完成旧库迁移。
    await migrateCloudDatabase(settings.databasePath, settings.legacyDatabasePath, app.log);

    // 每个存储创建后立即登记关闭操作，后续步骤失败时由 app.close 统一回收。
    const auth = new AuditStore(settings.databasePath);
    app.addHook('onClose', /** 关闭审计数据连接。 */ async () => auth.close());
    const sessions = new Integrations(settings.databasePath);
    app.addHook('onClose', /** 停止会话回收并释放存储。 */ async () => sessions.close());
    const push = new PushService(settings.databasePath, app.log, source => sessions.closeSource(source, 'hls'),
      source => sessions.closeSource(source, 'vod'));
    app.log.info({ event: 'database.ready' }, '数据库和业务存储已就绪');
    app.addHook('preClose', /** 先结束推流任务再关闭服务。 */ async () => { await push.close(); });

    const adminSession = registerAuth(app, settings.auth, base, origin, token => sessions.revokeOwner(adminOwner(token)));
    /** 返回健康检查结果。 */
    app.get('/api/health', async () => ({ status: 'ok' }));
    /** 汇总节点发布的视频源。 */
    app.get('/api/streams', async () => ({ items: push.sources() }));
  /** 返回 Stream 最新 Snapshot，缺失时明确返回 404。 */
  app.get<{ Params: { id: string } }>('/api/streams/:id/snapshot', async (request, reply) => {
    const file = join(settings.databasePath === ':memory:' ? 'data' : dirname(settings.databasePath), 'snapshots', encodeURIComponent(request.params.id) + '.jpg');
    try {
      return reply.header('Cache-Control', 'private, max-age=30').type('image/jpeg').send(await readFile(file));
    } catch {
      return reply.code(404).send({ error: { code: 'SNAPSHOT_NOT_FOUND', message: 'Snapshot 不存在' } });
    }
  });
    push.routes(app);
    liveRoutes(app, sessions, push, auth, adminSession, request => (origin ?? request.protocol + '://' + request.host) + base);
    playbackRoutes(app, sessions, push, adminSession, request => (origin ?? request.protocol + '://' + request.host) + base);
    registerAudit(app, auth);
    if (settings.webDist) await webRoutes(app, settings.webDist, base);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

/** 仅对节点与第三方应用的写操作记录审计，读取及媒体请求不进入审计表。 */
function registerAudit(app: FastifyInstance, auth: AuditStore) {
  app.addHook('onResponse', /** 使用路由模板和资源编号记录操作结果。 */ async (request, reply) => {
    const path = request.routeOptions.url;
    if (request.method === 'GET' || !path || !/^\/api\/(push\/nodes|integrations\/apps)/.test(path)) return;
    auth.audit({
      action: request.method + ' ' + path,
      target: (request.params as { id?: string }).id ?? path,
      source: request.ip,
      outcome: reply.statusCode < 400 ? 'success' : 'failure',
    });
  });
}

/** 注册管理页面和独立播放器的静态资源。 */
async function webRoutes(app: FastifyInstance, root: string, base: string) {
  /** 读取页面并设置部署路径前缀。 */
  const page = async (file: string) => (await readFile(join(root, file), 'utf8'))
    .replace('<head>', '<head>\n    <base href="' + base + '/">');
  const [index, player] = await Promise.all([page('index.html'), page('player.html')]);
  for (const path of ['/', '/index.html', '/streams', '/nodes', '/integrations', '/recordings', '/settings/edges', '/streams/:id', '/recording-player.html', '/player.html']) {
    /** 返回对应页面的入口文件。 */
    app.get(path, async (_request, reply) => reply.type('text/html; charset=utf-8').send(path === '/player.html' ? player : index));
  }
  /** 校验并读取静态资源。 */
  app.get<{ Params: { file: string } }>('/assets/:file', async (request, reply) => {
    const { file } = request.params;
    if (!/^[\w-][\w.-]*$/.test(file)) return reply.code(404).send();
    const type = file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.css') ? 'text/css'
      : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
    try {
      const bytes = await readFile(join(root, 'assets', file));
      return reply.header('Cache-Control', 'public, max-age=31536000, immutable').type(type).send(bytes);
    } catch {
      return reply.code(404).send();
    }
  });
}
