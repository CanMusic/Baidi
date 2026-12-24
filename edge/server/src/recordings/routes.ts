import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { toUSVString } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { ApiError } from '../core/http.js';
import { pagination } from '../streams/store.js';
import { fields, invalid, nameOf, planInput, tokenOf } from './schedule.js';
import type { RecordingFile } from './repository.js';
import type { Plan } from './schedule.js';
import type { Recordings } from './service.js';

type Id = { Params: { id: string } };
const base = '/api/recordings';
/** 返回允许客户端查看的录像文件信息。 */
const publicFile = ({ attemptId: _attempt, basename: _basename, kind = null, ...file }: RecordingFile) => ({ ...file, kind });

/** 注册录像会话、计划及文件访问接口。 */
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

  /** 读取计划及调度时区。 */
  app.get(base + '/plans', async () => ({ items: recordings.repo.list<Plan>('plan'), timeZone: recordings.timeZone }));
  /** 创建单个录像计划。 */
  app.post(base + '/plans', async (request, reply) => reply.code(201).send(await recordings.savePlan(planInput(request.body))));
  /** 批量创建录像计划。 */
  app.post(base + '/plans/batch', async (request, reply) => {
    const input = fields(request.body);
    if (!Array.isArray(input.tokens) || !input.tokens.length) invalid('Select at least one stream.');
    const tokens = [...new Set(input.tokens.map(tokenOf))];
    const plan = planInput({ ...input, token: tokens[0] });
    const items = await recordings.createPlans(tokens.map(token => ({ ...plan, token })));
    return reply.code(201).send({ items });
  });
  /** 更新计划的执行参数。 */
  app.put<Id>(base + '/plans/:id', async request => recordings.savePlan(planInput(request.body), request.params.id));
  /** 切换计划启用状态。 */
  app.patch<Id>(base + '/plans/:id', async request => {
    const input = fields(request.body);
    if (Object.keys(input).some(key => key !== 'enabled')) invalid('Only enabled status is accepted.');
    if (typeof input.enabled !== 'boolean') invalid('Enabled status must be a Boolean.');
    return recordings.setPlanEnabled(request.params.id, input.enabled);
  });
  /** 移除录像计划。 */
  app.delete<Id>(base + '/plans/:id', async (request, reply) => {
    await recordings.deletePlan(request.params.id);
    return reply.code(204).send();
  });

  fileRoutes(app, recordings);
}

/** 注册录像文件的查询、管理和分段读取接口。 */
function fileRoutes(app: FastifyInstance, recordings: Recordings) {
  const { repo, files } = recordings;
  /** 定位指定录像文件，缺失时返回业务错误。 */
  function requireFile(id: string) {
    const file = repo.get<RecordingFile>('file', id);
    if (!file) throw new ApiError(404, 'FILE_NOT_FOUND', 'Recording file not found.');
    return file;
  }

  /** 按筛选条件分页读取录像文件。 */
  app.get(base + '/files', async request => {
    const { q, page, pageSize } = pagination(request.query);
    const { token, kind, from: rawFrom, to: rawTo } = fields(request.query);
    if (kind !== undefined && kind !== 'manual' && kind !== 'scheduled') invalid('Invalid recording type.');
    const from = dateBound(rawFrom);
    const to = dateBound(rawTo);
    if (from && to && from >= to) invalid('The start time must be earlier than the end time.');
    const result = repo.filePage(q, token === undefined ? '' : tokenOf(token), page, pageSize, { kind, from, to });
    return { ...result, items: result.items.map(publicFile) };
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
  app.route<Id>({ method: ['GET', 'HEAD'], url: base + '/files/:id/content', exposeHeadRoute: false,
    /** 处理文件读取和分段响应。 */
    async handler(request, reply) {
      const file = requireFile(request.params.id);
      const path = files.pathOf(file);
      const metadata = await stat(path).catch(/** 将磁盘文件缺失转换为资源错误。 */ (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') throw new ApiError(404, 'FILE_NOT_FOUND', 'Recording file not found.');
        throw error;
      });
      const { size } = metadata;
      reply.header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, no-store');
      const range = request.headers.range ? byteRange(request.headers.range, size) : undefined;
      if (range === null) return reply.code(416).header('Content-Range', 'bytes */' + size).send();
      if (range) reply.code(206).header('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size);
      if (fields(request.query).download === 'true') {
        const filename = encodeURIComponent(toUSVString(file.name) + '.mp4').replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
        reply.header('Content-Disposition', "attachment; filename=recording.mp4; filename*=UTF-8''" + filename);
      }
      reply.type('video/mp4').header('Content-Length', range ? range.end - range.start + 1 : size);
      return request.method === 'HEAD' ? reply.send() : reply.send(createReadStream(path, range));
    },
  });
}

/** 校验录像查询使用的时间边界。 */
function dateBound(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    invalid('Recording timestamps must be in ISO 8601 format and include a time zone.');
  }
  const instant = new Date(value);
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(instant.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    invalid('Invalid recording timestamp.');
  }
  const utc = instant.toISOString();
  if (utc.length !== 24) invalid('Recording timestamp is out of range.');
  return utc;
}

/** 解析可满足的字节范围，供回放跳转使用。 */
function byteRange(input: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(input);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}
