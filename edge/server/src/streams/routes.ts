import type { FastifyInstance } from 'fastify';
import type { Engine } from './engine.js';
import { requestContext } from '../core/diagnostics.js';
import { ApiError } from '../core/http.js';
import type { Session as RecordingSession } from '../recordings/repository.js';
import type { Recordings } from '../recordings/service.js';
import type { Playback, PlaybackMode } from './playback.js';
import { engineName, pagination, type Stream, StreamStore, validateProbe } from './store.js';
import type { Integrations } from '../integrations/store.js';
import type { PushService } from '../push/service.js';

type Token = { Params: { token: string } };

/** 注册视频源管理和播放路由，返回供设备发现使用的摘要函数。 */
export function streamRoutes(app: FastifyInstance, store: StreamStore, engine: Engine, recordings: Recordings,
  playback: Playback, deviceNetworks?: string[], push?: PushService, integrations?: Integrations) {
  const summarize = catalogRoutes(app, store, engine, recordings);

  /** 更新收藏或连接参数，按需重建媒体连接。 */
  app.put<Token>('/api/streams/:token', async (request, reply) => {
    const favorite = favoriteInput(request.body);
    if (favorite !== undefined) {
      const token = request.params.token;
      store.require(token);
      store.setFavorite(token, favorite);
      app.log.info({ event: 'stream.favorite', sourceId: token, favorite }, 'Stream favorite updated');
      void reply.header('Cache-Control', 'no-store');
      return { favorite };
    }
    const previous = store.require(request.params.token);
    const next = store.update(previous, request.body);
    const mediaChanged = previous.enabled !== next.enabled || engineName(previous) !== engineName(next);
    push?.sourceChanged(next.token, false, mediaChanged);
    // 连接参数变化时先关闭旧播放，再同步引擎并刷新录像。
    if (mediaChanged) {
      if (!next.enabled) integrations?.closeSource(next.token);
      playback.closeStream(next.token);
      await engine.sync(requestContext(request));
      await recordings.refresh();
    } else if (previous.pullMode !== next.pullMode && next.enabled) {
      await engine.sync(requestContext(request));
    }
    app.log.info({ event: 'stream.updated', sourceId: next.token, enabled: next.enabled }, 'Stream updated');
    void reply.header('Cache-Control', 'no-store');
    return summarize(next);
  });

  /** 删除视频源并结束关联的播放和推流。 */
  app.delete<Token>('/api/streams/:token', async (request, reply) => {
    const { token } = store.require(request.params.token);
    store.delete(token);
    push?.sourceChanged(token, true);
    integrations?.closeSource(token);
    playback.closeStream(token);
    app.log.info({ event: 'stream.deleted', sourceId: token }, 'Stream deleted');
    await engine.sync(requestContext(request));
    await recordings.refresh();
    void reply.code(204).send();
  });

  mediaRoutes(app, store, engine, playback, deviceNetworks);
  return summarize;
}

/** 区分收藏更新和视频源配置更新，拒绝同时修改两类字段。 */
function favoriteInput(body: unknown) {
  if (!body || typeof body !== 'object' || !('favorite' in body) || body.favorite === undefined) return;
  if (typeof body.favorite !== 'boolean' || Object.keys(body).some(key => key !== 'favorite')) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid favorite status.');
  }
  return body.favorite;
}

