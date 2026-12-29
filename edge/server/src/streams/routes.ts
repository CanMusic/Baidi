import type { FastifyInstance, FastifyReply } from 'fastify';
import { Readable } from 'node:stream';
import type { VideoReceiver } from './video.js';
import type { Reachability, CameraState } from './reachability.js';
import type { Mp4Files } from './mp4.js';
import type { Distribution } from './distribution.js';
import type { Engine } from './engine.js';
import { requestContext, failureDetails } from '../core/diagnostics.js';
import { ApiError, jsonObject } from '../core/http.js';
import type { Session as RecordingSession } from '../recordings/repository.js';
import type { Recordings } from '../recordings/service.js';
import type { Playback, PlaybackMode } from './playback.js';
import { engineName, pagination, type Stream, StreamStore, validateProbe } from './store.js';
import type { Integrations } from '../integrations/store.js';
import type { PushService } from '../push/service.js';

type Token = { Params: { token: string } };

/** 注册视频源管理和播放路由，返回供设备发现使用的摘要函数。 */
export function streamRoutes(app: FastifyInstance, store: StreamStore, engine: Engine, recordings: Recordings,
  playback: Playback, deviceNetworks?: string[], push?: PushService, integrations?: Integrations, distribution?: Distribution, mp4?: Mp4Files,
  rtspUrl?: string, receiveVideo?: VideoReceiver, camera?: Reachability) {
  const summarize = catalogRoutes(app, store, engine, recordings, distribution, camera);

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
      await distribution?.sync();
      await recordings.refresh();
    } else if ((previous.pullMode !== next.pullMode || previous.rollingEnabled !== next.rollingEnabled) && next.enabled) {
      await engine.sync(requestContext(request));
      await recordings.refresh();
    }
    app.log.info({ event: 'stream.updated', sourceId: next.token, enabled: next.enabled }, 'Stream updated');
    void reply.header('Cache-Control', 'no-store');
    return summarize(next);
  });

  /** 返回删除确认和受影响的文件总数及大小。 */
  app.get<Token>('/api/streams/:token/deletion', async request => {
    const stream = store.require(request.params.token, true);
    return { confirmation: stream.generation, createdAt: stream.createdAt, ...recordings.deletionImpact(stream.token) };
  });

  /** 标记删除后关闭各类访问。失败时保留记录供后台重试。 */
  app.delete<Token>('/api/streams/:token', async (request, reply) => {
    const { confirmation } = jsonObject(request.body ?? {});
    await recordings.serial(/** 在录像队列中核对源代次并开始删除。 */ async () => {
      const stream = store.markDeleting(request.params.token, confirmation);
      await remove(stream);
    });
    return reply.code(204).send();
  });

  /** 按依赖顺序结束媒体消费者，清理磁盘后释放标识。 */
  async function remove(stream: Stream) {
    const { token, mediaFile } = stream;
    push?.sourceChanged(token, true);
    integrations?.closeSource(token);
    playback.closeStream(token);
    await distribution?.sync();
    await mp4?.cancel(token);
    await recordings.deleteSource(token);
    await engine.sync({ trigger: 'delete' });
    if (mediaFile) await mp4?.remove(mediaFile);
    camera?.remove(token);
    store.delete(token);
    app.log.info({ event: 'stream.deleted', sourceId: token }, 'Stream deleted');
  }

  /** 继续清理因 I/O 错误或关闭而中断的删除。 */
  async function finishDeletions() {
    for (const stream of store.all().filter(item => item.deleting)) {
      await recordings.serial(/** 重试前确认当前源仍处于相同的删除流程。 */ async () => {
        const current = store.get(stream.token);
        if (current?.generation !== stream.generation || !current.deleting) return;
        try { await remove(current); } catch (error) {
          app.log.warn({ event: 'stream.delete.retry', sourceId: stream.token, ...failureDetails(error) }, 'Could not complete stream deletion');
        }
      });
    }
  }

  let cleanupTimer: NodeJS.Timeout | undefined;
  app.addHook('onReady', /** 启动时恢复中断的清理并安排重试。 */ async () => {
    await finishDeletions();
    cleanupTimer = setInterval(() => void finishDeletions().catch(() => {}), 15_000).unref();
  });
  app.addHook('preClose', /** 停止删除任务的定时重试。 */ async () => { clearInterval(cleanupTimer); });

  if (mp4 && rtspUrl) {
    app.register(/** 只在 MP4 上传接口接收流式请求正文。 */ async uploads => {
      uploads.addContentTypeParser('video/mp4', /** 保留原始输入流，由磁盘写入速度控制接收。 */ (_request, stream, done) => done(null, stream));
      uploads.post<{ Body: Readable; Querystring: Record<string, string> }>('/api/streams/mp4', /** 接收文件和新视频源参数。 */ async (request, reply) => {
        const source = request.body;
        if (!(source instanceof Readable)) throw new ApiError(415, 'INVALID_MEDIA_TYPE', 'Provide a video/mp4 request body.');
        const controller = uploadController(reply);
        const { token, name, pullMode, enabled, rollingEnabled } = request.query;
        if (!token || !name || (enabled !== undefined && !['true', 'false'].includes(enabled)) ||
            (rollingEnabled !== undefined && !['true', 'false'].includes(rollingEnabled))) {
          throw new ApiError(400, 'INVALID_INPUT', 'Invalid stream settings.');
        }
        const options = { token, name, pullMode: pullMode ?? 'on-demand', enabled: enabled !== 'false', rollingEnabled: rollingEnabled === 'true' };
        if (store.get(token)) throw new ApiError(409, 'TOKEN_EXISTS', 'This token is already in use.');
        const stream = await mp4.save(token, source, Number(request.headers['content-length']), controller, /** 验证候选文件能出帧后再创建源。 */ async file => {
          await engine.verifyVideo({ transport: 'tcp', rtspUrl: '', mediaFile: file }, rtspUrl, controller.signal, receiveVideo);
          controller.signal.throwIfAborted();
          return store.create(options, file);
        });
        await engine.sync(requestContext(request));
        await distribution?.sync();
        await recordings.refresh();
        return reply.code(201).send(summarize(stream));
      });
      uploads.put<Token & { Body: Readable }>('/api/streams/:token/mp4', /** 使用新文件替换已有 MP4。 */ async (request, reply) => {
        const source = request.body;
        if (!(source instanceof Readable)) throw new ApiError(415, 'INVALID_MEDIA_TYPE', 'Provide a video/mp4 request body.');
        const current = store.require(request.params.token);
        if (!current.mediaFile) throw new ApiError(400, 'INVALID_INPUT', 'This stream does not use an MP4 file.');
        const controller = uploadController(reply);
        const stream = await mp4.save(current.token, source, Number(request.headers['content-length']), controller, /** 核对原文件版本后提交已验证的替换文件。 */ async file => {
          await engine.verifyVideo({ transport: 'tcp', rtspUrl: '', mediaFile: file }, rtspUrl, controller.signal, receiveVideo);
          controller.signal.throwIfAborted();
          return store.replaceMedia(current, file);
        });
        playback.closeStream(stream.token);
        integrations?.closeSource(stream.token);
        push?.sourceChanged(stream.token, false, true);
        await engine.sync(requestContext(request));
        await distribution?.sync();
        await recordings.refresh();
        await mp4.remove(current.mediaFile);
        return summarize(stream);
      });
    });
  }
  app.get<Token>('/api/streams/:token/camera-history', /** 返回指定视频源的端口检测历史。 */ async request => {
    store.require(request.params.token);
    return { items: camera?.history(request.params.token) ?? [] };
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
function catalogRoutes(app: FastifyInstance, store: StreamStore, engine: Engine, recordings: Recordings, distribution?: Distribution, camera?: Reachability) {
  /** 合并视频源、播放状态和当前录像信息。 */
  function summarize(stream: Stream, sessions = recordings.sessions(stream.token)) {
    const recordingState = sessions.some(item => item.status === 'recording') ? 'recording' : sessions.length ? 'pending' : 'idle';
    const manualRecordingId = sessions.find(item => item.kind === 'manual')?.id ?? null;
    const { mediaFile, generation: _generation, ...fields } = stream;
    return { ...fields, cameraState: camera?.status(stream) ?? 'unknown', sourceType: mediaFile ? 'mp4' : 'rtsp', rtspClients: distribution?.connections(stream.token).length, status: engine.status(stream), recordingCount: sessions.length, recordingState, manualRecordingId };
  }

  /** 按状态筛选并分页返回视频源。 */
  app.get<{ Querystring: Record<string, unknown> }>('/api/streams', async (request, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const { q, page, pageSize, favorite, enabled, state, recordingState, cameraState } = streamQuery(request.query);
    const sessionsByToken = groupSessions(recordings.sessions());
    const favorites = store.favorites();
    const matches = store.matching(q).map(/** 合并播放、连接和收藏状态。 */ stream => ({
      ...summarize(stream, sessionsByToken.get(stream.token) ?? []),
      kind: 'local' as const, nodeId: null, nodeName: null, nodeConnected: null,
      connected: engine.online, playable: stream.enabled && engine.available(stream), favorite: favorites.has(stream.token),
    })).filter(/** 同时应用收藏、启用、拉流和录像条件。 */ item =>
      (!cameraState || item.cameraState === cameraState) &&
      (!favorite || String(item.favorite) === favorite) &&
      (!enabled || String(item.enabled) === enabled) &&
      (!state || (state === 'not-pulling' ? item.status.state !== 'pulling' : item.status.state === state)) &&
      (!recordingState || (recordingState === 'not-recording' ? item.recordingState !== 'recording' : item.recordingState === recordingState)));
    const order: Record<CameraState, number> = { online: 0, offline: 1, unknown: 2, disabled: 3 };
    matches.sort(/** 按在线状态分组，组内按收藏、名称和标识排序。 */ (a, b) =>
      order[a.cameraState as CameraState] - order[b.cameraState as CameraState] || Number(b.favorite) - Number(a.favorite) ||
      a.name.localeCompare(b.name, 'zh-Hans') || a.token.localeCompare(b.token));
    return { items: matches.slice((page - 1) * pageSize, page * pageSize), total: matches.length, page, pageSize };
  });

  /** 导出可迁移的视频源字段。 */
  app.get('/api/streams/config/export', async (_request, reply) => {
    const streams = store.matching('').filter(stream => !stream.mediaFile && !stream.deleting).map(/** 仅导出可迁移的配置字段。 */ ({ token, name, rtspUrl, enabled, transport, pullMode, rollingEnabled }) => ({
      token, name, rtspUrl, enabled, transport, pullMode, ...(rollingEnabled ? { rollingEnabled: true } : {}),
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
    await distribution?.sync();
    void reply.header('Cache-Control', 'no-store').code(201).send(summarize(stream));
  });

  /** 读取单路视频源及录像摘要。 */
  app.get<Token>('/api/streams/:token', async (request, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return summarize(store.require(request.params.token, true));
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
    cameraState: filterValue(filters.cameraState, ['online', 'offline', 'unknown', 'disabled']),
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

/** 当上传者断开响应连接时取消仍在进行的校验和转码。 */
function uploadController(reply: FastifyReply) {
  const controller = new AbortController();
  reply.raw.once('close', /** 正文读完后仍需等待校验和转码。 */ () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller;
}
