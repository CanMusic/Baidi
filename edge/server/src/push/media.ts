import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { PushConfig } from './store.js';

const exec = promisify(execFile);
export const messages = {
  SOURCE_UNAVAILABLE: 'Could not receive video from the camera.',
  UNSUPPORTED_VIDEO: 'Set the camera’s video codec to H.264.',
  UPLOAD_FAILED: 'The publishing process exited or the upload failed.',
  UPLOAD_DENIED: 'Upload authorization was denied.',
  TASK_MISSING: 'The publishing job has ended.',
};
export type Failure = keyof typeof messages;

/** 根据目标地址、编码和证书设置构造推流参数。 */
export function uploadArgs(config: PushConfig, streamId: string, uploadToken: string, source: string, audio?: string) {
  const base = config.url + '/api/push/streams/' + streamId;
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', source,
    // 探测和拉流之间摄像机可能切换编码，过滤器只接受 H.264。
    '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_metadata',
    ...(audio ? ['-map', '0:a:0?', '-c:a', audio === 'aac' ? 'copy' : 'aac'] : ['-an']),
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_segment_type', 'fmp4',
    // 摄像机断开时保持直播清单，避免播放器把暂时中断当作播放结束。
    '-hls_flags', 'omit_endlist', '-hls_start_number_source', 'epoch', '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', base + '/%d.m4s', '-method', 'PUT',
    '-headers', 'Authorization: Bearer ' + uploadToken + '\r\n', '-timeout', '10',
    ...(base.startsWith('https:') ? ['-hls_tls_verify', config.ignoreCertificateErrors ? '0' : '1'] : []),
    base + '/index.m3u8',
  ];
}

/** 探测输入媒体并推送 HLS 分片，返回停止原因。 */
export async function upload(config: PushConfig, streamId: string, uploadToken: string, source: string,
  signal: AbortSignal, running: () => void): Promise<Failure> {
  let streams: Array<{ codec_type: string; codec_name?: string }>;
  try {
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-rtsp_transport', 'tcp', '-timeout', '5000000',
      '-analyzeduration', '1000000', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', source],
    { timeout: 8000, killSignal: 'SIGKILL', signal });
    streams = JSON.parse(stdout).streams;
    const codec = streams.find(s => s.codec_type === 'video')?.codec_name;
    if (!codec || signal.aborted) return 'SOURCE_UNAVAILABLE';
    if (codec !== 'h264') return 'UNSUPPORTED_VIDEO';
  } catch {
    return 'SOURCE_UNAVAILABLE';
  }
  const audio = streams.find(s => s.codec_type === 'audio');
  const args = uploadArgs(config, streamId, uploadToken, source, audio ? audio.codec_name ?? 'unknown' : undefined);
  return new Promise(/** 启动上传进程并监听取消和退出事件。 */ resolve => {
    const worker = spawn('ffmpeg-push', args, { stdio: ['ignore', 'ignore', 'pipe'], signal, killSignal: 'SIGKILL' });
    worker.once('spawn', running);
    worker.once('error', () => resolve('UPLOAD_FAILED'));
    let denied = false;
    let tail = '';
    worker.stderr.setEncoding('utf8').on('data', /** 从分段输出识别故障，不记录原始凭据。 */ (chunk: string) => {
      const text = tail + chunk;
      tail = text.slice(-64);
      // 只匹配错误码，进程输出可能包含地址或上传凭据。
      if (/HTTP (?:error |1\.1 )?40[13]\b/i.test(text)) {
        denied = true;
        worker.kill('SIGKILL');
      }
    });
    worker.once('close', () => resolve(denied ? 'UPLOAD_DENIED' : 'UPLOAD_FAILED'));
  });
}
