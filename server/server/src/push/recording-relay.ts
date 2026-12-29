import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { ApiError } from '../core/http.js';
import type { Peer } from './control.js';
import type { Published } from './index.js';

type NodeSource = { source: Published; peer: Peer; version: string };
type Metadata = { status: number; start: number; end: number; size: number; length: number; name: string };
type Pending = {
  id: string; peer: Peer; sourceId: string; nodeId: string; token: string; method?: 'GET' | 'HEAD';
  timer?: NodeJS.Timeout; stream?: PassThrough; meta?: Metadata; offset: number; writing: boolean;
  resolve: (value: unknown) => void; reject: (reason: unknown) => void; usable: () => boolean;
  abort: AbortController; signal: AbortSignal; cancel: () => void;
};

const chunkSize = 1024 * 1024;

/** 在 Edge 和浏览器之间关联回放请求并控制在途数据。 */
export class RecordingRelay {
  private readonly pending = new Map<string, Pending>();

  /** 通过当前控制连接获取一页已授权的录像。 */
  list(node: NodeSource, fields: object, signal: AbortSignal, usable: () => boolean) {
    return this.start(node, 'recordings.list', fields, signal, usable);
  }

  /** 读取文件头并创建用于流式转发的响应。 */
  async open(node: NodeSource, fileId: string, method: 'GET' | 'HEAD', range: string | undefined,
    signal: AbortSignal, usable: () => boolean, session?: string) {
    return await this.start(node, 'recordings.read', { fileId, method, range, session }, signal, usable) as
      { meta: Metadata; stream?: PassThrough };
  }

  /** 接收当前节点对元数据、文件头和异常状态的响应。 */
  message(peer: Peer, input: Record<string, unknown>) {
    const read = typeof input.requestId === 'string' && this.pending.get(input.requestId);
    if (!read || read.peer !== peer) return;
    if (!read.usable()) return this.finish(read, errorFor(403));
    if (input.type === 'recordings.error') return this.finish(read, errorFor(Number(input.status)));
    if (!read.method && input.type === 'recordings.listed' && Array.isArray(input.items)) {
      const { items, page, pageSize, total, timeZone, from, to } = input;
      read.resolve({ items, page, pageSize, total, timeZone, from, to });
      return this.finish(read);
    }
    if (input.type !== 'recordings.opened' || !read.method || read.meta) return;
    const meta = parseMetadata(input);
    if (!meta) return this.finish(read, errorFor(503));
    read.meta = meta;
    if (read.method === 'HEAD' || !meta.length) {
      read.resolve({ meta });
      return this.finish(read);
    }
    const stream = read.stream = new PassThrough({ highWaterMark: 64 * 1024 });
    stream.on('error', () => {});
    stream.once('close', () => this.finish(read, errorFor(503)));
    read.offset = meta.start;
    this.timeout(read, 30_000);
    read.resolve({ meta, stream });
    peer.send({ type: 'recordings.accept', requestId: read.id });
  }

  /** 读取请求正文前校验临时凭据和下一个允许的偏移。 */
  authorize(id: string, offset: string, authorization?: string) {
    const read = this.pending.get(id);
    if (read && !read.usable()) this.finish(read, errorFor(403));
    const provided = Buffer.from(authorization ?? '');
    const expected = Buffer.from('Bearer ' + (read?.token ?? ''));
    if (!read?.stream || !read.meta || read.abort.signal.aborted || read.writing ||
        offset !== String(read.offset) || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      throw new ApiError(403, 'RECORDING_UPLOAD_DENIED', '录像回传凭据或偏移无效');
    }
    return { read, stream: read.stream, meta: read.meta };
  }

  /** 等待下游接收本块再确认，同一请求只允许一个在途块。 */
  async write(id: string, offset: string, authorization: string | undefined, data: Buffer) {
    const { read, stream, meta } = this.authorize(id, offset, authorization);
    const size = Math.min(chunkSize, meta.end - read.offset + 1);
    if (data.length !== size || !size) throw new ApiError(400, 'INVALID_RECORDING_BLOCK', '录像块长度无效');
    read.writing = true;
    try {
      this.timeout(read, 30_000);
      if (!stream.write(data)) await once(stream, 'drain', { signal: read.abort.signal });
      if (read.abort.signal.aborted || !read.usable()) throw errorFor(403);
      read.offset += data.length;
      if (read.offset > meta.end) {
        this.finish(read);
        stream.end();
      }
    } catch {
      this.finish(read, errorFor(503));
      throw errorFor(503);
    } finally {
      read.writing = false;
    }
  }

