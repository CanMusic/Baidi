import { ApiError } from '../core/http.js';

export const streamBytes = 32 * 1024 * 1024;
export const cacheBytes = 1024 * 1024 * 1024;
const segment = /^\d{1,20}\.m4s$/;
export const playlist = 'index.m3u8';
const init = 'init.mp4';

type Part = { data: Buffer; expiresAt: number; retention: number };

/** 检查文件名是否属于允许上传的媒体资源。 */
export function validFile(file: string) {
  return file === playlist || file === init || segment.test(file);
}

/** 构造缓存容量不足的响应错误。 */
export function full() {
  return new ApiError(503, 'CACHE_FULL', '推流缓存不足，请稍后重试');
}

// 只接受约定的 FFmpeg 单码率输出。拒绝外部链接、密钥及其他可引导播放器发起请求的标签。
/** 校验播放清单并提取引用的媒体文件。 */
function parse(data: Buffer) {
  const invalid = new ApiError(422, 'INVALID_PLAYLIST', '播放列表格式无效');
  if (data.length > 16_384) throw invalid;
  const lines = data.toString().trimEnd().split(/\r?\n/);
  if (lines.shift() !== '#EXTM3U') throw invalid;
  const files = new Map<string, number>();
  let duration = 0;
  let hasInit = false;
  for (const line of lines) {
    // EXTINF 后必须紧跟对应的分片名，不能跳过其他标签继续匹配。
    if (duration) {
      if (!segment.test(line) || files.has(line) || files.size >= 6) throw invalid;
      files.set(line, duration);
      duration = 0;
      continue;
    }
    if (line === '#EXT-X-MAP:URI="init.mp4"') {
      if (hasInit) throw invalid;
      hasInit = true;
      continue;
    }
    if (/^#EXTINF:\d+(?:\.\d+)?,$/.test(line)) {
      duration = Number(line.slice(8, -1)) * 1000;
      if (!Number.isFinite(duration) || duration <= 0) throw invalid;
      continue;
    }
    if (!/^#EXT-X-(?:(?:VERSION|MEDIA-SEQUENCE|TARGETDURATION):\d+|INDEPENDENT-SEGMENTS|DISCONTINUITY|ENDLIST)$/.test(line)) {
      throw invalid;
    }
  }
  if (!files.size || duration || !hasInit) throw invalid;
  return { lines, files };
}

export class MediaCache {
  private readonly parts = new Map<string, Part>();
  private current = new Set<string>();
  private manifest?: Buffer;
  private last?: bigint;
  updated = 0;
  bytes = 0;

  /** 为单次推流建立独立的分片缓存。 */
  constructor(readonly id: string) {}

  /** 回收已超过保留期限的媒体分片。 */
  collect(now: number) {
    for (const [file, part] of this.parts) {
      if (now < part.expiresAt) continue;
      this.parts.delete(file);
      this.bytes -= part.data.length;
    }
  }

  /** 校验并写入媒体缓存，拒绝超过容量的内容。 */
  put(file: string, data: Buffer, now: number) {
    if (!validFile(file) || !Buffer.isBuffer(data) || !data.length) {
      throw new ApiError(400, 'INVALID_MEDIA', '媒体文件无效');
    }
    this.collect(now);
    if (file === playlist) return this.publish(data, now);
    const existing = this.parts.get(file);
    if (existing) {
      if (existing.data.equals(data)) return;
      throw new ApiError(409, 'MEDIA_CONFLICT', '分片内容冲突');
    }
    // 限制等待清单引用的孤立分片的存活期及数量。
    if (this.parts.size >= 128 || this.bytes + data.length > streamBytes) throw full();
    this.parts.set(file, { data, expiresAt: file === init ? Infinity : now + 30_000, retention: 0 });
    this.bytes += data.length;
  }

  /** 检查引用的媒体资源后发布最新播放清单。 */
  private publish(data: Buffer, now: number) {
    const { lines, files } = parse(data);
    if (!this.parts.has(init) || [...files.keys()].some(file => !this.parts.has(file))) {
      throw new ApiError(409, 'MEDIA_INCOMPLETE', '清单引用的文件尚未就绪');
    }
    const last = BigInt([...files.keys()].at(-1)!.split('.')[0]!);
    if (this.last !== undefined && last <= this.last) return;
    const prefix = this.id + '-';
    const output = lines.map(line => segment.test(line) ? prefix + line : line.replace(init, prefix + init));
    const manifest = Buffer.from('#EXTM3U\n' + output.join('\n') + '\n');
    const size = this.bytes - (this.manifest?.length ?? 0) + manifest.length;
    if (size > streamBytes) throw full();
    // RFC 8216 §6.2.2：移出列表后保留分片时长加上曾包含它的最长清单时长。
    const total = [...files.values()].reduce((sum, duration) => sum + duration, 0);
    for (const file of this.current) {
      const part = this.parts.get(file)!;
      if (!files.has(file)) part.expiresAt = now + part.retention;
    }
    for (const [file, duration] of files) {
      const part = this.parts.get(file)!;
      part.expiresAt = Infinity;
      part.retention = Math.max(part.retention, total + duration);
    }
    this.current = new Set(files.keys());
    this.bytes = size;
    this.manifest = manifest;
    this.updated = now;
    this.last = last;
  }

  /** 按文件名读取仍在保留期内的媒体内容。 */
  read(file: string, now: number) {
    if (file === playlist) return this.manifest;
    const prefix = this.id + '-';
    const part = file.startsWith(prefix) && this.parts.get(file.slice(prefix.length));
    if (part && (part.retention || file === prefix + init) && part.expiresAt > now) return part.data;
    throw new ApiError(404, 'MEDIA_NOT_FOUND', '播放文件已失效');
  }
}
