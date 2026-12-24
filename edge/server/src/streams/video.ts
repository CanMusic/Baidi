import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ApiError } from '../core/http.js';

const exec = promisify(execFile);
export type VideoReceiver = (url: string, signal: AbortSignal) => Promise<Buffer | false>;

/** 限量读取引擎错误响应，区分认证失败与超时。 */
export async function diagnoseVideo(address: URL, key: string, signal: AbortSignal) {
  const url = new URL('/api/streams', address);
  url.search = new URLSearchParams({ src: key, video: '' }).toString();
  let errorText = '';
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
    if (!response.ok && response.body) {
      const reader = response.body.getReader();
      try {
        while (errorText.length < 4096) {
          const chunk = await reader.read();
          if (chunk.done) break;
          errorText += Buffer.from(chunk.value.subarray(0, 4096 - errorText.length)).toString('utf8');
        }
      } finally {
        await reader.cancel();
      }
    } else await response.body?.cancel();
  } catch {
    signal.throwIfAborted();
  }
  // 引擎异常可能包含源地址，只在内存中判断原因，不返回或记录原文。
  const reason = errorText.replace(/rtsps?:\/\/\S+/gi, '');
  if (/\b401\b|unauthorized|authentication failed|wrong user\/pass/i.test(reason)) {
    throw new ApiError(401, 'ONVIF_RTSP_AUTH_FAILED', 'RTSP authentication failed. Check the stream username and password.');
  }
  if (/deadline exceeded|timed?\s*out|timeout/i.test(reason)) {
    throw new ApiError(504, 'ONVIF_TIMEOUT', 'RTSP video verification timed out.');
  }
}

/** 使用 FFmpeg 解码首帧并在内存中返回预览图。 */
export async function readVideo(url: string, signal: AbortSignal) {
  try {
    // 解码首帧并缩小预览图，JPEG 数据只保留在内存中。
    const { stdout } = await exec('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-rtsp_transport', 'tcp', '-timeout', '5500000', '-analyzeduration', '1000000',
      '-i', url, '-map', '0:v:0', '-frames:v', '1',
      '-vf', "scale='min(iw,960)':'min(ih,540)':force_original_aspect_ratio=decrease",
      '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1',
    ], { encoding: 'buffer', timeout: 9000, signal, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', 'FFmpeg is required on the server to verify video.');
    }
    return false;
  }
}
