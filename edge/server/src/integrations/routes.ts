import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, jsonObject } from '../core/http.js';
import type { StreamStore } from '../streams/store.js';
import type { Engine } from '../streams/engine.js';
import type { Playback, PlaybackMode } from '../streams/playback.js';
import type { Integrations } from './store.js';
import { applicationRoutes, authorize } from './applications.js';

type Id = { Params: { id: string } };
type Audit = (event: { action: string; target: string; source: string; outcome: string }) => void;
interface PlayerServices {
  integrations: Integrations;
  sources: StreamStore;
  engine: Engine;
  playback: Playback;
  audit: Audit;
}

const livePath = '/api/live';
const playerFormat = /^[A-Za-z0-9_-]{43}$/;
const sessionFormat = /^[\da-f-]{36}\.[A-Za-z0-9_-]{43}$/;

/** 注册第三方直播资源和播放会话接口。 */
export function integrationRoutes(
  app: FastifyInstance, integrations: Integrations, sources: StreamStore, engine: Engine, playback: Playback,
  publicUrl: (request: FastifyRequest) => string,
  audit: Audit,
) {
  applicationRoutes(app, integrations);
  app.register(/** 隔离直播接口和管理端的认证流程。 */ async scoped => {
    scoped.addHook('onRequest', /** 禁止缓存直播会话和授权响应。 */ async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    /** 返回允许访问的本地直播源。 */
    scoped.get(livePath + '/sources', async request => {
      authorize(integrations, request);
      return { items: sources.all().filter(source => source.enabled).map(/** 返回授权范围内的视频源摘要。 */ source => ({
        id: source.token, name: source.name, available: engine.status(source).state === 'pulling',
      })) };
    });
    /** 验证来源和模式后创建直播会话。 */
    scoped.post(livePath + '/sessions', async (request, reply) => {
      const appId = authorize(integrations, request);
      const { sourceId, mode = 'rtc' } = jsonObject(request.body);
      if (typeof sourceId !== 'string' || (mode !== 'rtc' && mode !== 'mse')) throw invalid('Invalid stream or playback mode.');
      const source = sources.get(sourceId);
      if (!source?.enabled) throw new ApiError(404, 'STREAM_NOT_FOUND', 'The live stream is missing or disabled.');
      if (mode === 'rtc' && !await engine.supportsManagedPeers()) throw unmanagedPeers();
      // 等待引擎响应期间应用授权可能已被撤销，需要再次检查。
      authorize(integrations, request);
      if (!sources.get(sourceId)?.enabled) throw new ApiError(404, 'STREAM_NOT_FOUND', 'The live stream is missing or disabled.');
      const url = new URL(mode + '.html', publicUrl(request).replace(/\/$/, '') + '/');
      const session = integrations.createSession(appId, sourceId, mode);
      url.searchParams.set('session', session.key);
      url.searchParams.set('autoplay', 'true');
      audit({ action: 'live.session.create', target: session.id, source: request.ip, outcome: 'success' });
      return reply.code(201).send({ id: session.id, url: url.href, expiresAt: session.expiresAt });
    });
    /** 延长所属会话的授权时间。 */
    scoped.post<Id>(livePath + '/sessions/:id/keepalive', async request =>
      integrations.keepalive(authorize(integrations, request), request.params.id));
    /** 主动释放应用创建的会话。 */
    scoped.delete<Id>(livePath + '/sessions/:id', async (request, reply) => {
      integrations.end(authorize(integrations, request), request.params.id);
      audit({ action: 'live.session.end', target: request.params.id, source: request.ip, outcome: 'success' });
      return reply.code(204).send();
    });

    playerRoutes(scoped, { integrations, sources, engine, playback, audit });
  });
}

/** 注册播放器直接调用的结束和连接接口。 */
function playerRoutes(app: FastifyInstance, { integrations, sources, engine, playback, audit }: PlayerServices) {
  /** 按播放器标识结束观看。 */
  app.post(livePath + '/play/end', async (request, reply) => {
    const credentials = jsonObject(request.body);
    if (validPlayer(credentials)) {
      const id = integrations.endPlayer(credentials.session, credentials.player);
      if (id) audit({ action: 'live.session.close', target: id, source: request.ip, outcome: 'success' });
    }
    return reply.code(204).send();
  });
  for (const mode of ['rtc', 'mse'] satisfies PlaybackMode[]) {
    /** 将已授权的播放器连接到媒体引擎。 */
    app.get<{ Querystring: Record<string, unknown> }>(livePath + '/play/' + mode, {
      websocket: true,
      /** 在协议升级前检查本次连接的访问条件。 */
      preValidation: async request => {
        if (mode !== 'rtc' || !validPlayer(request.query)) return;
        if (integrations.allowsPlayback(request.query.session, mode) && !await engine.supportsManagedPeers()) {
          throw unmanagedPeers();
        }
      },
    }, (socket, request) => {
      if (!validPlayer(request.query)) return socket.close(4003, 'Playback session unavailable');
      const { session, player } = request.query;
      /** 播放尚未建立时直接关闭连接，建立后由播放服务回收媒体资源。 */
      let stop = () => socket.close(4003, 'Playback session ended');
      const connection = integrations.connect(session, player, mode, () => stop());
      if (connection === 'pending') return socket.close(1013, 'Previous connection is closing');
      if (!connection) return socket.close(4003, 'Playback session unavailable');
      socket.once('close', connection.release);
      const source = sources.get(connection.sourceId);
      if (!source?.enabled || !engine.available(source)) return socket.close(1011, 'Stream unavailable');
      const stopPlayback = playback.attach(source.token, mode, socket, engine.websocket(source));
      stop = () => stopPlayback(4003, 'Playback session ended');
    });
  }
}

/** 校验播放器上报的会话凭据和播放器标识格式。 */
function validPlayer(value: Record<string, unknown>): value is { session: string; player: string } {
  const { session, player } = value;
  return typeof session === 'string' && typeof player === 'string' && sessionFormat.test(session) && playerFormat.test(player);
}

/** 在引擎不支持主动回收连接时拒绝授权播放。 */
function unmanagedPeers() {
  return new ApiError(503, 'ENGINE_PEER_CLEANUP_UNAVAILABLE', 'The streaming engine does not support ending WebRTC sessions from the server.');
}

/** 生成输入无效的业务错误。 */
function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}
