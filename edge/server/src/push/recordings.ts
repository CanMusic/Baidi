import { open } from 'node:fs/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import type { WebSocket } from 'ws';
import { ApiError } from '../core/http.js';
import { byteRange, dateBound, dayBounds, publicFile } from '../recordings/content.js';
import type { RecordingFile } from '../recordings/repository.js';
import type { Recordings } from '../recordings/service.js';
import { secret, uuid, type PushConfig } from './store.js';

const chunkSize = 1024 * 1024;

type Pending = { socket: WebSocket; token: string; version: string; abort: AbortController; acknowledge?: () => void };

/** 处理一个 Cloud 目标的远程录像查询与文件回传。 */
export class RemoteRecordings {
  private readonly holds = new Map<string, { token: string; version: string; expires: number; fileId: string }>();
  private readonly pending = new Map<string, Pending>();

  /** 使用当前连接和目标授权检查所有操作。 */
  constructor(private readonly id: string, private readonly recordings: Recordings | undefined, private readonly config: () => PushConfig,
    private readonly allowed: (token: string, version: string) => boolean, private readonly send: (message: object) => void) {}

  /** 分发录像控制消息，同一请求只允许一次读取。 */
  handle(input: Record<string, unknown>, socket: WebSocket) {
    const { type, requestId, token, version } = input;
    if (typeof type !== 'string' || !type.startsWith('recordings.')) return false;
    if (type === 'recordings.release' || type === 'recordings.keep') {
      const { session } = input;
      if (typeof session !== 'string') return true;
      const hold = this.holds.get(session);
      if (type === 'recordings.release') this.release(session);
      else if (hold && hold.fileId === input.fileId && this.allowed(hold.token, hold.version)) {
        const file = this.recordings?.repo.get<RecordingFile>('file', String(input.fileId));
        if (file?.linked && file.token === hold.token && !file.deleting) {
          this.recordings?.files.hold(this.id + ':' + session, file);
          hold.expires = Date.now() + 95_000;
        }
      }
      return true;
    }
    if (typeof requestId !== 'string' || !uuid.test(requestId)) return true;
    const pending = this.pending.get(requestId);
    if (type === 'recordings.cancel') {
      if (pending?.socket === socket) this.cancel(requestId, pending);
      return true;
    }
    if (type === 'recordings.accept') {
      if (pending?.socket === socket) pending.acknowledge?.();
      return true;
    }
    if (pending || !this.recordings) return true;
    if (typeof token !== 'string' || typeof version !== 'string' || !this.allowed(token, version)) {
      this.send({ type: 'recordings.error', requestId, status: 403 });
      return true;
    }
    if (type === 'recordings.list') {
      try {
        const timeZone = this.recordings.timeZone;
        const { from, to } = input.date === undefined ? { from: dateBound(input.from), to: dateBound(input.to) } : dayBounds(input.date, timeZone);
        const kind = input.kind;
        const page = Number(input.page);
        const pageSize = Number(input.pageSize);
        if ((from && to && from >= to) || (kind !== undefined && kind !== 'rolling' && kind !== 'manual') ||
            !Number.isInteger(page) || page < 1 || page > 1_000_000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
          throw new ApiError(400, 'INVALID_INPUT', 'Invalid recording query.');
        }
        const result = this.recordings.repo.filePage('', token, page, pageSize, { from, to, kind, linked: true });
        this.send({ type: 'recordings.listed', requestId, ...result, from, to, timeZone, items: result.items.map(publicFile) });
      } catch (error) {
        this.send({ type: 'recordings.error', requestId, status: error instanceof ApiError ? error.status : 503 });
      }
      return true;
    }
    if (type !== 'recordings.read') return true;
    if (this.pending.size >= 8) {
      this.send({ type: 'recordings.error', requestId, status: 503 });
      return true;
    }
    const read = { socket, token, version, abort: new AbortController() };
    this.pending.set(requestId, read);
    void this.read(requestId, read, input).catch(/** 仅向仍在等待的请求报告读取错误。 */ error => {
      if (this.pending.get(requestId) === read) {
        const status = error instanceof ApiError ? error.status : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 503;
        this.send({ type: 'recordings.error', requestId, status });
      }
    }).finally(/** 回收已结束的传输并避免影响重试。 */ () => {
      if (this.pending.get(requestId) === read) this.cancel(requestId, read);
    });
    return true;
  }

  /** 终止已撤权的传输。 */
  revalidate() {
    for (const [id, read] of this.pending) if (!this.allowed(read.token, read.version)) this.cancel(id, read);
    for (const [session, hold] of this.holds) {
      if (hold.expires <= Date.now() || !this.allowed(hold.token, hold.version)) this.release(session);
    }
  }

