import { appPath } from '../lib/base-path.ts';
export type PlaybackMode = 'rtc' | 'mse';

export interface MediaLabels {
  videoCodec: string | null;
  audioCodec: string | null;
}

export interface PlaybackFailure {
  message: string;
  retry: boolean;
}

export interface LivePlayback {
  session: string;
  player: string;
}

/** 生成与当前页面协议匹配的播放连接地址。 */
export function playbackSocket(token: string, mode: PlaybackMode, pageUrl: string, live?: LivePlayback): string {
  const path = live ? '/api/live/play/' + mode : `/api/play/${encodeURIComponent(token)}/${mode}`;
  const url = new URL(appPath(path), pageUrl);
  if (live) {
    url.searchParams.set('session', live.session);
    url.searchParams.set('player', live.player);
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

// go2rtc 按编码族识别这些标识，再返回实际的媒体类型。
/** 检查浏览器可接收的 MSE 编码。 */
export function mseCodecs(supported: (type: string) => boolean): string {
  const video = 'avc1.640029';
  if (!supported(`video/mp4; codecs="${video}"`)) return '';
  const audio = ['mp4a.40.2', 'opus', 'flac'];
  return [video, ...audio.filter((codec) => supported(`video/mp4; codecs="${video},${codec}"`))].join(',');
}

/** 整理视频和音频编码的显示名称。 */
export function mediaLabels(mime: string): MediaLabels {
  return {
    videoCodec: /avc[13]/i.test(mime) ? 'H.264' : null,
    audioCodec: /mp4a/i.test(mime) ? 'AAC' : /opus/i.test(mime) ? 'Opus' : /flac/i.test(mime) ? 'FLAC' : null,
  };
}

/** 将连接或解码错误归类为可显示的播放故障。 */
export function playbackFailure(code: number): PlaybackFailure {
  if (code === 4003) return { message: 'This playback session ended, expired, or is already in use.', retry: false };
  if (code === 4001) return { message: 'The stream was disabled, deleted, or updated.', retry: false };
  if (code === 1008) return { message: 'The stream is unavailable or disabled.', retry: false };
  return { message: 'The playback connection was interrupted.', retry: true };
}

/** 判断本次失败是否允许回退到 WebRTC。 */
export function canFallbackToRtc(online: boolean, closeCode?: number, reconnecting = false): boolean {
  return online && !reconnecting && closeCode !== 4001 && closeCode !== 4003 && closeCode !== 1008;
}

export interface Signal {
  type: string;
  value?: string;
}

/** 处理播放器与媒体服务之间的信令。 */
export function signal(data: string): Signal | undefined {
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === 'object' && 'type' in parsed && typeof parsed.type === 'string') {
      return { type: parsed.type, value: 'value' in parsed && typeof parsed.value === 'string' ? parsed.value : undefined };
    }
  } catch {
    return undefined;
  }
}
