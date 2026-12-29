import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { toUSVString } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { ApiError } from '../core/http.js';
import { pagination } from '../streams/store.js';
import { fields, invalid, nameOf, tokenOf } from './schedule.js';
import type { RecordingFile } from './repository.js';
import { byteRange, dateBound, dayBounds, publicFile } from './content.js';
import type { Recordings } from './service.js';

type Id = { Params: { id: string } };
const base = '/api/recordings';
/** 注册录像会话、滚动开关及文件访问接口。 */
export function recordingRoutes(app: FastifyInstance, recordings: Recordings) {
  /** 按来源查询录像会话。 */
  app.get(base + '/sessions', async request => {
    const { token } = fields(request.query);
    return { items: recordings.sessions(token === undefined ? undefined : tokenOf(token))
      .map(({ gapStartedAt: _gap, ...session }) => session) };
  });
  /** 创建手动录像。 */
  app.post(base + '/sessions', async (request, reply) =>
    reply.code(201).send(await recordings.startManual(tokenOf(fields(request.body).token))));
  /** 停止指定录像会话。 */
  app.post<Id>(base + '/sessions/:id/stop', async (request, reply) => {
    await recordings.stop(request.params.id);
    return reply.code(204).send();
  });

  /** 原子启停一组滚动录像任务。 */
  app.put(base + '/rolling', { bodyLimit: 128 * 1024 }, async request => {
    const { tokens, enabled } = fields(request.body);
    if (!Array.isArray(tokens) || !tokens.length || tokens.length > 1000 || typeof enabled !== 'boolean') invalid('Select streams and a rolling recording status.');
    return recordings.setRolling([...new Set(tokens.map(tokenOf))], enabled);
  });

  fileRoutes(app, recordings);
}

/** 注册录像文件的查询、管理和分段读取接口。 */
function fileRoutes(app: FastifyInstance, recordings: Recordings) {
  const { repo, files } = recordings;
  /** 定位指定录像文件，缺失时返回业务错误。 */
  function requireFile(id: string) {
    const file = repo.get<RecordingFile>('file', id);
    if (!file || file.deleting) throw new ApiError(404, 'FILE_NOT_FOUND', 'Recording file not found.');
    return file;
  }

  /** 按筛选条件分页读取录像文件。 */
  app.get(base + '/files', async request => {
    const { q, page, pageSize } = pagination(request.query);
    const { token, kind, from: rawFrom, to: rawTo, history, date } = fields(request.query);
    if (kind !== undefined && kind !== 'manual' && kind !== 'scheduled' && kind !== 'rolling') invalid('Invalid recording type.');
    const { from, to } = date === undefined ? { from: dateBound(rawFrom), to: dateBound(rawTo) } : dayBounds(date, recordings.timeZone);
    if (from && to && from >= to) invalid('The start time must be earlier than the end time.');
    if (history !== undefined && !['true', 'false'].includes(String(history))) invalid('Invalid history filter.');
    const result = repo.filePage(q, token === undefined ? '' : tokenOf(token), page, pageSize, { kind, from, to, linked: history === undefined ? undefined : history === 'false' });
    return { ...result, from, to, timeZone: recordings.timeZone, items: result.items.map(publicFile) };
  });
  /** 更新录像文件名称。 */
  app.patch<Id>(base + '/files/:id', async request => recordings.serial(/** 串行保存文件名称以避免并发覆盖。 */ async () => {
    const next = { ...requireFile(request.params.id), name: nameOf(fields(request.body).name) };
    repo.save('file', next);
    return publicFile(next);
  }));
  /** 删除录像及其索引。 */
  app.delete<Id>(base + '/files/:id', async (request, reply) => {
    await recordings.serial(() => files.remove(requireFile(request.params.id)));
    return reply.code(204).send();
  });
  /** 取得或延长当前本地播放器对文件的占用。 */
  app.post<Id>(base + '/files/:id/hold', async request => recordings.serial(/** 在清理任务开始前登记本地播放占用。 */ async () => {
    const { owner = randomUUID() } = fields(request.body ?? {});
    if (typeof owner !== 'string' || !/^[a-f0-9-]{36}$/.test(owner)) invalid('Invalid playback identifier.');
    files.hold('local:' + owner, requireFile(request.params.id));
    return { owner };
  }));
  /** 释放本地播放器当前文件。 */
  app.delete<Id>(base + '/holds/:id', async (request, reply) => {
    files.release('local:' + request.params.id);
    return reply.code(204).send();
  });
  app.route<Id>({ method: ['GET', 'HEAD'], url: base + '/files/:id/content', exposeHeadRoute: false,
    /** 处理文件读取和分段响应。 */
    async handler(request, reply) {
      const { file, lease } = await recordings.serial(/** 检查文件状态并取得读取权。 */ async () => {
        const file = requireFile(request.params.id);
        return { file, lease: files.acquire(file) };
      });
      const path = files.pathOf(file);
      const metadata = await stat(path).catch(/** 将磁盘文件缺失转换为资源错误。 */ (error: NodeJS.ErrnoException) => {
        lease.release();
        if (error.code === 'ENOENT') throw new ApiError(404, 'FILE_NOT_FOUND', 'Recording file not found.');
        throw error;
      });
      const { size } = metadata;
      reply.header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, no-store');
      const range = request.headers.range ? byteRange(request.headers.range, size) : undefined;
      if (range === null) {
        lease.release();
        return reply.code(416).header('Content-Range', 'bytes */' + size).send();
      }
      if (range) reply.code(206).header('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size);
      if (fields(request.query).download === 'true') {
        const filename = encodeURIComponent(toUSVString(file.name) + '.mp4').replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
        reply.header('Content-Disposition', "attachment; filename=recording.mp4; filename*=UTF-8''" + filename);
      }
      reply.type('video/mp4').header('Content-Length', range ? range.end - range.start + 1 : size);
      if (request.method === 'HEAD') {
        lease.release();
        return reply.send();
      }
      const stream = createReadStream(path, { ...range, signal: lease.signal });
      stream.once('close', lease.release);
      reply.raw.once('close', () => stream.destroy());
      return reply.send(stream);
    },
  });
}
