import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { failureDetails } from '../core/diagnostics.js';

const exec = promisify(execFile);

export interface MediaWorker {
  stop(): void;
  finished: Promise<MediaOutcome | void>;
}

export type MediaOutcome = { outcome: 'stopped' } |
  { outcome: 'spawn-error'; failure: ReturnType<typeof failureDetails> } |
  { outcome: 'exit'; exitCode: number | null; signal: NodeJS.Signals | null };

type FileInspection = number | null | 'unavailable';

export interface RecordingMedia {
  start(options: { url: string; directory: string; segmentSeconds?: number; onProgress(): void }): MediaWorker;
  inspectFile(path: string): Promise<FileInspection>;
}

/** 创建用于录制和检查媒体文件的进程适配器。 */
export function ffmpegMedia(segmentSeconds: number | (() => number)): RecordingMedia {
  return {
    /** 启动录像任务。 */
    start(options) {
      const probe = new AbortController();
      let worker: MediaWorker | undefined;
      const finished = (/** 探测音轨后选择复制或转码。 */ async () => {
        const codec = await inputAudio(options.url, probe.signal);
        if (probe.signal.aborted) return { outcome: 'stopped' } as const;
        worker = encode(options, options.segmentSeconds ?? (typeof segmentSeconds === 'function' ? segmentSeconds() : segmentSeconds), codec === 'aac' ? 'copy' : 'aac');
        return worker.finished;
      })();
      return { finished, /** 停止当前录像任务并释放占用。 */ stop() {
        probe.abort();
        worker?.stop();
      } };
    },
    /** 读取录像元数据并判断文件是否可用。 */
    async inspectFile(path) {
      let stdout: string;
      try {
        ({ stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
          '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', path], { timeout: 5000, killSignal: 'SIGKILL' }));
      } catch (error) {
        // 仅在探测程序实际运行且确认媒体损坏时删除已关闭片段。
        const failure = error as { code?: string | number; signal?: string; killed?: boolean; stderr?: string };
        const lines = failure.stderr?.trim().split('\n') ?? [];
        const reportedError = lines.pop();
        if (typeof failure.code === 'number' && !failure.signal && !failure.killed &&
            reportedError === path + ': Invalid data found when processing input' &&
            lines.every(line => /^\[mov,mp4,[^\]]+\] moov atom not found$/.test(line))) return null;
        return 'unavailable';
      }
      const metadata = parseMetadata(stdout);
      if (!metadata) return 'unavailable';
      if (!metadata.streams.length) return null;
      const codec = metadata.streams[0]?.codec_name;
      if (!codec) return 'unavailable';
      if (codec !== 'h264') return null;
      const reportedDuration = metadata.format?.duration;
      if (reportedDuration === undefined || (typeof reportedDuration === 'string' && !reportedDuration.trim())) return 'unavailable';
      const duration = Number(reportedDuration);
      if (!Number.isFinite(duration)) return 'unavailable';
      return duration > 0 ? duration : null;
    },
  };
}

/** 校验媒体探测程序返回的元数据。 */
function parseMetadata(stdout: string): { streams: Array<{ codec_name?: string }>; format?: { duration?: string | number } } | undefined {
  try {
    const metadata = JSON.parse(stdout);
    // 区分无效响应和无视频轨的有效 MP4，避免误删可重试的文件。
    if (Array.isArray(metadata?.streams) && metadata.streams.every(/** 逐项校验媒体探测结果。 */ (stream: unknown) =>
      stream && typeof stream === 'object' && !Array.isArray(stream) &&
      (!('codec_name' in stream) || typeof stream.codec_name === 'string')) &&
      (metadata.format === undefined || (metadata.format && typeof metadata.format === 'object' &&
        !Array.isArray(metadata.format) && (metadata.format.duration === undefined ||
          typeof metadata.format.duration === 'string' || typeof metadata.format.duration === 'number')))) return metadata;
  } catch {}
}

/** 读取输入音频编码以决定是否需要转码。 */
async function inputAudio(url: string, signal: AbortSignal) {
  try {
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-rtsp_transport', 'tcp',
      '-timeout', '3500000', '-analyzeduration', '1000000', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', url], { timeout: 4000, signal });
    return stdout.trim();
  } catch {
    // 短时探测未识别音频时，仍允许录像进程尝试连接。
    return '';
  }
}

/** 启动分段录像进程并跟踪进度和退出状态。 */
function encode({ url, directory, onProgress }: Parameters<RecordingMedia['start']>[0],
  segmentSeconds: number, audioCodec: 'aac' | 'copy'): MediaWorker {
  // 使用分片 MP4，使异常中断前写完的片段仍可读取。
  const process = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-stats_period', '1', '-progress', 'pipe:1',
    '-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', url,
    '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', audioCodec,
    '-f', 'segment', '-segment_time', String(segmentSeconds), '-reset_timestamps', '1',
    '-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof',
    'segment-%06d.mp4',
  ], { cwd: directory, stdio: ['pipe', 'pipe', 'ignore'] });
  process.stdin.on('error', () => {});
  let progress = '';
  let lastFrame = 0;
  process.stdout.setEncoding('utf8').on('data', /** 按行合并进程输出并解析录像进度。 */ (chunk: string) => {
    const lines = (progress + chunk).split('\n');
    progress = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('frame=')) continue;
      const frame = Number(line.slice(6));
      if (frame <= lastFrame || !Number.isFinite(frame)) continue;
      lastFrame = frame;
      onProgress();
    }
  });
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let stopping = false;
  const finished = new Promise<MediaOutcome>(/** 等待进程退出并区分停止和失败。 */ resolve => {
    let failure: ReturnType<typeof failureDetails> | undefined;
    process.on('error', error => { failure ??= failureDetails(error); });
    process.once('close', /** 关闭进程定时器并返回退出结果。 */ (exitCode, signal) => {
      closed = true;
      clearTimeout(timer);
      if (stopping) resolve({ outcome: 'stopped' });
      else if (failure) resolve({ outcome: 'spawn-error', failure });
      else resolve({ outcome: 'exit', exitCode, signal });
    });
  });
  return { finished, /** 停止当前录像任务并释放占用。 */ stop() {
    if (closed || stopping) return;
    stopping = true;
    process.stdin.end('q\n');
    timer = setTimeout(() => process.kill('SIGKILL'), 4000);
    timer.unref();
  } };
}
