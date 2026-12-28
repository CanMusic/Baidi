import type { FastifyInstance, FastifyRequest } from 'fastify';
import { digestToken } from './auth/crypto.js';
import type { AuditStore } from './auth/store.js';
import { ApiError, jsonObject } from './core/http.js';
import { applicationRoutes, authorize } from './integrations/applications.js';
import type { Integrations } from './integrations/store.js';
import type { PushService } from './push/index.js';

type Id = { Params: { id: string } };
const playerFormat = /^[\w-]{43}$/;
const sessionFormat = /^[0-9a-f-]{36}\.[\w-]{43}$/;
const hlsPath = '/api/live/hls/:id/:file';

/** 为管理员会话生成独立的播放所有者标识。 */
export function adminOwner(cookie: string) {
  return 'admin:' + digestToken(cookie);
}

/** 构造拒绝播放授权的业务错误。 */
function denied() {
  return new ApiError(403, 'PLAYBACK_DENIED', '播放凭据无效、会话已过期或已被其他播放器占用');
}

/** 注册直播清单、会话和媒体访问接口。 */
export function liveRoutes(app: FastifyInstance, sessions: Integrations, push: PushService,
    auth: AuditStore, adminSession: (request: FastifyRequest) => string, publicUrl: (request: FastifyRequest) => string) {
  applicationRoutes(app, sessions);
  /** 列出第三方可用的视频源。 */
  app.get('/api/live/sources', async request => {
    liveOwner(sessions, request);
    return { items: push.sources().map(({ id, name, available }) => ({ id, name, available })) };
  });

  // 管理员使用独立登录会话作为所有者，第三方只能操作本应用的播放会话。
  for (const root of ['/api/live/sessions', '/api/play/sessions']) {
    /** 区分第三方应用和管理端的播放授权。 */
    const owner = (request: FastifyRequest) => root === '/api/live/sessions'
      ? liveOwner(sessions, request) : adminOwner(adminSession(request));
    /** 创建会话并生成媒体链接。 */
    app.post(root, async (request, reply) => {
      const ownerId = owner(request);
      const { sourceId } = jsonObject(request.body);
      if (typeof sourceId !== 'string') throw new ApiError(400, 'INVALID_INPUT', '视频源标识无效');
      const source = push.sources().find(item => item.id === sourceId);
      if (!source) throw new ApiError(404, 'STREAM_NOT_FOUND', '视频源不存在');
      if (!source.available) throw new ApiError(503, 'SOURCE_OFFLINE', '视频源暂不可用');
      const base = publicUrl(request);
      const { id, key, expiresAt } = sessions.createSession(ownerId, sourceId, 'hls');
      const url = base + '/player.html?session=' + key + '&autoplay=true';
      auth.audit({ action: 'live.session.create', target: id, source: request.ip, outcome: 'success' });
      return reply.code(201).send({ id, url, hlsUrl: base + '/api/live/hls/' + id + '/index.m3u8', playbackToken: key, expiresAt });
    });
    /** 延长所属会话的有效期。 */
    app.post<Id>(root + '/:id/keepalive', async request => sessions.keepalive(owner(request), request.params.id, 'hls'));
    /** 撤销播放授权。 */
    app.delete<Id>(root + '/:id', async (request, reply) => {
      sessions.end(owner(request), request.params.id, 'hls');
      auth.audit({ action: 'live.session.end', target: request.params.id, source: request.ip, outcome: 'success' });
      return reply.code(204).send();
    });
  }
  /** 释放当前播放器占用。 */
  app.post('/api/live/play/end', async (request, reply) => {
    const { session, player } = jsonObject(request.body);
    if (typeof session === 'string' && sessionFormat.test(session) && typeof player === 'string' && playerFormat.test(player)) {
      sessions.endPlayer(session, player);
    }
    return reply.code(204).send();
  });

  hlsRoutes(app, sessions, push);
}

/** 仅在 HLS 清单和分片路由中允许跨域访问。 */
function hlsRoutes(app: FastifyInstance, sessions: Integrations, push: PushService) {
  app.register(/** 注册跨域播放接口。 */ async media => {
    media.addHook('onRequest', /** 为媒体访问设置跨域响应头。 */ async (_request, reply) => {
      reply.header('Access-Control-Allow-Origin', '*')
        .header('Access-Control-Expose-Headers', 'Retry-After')
        .header('Access-Control-Allow-Headers', 'Authorization, X-Player-Id')
        .header('Access-Control-Allow-Methods', 'GET, OPTIONS');
    });
    /** 响应跨域媒体预检。 */
    media.options(hlsPath, async (_request, reply) => reply.code(204).send());
    /** 验证播放器绑定后读取清单或分片。 */
    media.get<{ Params: { id: string; file: string } }>(hlsPath, { exposeHeadRoute: false }, async (request, reply) => {
      const { id, file } = request.params;
      const player = request.headers['x-player-id'];
      const key = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!key || !sessionFormat.test(key) || !key.startsWith(id + '.') ||
          typeof player !== 'string' || !playerFormat.test(player)) throw denied();
      const session = sessions.claimHls(key, player, () => push.release(id));
      if (!session) throw denied();
      const buffer = await push.read(session.sourceId, id, file);
      // 首帧等待期间管理员可能撤销授权，发送响应前再次确认。
      if (!sessions.allowsPlayback(key, 'hls')) throw denied();
      const type = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' :
        file.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment';
      return reply.type(type).send(buffer);
    });
  });
}

/** 检查第三方应用是否具有直播权限。 */
function liveOwner(sessions: Integrations, request: FastifyRequest) {
  const id = authorize(sessions, request);
  if (!sessions.allows(id, 'live')) throw new ApiError(403, 'LIVE_DENIED', '应用没有直播权限');
  return id;
}