  /** 终止旧连接上的全部请求。 */
  disconnect(peer: Peer) {
    for (const read of this.pending.values()) if (read.peer === peer) this.finish(read, errorFor(503));
  }

  /** 终止已被撤销来源的全部请求。 */
  closeSource(sourceId: string) {
    for (const read of this.pending.values()) if (read.sourceId === sourceId) this.finish(read, errorFor(403));
  }

  /** 为本次请求分配临时标识和独立的传输预算。 */
  private start({ source, peer, version }: NodeSource, type: string, fields: object, signal: AbortSignal, usable: () => boolean) {
    if (!usable()) throw errorFor(403);
    signal.throwIfAborted();
    if (this.pending.size >= 64 || [...this.pending.values()].filter(item => item.nodeId === source.nodeId).length >= 8) {
      throw new ApiError(429, 'RECORDING_CAPACITY', '录像读取已达并发上限');
    }
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    return new Promise<unknown>(/** 登记待处理的录像请求及超时处理。 */ (resolve, reject) => {
      const read: Pending = { id, token, peer, sourceId: source.id, nodeId: source.nodeId, resolve, reject, usable, signal,
        method: (fields as { method?: Pending['method'] }).method, offset: 0, writing: false, abort: new AbortController(),
        cancel: /** 读取方离开时终止上游请求。 */ () => this.finish(read, errorFor(503)) };
      this.pending.set(id, read);
      signal.addEventListener('abort', read.cancel, { once: true });
      this.timeout(read, 10_000);
      peer.send({ ...fields, type, requestId: id, token: source.localId, version, uploadToken: token });
    });
  }

  /** 回收超时的列表或文件读取。 */
  private timeout(read: Pending, ms: number) {
    clearTimeout(read.timer);
    read.timer = setTimeout(() => this.finish(read, errorFor(504)), ms).unref();
  }

  /** 回收请求状态并通知 Edge 停止失败的读取。 */
  private finish(read: Pending, error?: ApiError) {
    if (!this.pending.delete(read.id)) return;
    clearTimeout(read.timer);
    read.signal.removeEventListener('abort', read.cancel);
    if (!error) return;
    read.abort.abort();
    read.reject(error);
    read.stream?.destroy(error);
    read.peer.send({ type: 'recordings.cancel', requestId: read.id });
  }
}

/** 校验 Edge 返回的 HTTP 范围和长度。 */
function parseMetadata(input: Record<string, unknown>): Metadata | undefined {
  const { status, start, end, size, length, name } = input;
  if (typeof status !== 'number' || ![200, 206, 416].includes(status) ||
      typeof start !== 'number' || typeof end !== 'number' || typeof size !== 'number' || typeof length !== 'number' ||
      ![start, end, size, length].every(Number.isSafeInteger) || size < 0 || length < 0 ||
      typeof name !== 'string' || name.length > 250) return;
  if (status === 416 ? length !== 0 : start < 0 || end !== start + length - 1 || end >= size ||
      (status === 200 && (start !== 0 || length !== size))) return;
  return { status, start, end, size, length, name };
}

/** 将边缘节点错误映射为稳定的业务响应。 */
function errorFor(status: number) {
  if (status === 400) return new ApiError(400, 'INVALID_RECORDING_REQUEST', '录像请求无效');
  if (status === 403) return new ApiError(403, 'PLAYBACK_DENIED', '录像回放权限无效');
  if (status === 404) return new ApiError(404, 'FILE_NOT_FOUND', '录像文件不存在');
  if (status === 504) return new ApiError(504, 'EDGE_TIMEOUT', '等待 Edge 录像响应超时');
  return new ApiError(503, 'RECORDING_UNAVAILABLE', '录像暂不可读取');
}