/** 注册视频源目录的查询、导出和新增接口，复用同一套状态摘要。 */
function catalogRoutes(app: FastifyInstance, store: StreamStore, engine: Engine, recordings: Recordings) {
  /** 合并视频源、播放状态和当前录像信息。 */
  function summarize(stream: Stream, sessions = recordings.sessions(stream.token)) {
    const recordingState = sessions.some(item => item.status === 'recording') ? 'recording' : sessions.length ? 'pending' : 'idle';
    const manualRecordingId = sessions.find(item => item.kind === 'manual')?.id ?? null;
    return { ...stream, status: engine.status(stream), recordingCount: sessions.length, recordingState, manualRecordingId };
  }

  /** 按状态筛选并分页返回视频源。 */
  app.get<{ Querystring: Record<string, unknown> }>('/api/streams', async (request, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const { q, page, pageSize, favorite, enabled, state, recordingState } = streamQuery(request.query);
    const sessionsByToken = groupSessions(recordings.sessions());
    const favorites = store.favorites();
    const matches = store.matching(q).map(/** 合并播放、连接和收藏状态。 */ stream => ({
      ...summarize(stream, sessionsByToken.get(stream.token) ?? []),
      kind: 'local' as const, nodeId: null, nodeName: null, nodeConnected: null,
      connected: engine.online, playable: stream.enabled && engine.available(stream), favorite: favorites.has(stream.token),
    })).filter(/** 同时应用收藏、启用、拉流和录像条件。 */ item =>
      (!favorite || String(item.favorite) === favorite) &&
      (!enabled || String(item.enabled) === enabled) &&
      (!state || (state === 'not-pulling' ? item.status.state !== 'pulling' : item.status.state === state)) &&
      (!recordingState || (recordingState === 'not-recording' ? item.recordingState !== 'recording' : item.recordingState === recordingState)));
    matches.sort(/** 收藏优先，同名记录按标识稳定排序。 */ (a, b) => Number(b.favorite) - Number(a.favorite) ||
      a.name.localeCompare(b.name, 'zh-Hans') || a.token.localeCompare(b.token));
    return { items: matches.slice((page - 1) * pageSize, page * pageSize), total: matches.length, page, pageSize };
  });

  /** 导出可迁移的视频源字段。 */
  app.get('/api/streams/config/export', async (_request, reply) => {
    const streams = store.matching('').map(/** 仅导出可迁移的配置字段。 */ ({ token, name, rtspUrl, enabled, transport, pullMode }) => ({
      token, name, rtspUrl, enabled, transport, pullMode,
    }));
    app.log.info({ event: 'stream.exported', count: streams.length }, 'Stream configuration exported');
    void reply.header('Cache-Control', 'no-store');
    return { version: 1, streams };
  });

  /** 创建视频源并同步到媒体引擎。 */
  app.post('/api/streams', async (request, reply) => {
    const stream = store.create(request.body);
    app.log.info({ event: 'stream.created', sourceId: stream.token }, 'Stream created');
    await engine.sync(requestContext(request));
    void reply.header('Cache-Control', 'no-store').code(201).send(summarize(stream));
  });

  /** 读取单路视频源及录像摘要。 */
  app.get<Token>('/api/streams/:token', async (request, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return summarize(store.require(request.params.token));
  });
  return summarize;
}

/** 注册管理端的视频源探测、状态查询和实时播放接口。 */
function mediaRoutes(app: FastifyInstance, store: StreamStore, engine: Engine, playback: Playback, deviceNetworks?: string[]) {
  /** 使用临时参数测试视频源。 */
  app.post<Token>('/api/streams/:token/test', async request => {
    const stream = store.require(request.params.token);
    return engine.probe(stream, validateProbe(request.body, deviceNetworks), requestContext(request));
  });

  /** 读取最近一次媒体采样状态。 */
  app.get<Token>('/api/streams/:token/status', async request => {
    return engine.status(store.require(request.params.token));
  });

  /** 播放前确认视频源已启用且引擎可用。 */
  function playStream(token: string) {
    const stream = store.require(token);
    if (!stream.enabled) throw new ApiError(403, 'STREAM_DISABLED', 'This stream is disabled.');
    if (!engine.available(stream)) throw new ApiError(503, 'ENGINE_UNAVAILABLE', 'The streaming engine is still starting.');
    return stream;
  }

  for (const mode of ['rtc', 'mse'] satisfies PlaybackMode[]) {
    /** 升级连接后再次核对视频源可用性。 */
    app.get<Token>(`/api/play/:token/${mode}`, {
      websocket: true,
      /** 在协议升级前检查本次连接的访问条件。 */
      preValidation: async request => {
        playStream(request.params.token);
      },
    }, (socket, request) => {
      // 从异步校验到连接升级之间，视频源可能已经变化。
      try {
        const stream = playStream(request.params.token);
        playback.attach(stream.token, mode, socket, engine.websocket(stream));
      } catch {
        socket.close(4001, 'Stream is no longer available');
      }
    });
  }
}

/** 一次性校验视频源列表的分页和筛选条件。 */
function streamQuery(filters: Record<string, unknown>) {
  const paging = pagination(filters);
  filterValue(filters.kind, ['local']);
  return {
    ...paging,
    favorite: filterValue(filters.favorite, ['true', 'false']),
    enabled: filterValue(filters.enabled, ['true', 'false']),
    state: filterValue(filters.state, ['disabled', 'idle', 'pulling', 'unavailable', 'not-pulling']),
    recordingState: filterValue(filters.recordingState, ['idle', 'pending', 'recording', 'not-recording']),
  };
}

/** 按视频源整理录像会话，避免列表逐行查询。 */
function groupSessions(sessions: RecordingSession[]) {
  const groups = new Map<string, RecordingSession[]>();
  for (const session of sessions) {
    const group = groups.get(session.token);
    if (group) group.push(session);
    else groups.set(session.token, [session]);
  }
  return groups;
}

/** 只接受允许的筛选值。 */
function filterValue(value: unknown, allowed: string[]) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid stream status filter.');
  }
  return value;
}