  /** 断开连接时立即取消所有在途传输。 */
  disconnect() {
    for (const [id, read] of this.pending) this.cancel(id, read);
    for (const session of this.holds.keys()) this.release(session);
  }

  /** 打开授权文件并按要求逐块回传。 */
  private async read(id: string, pending: Pending, input: Record<string, unknown>) {
    const { fileId, method, range: rawRange, uploadToken, session } = input;
    if (typeof fileId !== 'string' || fileId.length > 100 || (method !== 'GET' && method !== 'HEAD') ||
        (rawRange !== undefined && (typeof rawRange !== 'string' || rawRange.length > 100)) ||
        typeof uploadToken !== 'string' || !secret.test(uploadToken)) throw new ApiError(400, 'INVALID_INPUT', 'Invalid recording read.');
    const { repo, files } = this.recordings!;
    const { file, lease } = await this.recordings!.serial(/** 在取得文件前复核权限和录像归属。 */ async () => {
      pending.abort.signal.throwIfAborted();
      if (!this.allowed(pending.token, pending.version)) throw new ApiError(403, 'PLAYBACK_DENIED', 'Recording permission revoked.');
      const file = repo.get<RecordingFile>('file', fileId);
      if (!file?.linked || file.token !== pending.token) throw new ApiError(404, 'FILE_NOT_FOUND', 'Recording file not found.');
      if (typeof session === 'string' && uuid.test(session)) {
        files.hold(this.id + ':' + session, file);
        this.holds.set(session, { token: pending.token, version: pending.version, expires: Date.now() + 95_000, fileId });
      }
      return { file, lease: files.acquire(file) };
    });
    const signal = AbortSignal.any([pending.abort.signal, lease.signal]);
    try {
      const handle = await open(files.pathOf(file), 'r');
      try {
        signal.throwIfAborted();
        const { size } = await handle.stat();
        const range = rawRange === undefined ? undefined : byteRange(rawRange, size);
        const start = range?.start ?? 0;
        const end = range?.end ?? size - 1;
        const status = range === null ? 416 : range ? 206 : 200;
        const length = range === null ? 0 : end - start + 1;
        const meta = { type: 'recordings.opened', requestId: id, status, start, end, size, length, name: file.name };
        if (method === 'HEAD' || !length) {
          this.send(meta);
          return;
        }
        await this.waitForCloud(pending, signal, meta);
        const config = this.config();
        const buffer = Buffer.allocUnsafe(Math.min(chunkSize, length));
        for (let offset = start; offset <= end;) {
          signal.throwIfAborted();
          const expected = Math.min(buffer.length, end - offset + 1);
          const { bytesRead } = await handle.read(buffer, 0, expected, offset);
          if (bytesRead !== expected) throw new Error('Unexpected end of recording');
          await put(config, id, offset, uploadToken, buffer.subarray(0, bytesRead), signal);
          offset += bytesRead;
        }
      } finally {
        await handle.close();
      }
    } finally {
      lease.release();
    }
  }

  /** 等待 Cloud 建立输出流后再发送文件块。 */
  private waitForCloud(pending: Pending, signal: AbortSignal, meta: object) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    deadline.throwIfAborted();
    return new Promise<void>(/** 收到接收确认前暂停首块上传。 */ (resolve, reject) => {
      /** 超时或撤权时停止等待。 */
      const abort = () => reject(deadline.reason);
      deadline.addEventListener('abort', abort, { once: true });
      pending.acknowledge = /** 确认接收后解除超时监听。 */ () => {
        deadline.removeEventListener('abort', abort);
        pending.acknowledge = undefined;
        resolve();
      };
      this.send(meta);
    });
  }

  /** 回收该 Cloud 会话占用的文件。 */
  private release(session: string) {
    this.holds.delete(session);
    this.recordings?.files.release(this.id + ':' + session);
  }

  /** 清理请求并关闭正在回传的数据连接。 */
  private cancel(id: string, pending: Pending) {
    this.pending.delete(id);
    pending.abort.abort();
  }
}

/** 上传一个块，等待 Cloud 写入浏览器响应后再继续读取。 */
function put(config: PushConfig, id: string, offset: number, token: string, data: Buffer, signal: AbortSignal) {
  const url = new URL(config.url + '/api/push/recordings/' + id + '/' + offset);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<void>(/** 用当前目标的证书策略发送一个字节块。 */ (resolve, reject) => {
    const output = transport(url, {
      method: 'PUT', rejectUnauthorized: !config.ignoreCertificateErrors,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream', 'content-length': data.length },
    }, /** 检查 Cloud 是否完整接收文件块。 */ response => {
      response.resume();
      if (response.statusCode === 204) resolve();
      else reject(new Error('Cloud rejected the recording block'));
    });
    output.once('error', reject);
    output.end(data);
  });
}
