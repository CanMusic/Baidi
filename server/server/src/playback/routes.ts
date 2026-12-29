import { randomBytes } from 'node:crypto';
import { toUSVString } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, jsonObject } from '../core/http.js';
import { authorize } from '../integrations/applications.js';
import type { Integrations } from '../integrations/store.js';
import { adminOwner } from '../live.js';
import type { PushService } from '../push/index.js';

type Id = { Params: { id: string } };
type Access = { Params: { id: string; fileId: string } };
type Ticket = {
  owner: string; session: string; source: string; version: string; fileId: string; download: boolean; expires: number;
};
type Selection = { sourceId: string; from?: string; to?: string; fileId?: string; startAt?: string };
const root = '/api/playback';
const playerId = /^[\w-]{43}$/;
const sessionKey = /^[a-f0-9-]{36}\.[\w-]{43}$/;
const mediaPath = root + '/content/:ticket';

/** 注册管理员、第三方和独立播放器的回放接口。 */
export function playbackRoutes(app: FastifyInstance, sessions: Integrations, push: PushService,
  adminSession: (request: FastifyRequest, checkWrite?: boolean) => string, publicUrl: (request: FastifyRequest) => string) {
  const tickets = new Map<string, Ticket>();
  const selections = new Map<string, Selection>();
  const owners = new Map<string, AbortController>();
  const currentFiles = new Map<string, { key: string; fileId: string; abort: AbortController }>();
  const downloadLifetime = 90_000;

  /** 检查管理登录或第三方应用的回放权限。 */
  function owner(request: FastifyRequest) {
    if (!request.headers.authorization) return adminOwner(adminSession(request, true));
    const id = authorize(sessions, request);
    if (!sessions.allows(id, 'playback')) throw denied();
    return id;
  }

  /** 绑定播放器到会话，从会话本身取得访问主体。 */
  function player(request: FastifyRequest) {
    const key = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const id = request.headers['x-player-id'];
    if (!key || !sessionKey.test(key) || typeof id !== 'string' || !playerId.test(id)) throw denied();
    const session = sessions.claimVod(key, id);
    if (!session) throw denied();
    return session;
  }

  /** 在撤权、过期或登出时取消并清理整个回放会话。 */
  function release(id: string) {
    owners.get(id)?.abort();
    owners.delete(id);
    const selected = selections.get(id);
    if (selected) push.playbackUse(selected.sourceId, id);
    selections.delete(id);
    currentFiles.get(id)?.abort.abort();
    currentFiles.delete(id);
    for (const [key, ticket] of tickets) if (ticket.session === id) tickets.delete(key);
  }

  /** 回收短时授权并签发仅供指定文件用途使用的凭据。 */
  function issue(request: FastifyRequest, id: string, ownerId: string, fileId: string, download: boolean) {
    validateFileId(fileId);
    const session = sessions.vod(ownerId, id);
    const selection = selections.get(id);
    if (selection?.fileId && fileId !== selection.fileId) throw denied();
    const { version } = push.playbackSource(session.sourceId);
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expires <= now) tickets.delete(key);
    if (tickets.size >= 4096) throw new ApiError(429, 'RECORDING_CAPACITY', '文件授权数量已达上限');
    const ticket = randomBytes(32).toString('base64url');
    const expires = download ? Math.min(now + downloadLifetime, session.expiresAt) : session.expiresAt;
    if (!download) {
      const previous = currentFiles.get(id);
      if (previous) {
        previous.abort.abort();
        tickets.delete(previous.key);
        if (previous.fileId !== fileId) push.playbackUse(session.sourceId, id);
      }
      currentFiles.set(id, { key: ticket, fileId, abort: new AbortController() });
    }
    tickets.set(ticket, { owner: ownerId, session: id, source: session.sourceId, version, fileId, download, expires });
    return { url: publicUrl(request) + root + '/content/' + ticket, expiresAt: expires };
  }

  /** 验证查询字段并转发给授权来源。 */
  function list(sourceId: string, query: Record<string, unknown>, signal: AbortSignal, usable: () => boolean) {
    const node = push.playbackSource(sourceId);
    const { from, to, kind, date, page = '1', pageSize = '100' } = query;
    const bounds = { from: timestamp(from), to: timestamp(to) };
    if ((date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) || (bounds.from && bounds.to && bounds.from >= bounds.to) || (kind !== undefined && kind !== 'rolling' && kind !== 'manual') ||
        !/^\d{1,7}$/.test(String(page)) || !/^\d{1,3}$/.test(String(pageSize)) ||
        Number(page) < 1 || Number(page) > 1_000_000 || Number(pageSize) < 1 || Number(pageSize) > 100) {
      throw new ApiError(400, 'INVALID_INPUT', '录像查询条件无效');
    }
    return push.recordings.list(node, { ...bounds, date, kind, page: Number(page), pageSize: Number(pageSize) }, signal, usable);
  }

  /** 列出当前允许访问的回放源。 */
  app.get(root + '/sources', async request => {
    owner(request);
    return { items: push.playbackSources() };
  });
  /** 按来源和时间查询已完成的文件。 */
  app.get<{ Querystring: Record<string, unknown> }>(root + '/files', async request => {
    const id = owner(request);
    const { sourceId } = request.query;
    if (typeof sourceId !== 'string') throw new ApiError(400, 'INVALID_INPUT', '请选择录像源');
    return list(sourceId, request.query, request.signal, () => sessions.allows(id, 'playback'));
  });
  /** 创建限定来源的录像回放会话。 */
  app.post(root + '/sessions', async (request, reply) => {
    const ownerId = owner(request);
    const { sourceId, fileId, from, to, startAt } = jsonObject(request.body);
    if (typeof sourceId !== 'string') throw new ApiError(400, 'INVALID_INPUT', '请选择录像源');
    if (fileId !== undefined) validateFileId(fileId);
    push.playbackSource(sourceId);
    const selection = { sourceId, fileId: fileId as string | undefined, from: timestamp(from), to: timestamp(to), startAt: timestamp(startAt) };
    if ((selection.from && selection.to && selection.from >= selection.to) ||
        (selection.startAt && ((selection.from && selection.startAt < selection.from) || (selection.to && selection.startAt >= selection.to))) ||
        (fileId && (selection.from || selection.to || selection.startAt))) {
      throw new ApiError(400, 'INVALID_INPUT', '请选择单个文件或有效的回放时间范围');
    }
    const { id, key, expiresAt } = sessions.createSession(ownerId, sourceId, 'vod');
    selections.set(id, selection);
    owners.set(id, new AbortController());
    sessions.vod(ownerId, id, () => release(id));
    return reply.code(201).send({ id, expiresAt, url: publicUrl(request) + '/recording-player.html#session=' + key });
  });
  /** 续期前重新检查两层授权。 */
  app.post<Id>(root + '/sessions/:id/keepalive', async request => {
    const ownerId = owner(request);
    const id = request.params.id;
    const { sourceId } = sessions.vod(ownerId, id);
    push.playbackSource(sourceId);
    const renewed = sessions.keepalive(ownerId, id, 'vod');
    const current = currentFiles.get(id);
    if (current) {
      // 同一视频元素会在用户拖动进度时重复请求原地址。下载凭据独立过期。
      const ticket = tickets.get(current.key);
      if (ticket) ticket.expires = renewed.expiresAt;
      push.playbackUse(sourceId, id, current.fileId);
    }
    return renewed;
  });
  /** 主动结束会话。 */
  app.delete<Id>(root + '/sessions/:id', async (request, reply) => {
    sessions.end(owner(request), request.params.id, 'vod');
    return reply.code(204).send();
  });
  /** 为当前会话签发可播放或下载的短时文件地址。 */
  app.post<Access>(root + '/sessions/:id/files/:fileId/access', async request => {
    const { id, fileId } = request.params;
    return issue(request, id, owner(request), fileId, jsonObject(request.body ?? {}).download === true);
  });
  /** 交换 iframe 的入口凭据并获取此会话可用的文件。 */
  app.get<{ Querystring: Record<string, unknown> }>(root + '/player/files', async request => {
    const session = player(request);
    const selected = selections.get(session.id);
    if (!selected) throw denied();
    if (selected.fileId) return { selection: selected };
    const result = await list(session.sourceId, { ...selected, kind: 'rolling', page: request.query.page, date: request.query.date }, request.signal,
      () => Boolean(owners.get(session.id)) && sessions.allows(session.owner, 'playback'));
    return { selection: selected, ...(result as object) };
  });
  /** 按绑定的播放器身份换取原生视频元素使用的地址。 */
  app.post<{ Params: { fileId: string } }>(root + '/player/files/:fileId/access', async request => {
    const session = player(request);
    return issue(request, session.id, session.owner, request.params.fileId, jsonObject(request.body ?? {}).download === true);
  });
  /** 通过已绑定的播放器结束远程会话。 */
  app.post(root + '/player/end', async (request, reply) => {
    const session = player(request);
    sessions.end(session.owner, session.id, 'vod');
    return reply.code(204).send();
  });

  app.register(/** 仅对文件内容开放跨域读取。 */ async content => {
    content.addHook('onRequest', /** 仅允许跨域读取指定媒体响应头。 */ async (_request, reply) => {
      reply.header('Access-Control-Allow-Origin', '*').header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
        .header('Access-Control-Allow-Headers', 'Range').header('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Disposition');
    });
    content.options(mediaPath, /** 响应文件读取的跨域预检。 */ async (_request, reply) => reply.code(204).send());
    content.route<{ Params: { ticket: string } }>({
      method: ['GET', 'HEAD'], url: mediaPath, exposeHeadRoute: false,
      /** 验证短期凭据后以流式响应返回所需字节范围。 */
      async handler(request, reply) {
        const ticket = tickets.get(request.params.ticket);
        if (!ticket || ticket.expires <= Date.now()) throw denied();
        const session = sessions.vod(ticket.owner, ticket.session);
        const node = push.playbackSource(session.sourceId);
        const controller = owners.get(session.id);
        if (!controller || node.version !== ticket.version || session.sourceId !== ticket.source) throw denied();
        const current = currentFiles.get(session.id);
        if (!ticket.download && current?.key !== request.params.ticket) throw denied();
        const signal = AbortSignal.any([request.signal, controller.signal, ...(!ticket.download && current ? [current.abort.signal] : [])]);
        /** 每次转发前复核应用权限和取消状态。 */
        const usable = () => !signal.aborted && sessions.allows(ticket.owner, 'playback');
        const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
        const { meta, stream } = await push.recordings.open(node, ticket.fileId, method, request.headers.range, signal, usable, ticket.download ? undefined : session.id);
        reply.header('Accept-Ranges', 'bytes').code(meta.status);
        if (meta.status === 416) return reply.header('Content-Range', 'bytes */' + meta.size).send();
        if (meta.status === 206) reply.header('Content-Range', `bytes ${meta.start}-${meta.end}/${meta.size}`);
        if (ticket.download) {
          const filename = encodeURIComponent(toUSVString(meta.name) + '.mp4').replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
          reply.header('Content-Disposition', "attachment; filename=recording.mp4; filename*=UTF-8''" + filename);
        }
        reply.type('video/mp4').header('Content-Length', meta.length);
        if (stream) reply.raw.once('close', () => stream.destroy());
        return reply.send(stream);
      },
    });
  });
}

/** 验证带时区的 ISO 时间边界。 */
function timestamp(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new ApiError(400, 'INVALID_INPUT', '录像时间无效');
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (day.toISOString().slice(0, 10) !== value.slice(0, 10)) throw new ApiError(400, 'INVALID_INPUT', '录像日期无效');
  return new Date(value).toISOString();
}

/** 校验不透明的文件标识。 */
function validateFileId(fileId: unknown) {
  if (typeof fileId !== 'string' || !/^[\w-]{1,100}$/.test(fileId)) throw new ApiError(400, 'INVALID_INPUT', '录像文件标识无效');
}

/** 返回权限失效时的响应。 */
function denied() { return new ApiError(403, 'PLAYBACK_DENIED', '录像回放权限无效'); }
