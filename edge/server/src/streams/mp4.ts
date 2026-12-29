import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import { ApiError } from '../core/http.js';
import { diagnostic } from '../core/logger.js';
import type { StreamStore } from './store.js';

const exec = promisify(execFile);
const generated = /^[a-f0-9-]{36}\.(?:mp4|upload|convert)$/;

type Probe = {
  streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; has_b_frames?: number; disposition?: { attached_pic?: number } }>;
  format?: { duration?: string; format_name?: string };
};

/** 接收、校验和转换 MP4，提交前保留现有媒体引用。 */
export class Mp4Files {
  private pending?: { token: string; controller: AbortController; task: Promise<unknown> };

  /** 绑定文件目录和保留空间设置。 */
  constructor(private readonly directory: string, private readonly store: StreamStore,
    private readonly minimum: () => number, private readonly logger: FastifyBaseLogger) {}

  /** 启动时回收未完成上传和未提交文件。 */
  async start() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const used = new Set(this.store.all().map(stream => stream.mediaFile));
    for (const file of await readdir(this.directory)) {
      if (generated.test(file) && !used.has(file)) await this.remove(file);
    }
  }

  /** 删除源时先终止同一源的替换任务，等待临时文件回收。 */
  async cancel(token: string) {
    const active = this.pending;
    if (!active || active.token !== token) return;
    active.controller.abort(new ApiError(409, 'STREAM_CHANGED', 'The MP4 stream is being deleted.'));
    await active.task.catch(() => {});
  }

  /** 同一时刻只允许一次导入，防止重复占用剩余空间。 */
  async save<T>(token: string, source: Readable, size: number, controller: AbortController, commit: (file: string) => Promise<T>) {
    if (this.pending) throw new ApiError(409, 'MEDIA_BUSY', 'Another MP4 import is running.');
    const task = this.importFile(source, size, controller.signal, commit);
    this.pending = { token, controller, task };
    try {
      return await task;
    } finally {
      this.pending = undefined;
    }
  }

  /** 先完成上传、校验和必要的转码，再通过回调提交视频源。 */
  private async importFile<T>(source: Readable, size: number, signal: AbortSignal, commit: (file: string) => Promise<T>) {
    const id = randomUUID();
    const staging = id + '.upload';
    const converted = id + '.convert';
    const file = id + '.mp4';
    let committed = false;
    try {
      await this.upload(source, size, staging, signal);
      const ready = await this.normalize(staging, converted, signal);
      await rename(join(this.directory, ready), join(this.directory, file));
      signal.throwIfAborted();
      const result = await commit(file);
      committed = true;
      return result;
    } catch (error) {
      this.logger.warn({ event: 'mp4.import.failed', exception: diagnostic(error) }, 'Could not import MP4 source');
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw this.noSpace();
      throw error;
    } finally {
      await Promise.all([this.remove(staging), this.remove(converted), ...(committed ? [] : [this.remove(file)])]);
    }
  }

  /** 清理工具生成的文件，缺失的文件视为已清理。 */
  async remove(file: string) {
    if (!generated.test(file)) return;
    await unlink(join(this.directory, file)).catch(/** 允许重复清理已经删除的文件。 */ (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  /** 返回存储中已提交的媒体路径。 */
  path(file: string) { return join(this.directory, file); }

  /** 计算媒体目录中可用于上传或转码的空间。 */
  private async capacity() {
    const fs = await statfs(this.directory);
    return Math.max(0, fs.bavail * (fs.frsize || fs.bsize) - this.minimum());
  }

  /** 根据声明长度和实际字节数限制文件写入。 */
  private async upload(source: Readable, size: number, file: string, signal: AbortSignal) {
    if (!Number.isSafeInteger(size) || size <= 0) throw new ApiError(411, 'MEDIA_LENGTH_REQUIRED', 'Provide the MP4 file size.');
    if (size > await this.capacity()) throw this.noSpace();
    let received = 0;
    const limit = new Transform({
      /** 逐块核对上传总量和声明长度。 */
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        callback(received > size ? new ApiError(400, 'INVALID_MEDIA_LENGTH', 'MP4 upload length does not match.') : null, chunk);
      },
    });
    await pipeline(source, limit, createWriteStream(join(this.directory, file), { flags: 'wx', mode: 0o600 }), { signal });
    if (received !== size) throw new ApiError(400, 'INVALID_MEDIA_LENGTH', 'MP4 upload length does not match.');
  }

  /** 复制兼容轨道并转换其余轨道，检查最终文件后才允许提交。 */
  private async normalize(staging: string, converted: string, signal: AbortSignal) {
    const { video, audio, duration } = await this.inspect(staging, signal);
    if (video && audio) return staging;
    const capacity = await this.capacity();
    if (!capacity) throw this.noSpace();
    try {
      await exec('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', this.path(staging),
        '-map', '0:V:0', '-map', '0:a:0?', '-c:v', video ? 'copy' : 'libx264',
        ...(!video ? ['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p', '-bf', '0', '-preset', 'fast'] : []),
        '-c:a', audio ? 'copy' : 'aac', '-fs', String(capacity), '-movflags', '+faststart', '-f', 'mp4', this.path(converted)],
      { signal, killSignal: 'SIGKILL' });
    } catch {
      signal.throwIfAborted();
      if (!await this.capacity()) throw this.noSpace();
      throw new ApiError(422, 'MEDIA_CONVERSION_FAILED', 'Could not convert the MP4 file.');
    }
    const result = await this.inspect(converted, signal);
    if (!result.video || !result.audio || result.duration + 0.5 < duration) {
      throw new ApiError(422, 'MEDIA_CONVERSION_FAILED', 'Converted MP4 is incomplete.');
    }
    return converted;
  }

  /** 核对容器、视频格式、音轨和有效时长。 */
  private async inspect(file: string, signal: AbortSignal) {
    try {
      const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries',
        'stream=codec_type,codec_name,pix_fmt,has_b_frames:stream_disposition=attached_pic:format=format_name,duration', '-of', 'json', this.path(file)],
      { signal, timeout: 10_000, killSignal: 'SIGKILL' });
      const probe = JSON.parse(stdout) as Probe;
      const video = probe.streams?.find(item => item.codec_type === 'video' && !item.disposition?.attached_pic);
      const audio = probe.streams?.find(item => item.codec_type === 'audio');
      const duration = Number(probe.format?.duration);
      if (!video || !probe.format?.format_name?.split(',').includes('mp4') || !Number.isFinite(duration) || duration <= 0) throw new Error('Invalid MP4');
      // go2rtc 用相邻 RTP 时间戳之差计算 MSE 帧时长。B 帧重排会让时间戳回退。
      const compatible = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && video.has_b_frames === 0;
      return { video: compatible, audio: !audio || audio.codec_name === 'aac', duration };
    } catch {
      signal.throwIfAborted();
      throw new ApiError(422, 'INVALID_MP4', 'Could not read a usable MP4 video.');
    }
  }

  /** 返回磁盘空间不足的明确原因。 */
  private noSpace() { return new ApiError(507, 'MEDIA_DISK_FULL', 'Not enough space for this MP4 file.'); }
}
