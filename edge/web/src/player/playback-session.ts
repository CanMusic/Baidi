import { appPath } from '../lib/base-path.ts';
import { openPlayback } from './playback.ts';
import { readSource, watchSource } from './source-status.ts';
import { canFallbackToRtc, type LivePlayback, type MediaLabels, type PlaybackFailure, type PlaybackMode } from './protocol.ts';

type PlayerState = 'idle' | 'connecting' | 'playing' | 'buffering' | 'offline' | 'gesture' | 'error' | 'authentication-required';

interface PlaybackView {
  state: PlayerState;
  message: string;
  media: MediaLabels;
  source?: MediaLabels;
  size: string;
}

export interface PlaybackSettings {
  token: string;
  mode: PlaybackMode;
  live?: LivePlayback;
  canSignIn?: boolean;
  onFallback?: () => void;
}

interface SessionOptions extends PlaybackSettings {
  video: HTMLVideoElement;
  update: (changes: Partial<PlaybackView>) => void;
}

export const idleView: PlaybackView = {
  state: 'idle', message: '', size: '', media: { videoCodec: null, audioCodec: null },
};

/** 用户停止直播或页面退出时通知服务端释放直播会话。 */
export function endLive(live?: LivePlayback) {
  if (!live) return;
  void fetch(appPath('/api/live/play/end'), {
    method: 'POST', credentials: 'omit', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(live),
  }).catch(() => undefined);
}

/** 一次播放请求可包含多次连接。页面挂起时保留重试进度，卸载时终止所有请求。 */
export class PlaybackSession {
  private readonly options: SessionOptions;
  private readonly abort = new AbortController();
  private dispose?: () => void;
  private stopWatching?: () => void;
  private attempt = 0;
  private reconnect?: ReturnType<typeof setTimeout>;
  private waitingForRetry = false;
  private authenticationRequired = false;
  private failures = 0;
  private hasPlayed = false;
  private hidden = false;

  /** 同一会话的所有重连使用相同的播放方式和视频元素。 */
  constructor(options: SessionOptions) {
    this.options = options;
  }

  /** 绑定页面与视频事件，返回会话的释放函数。 */
  start() {
    const { video, live, update } = this.options;
    const { signal } = this.abort;
    video.addEventListener('resize', /** 更新实际视频尺寸。 */ () => {
      if (video.videoWidth && video.videoHeight) update({ size: `${video.videoWidth} × ${video.videoHeight}` });
    }, { signal });
    window.addEventListener('pagehide', /** 进入往返缓存时保留直播凭据。 */ (event) => {
      if (!event.persisted) endLive(live);
      this.hold();
    }, { signal });
    window.addEventListener('pageshow', /** 页面从缓存恢复后重新连接。 */ () => {
      if (!this.hidden) return;
      this.hidden = false;
      this.connect();
    }, { signal });
    window.addEventListener('online', /** 仅在等待重试时响应网络恢复。 */ () => {
      if (this.waitingForRetry) this.connect(true);
    }, { signal });

    update({ message: '' });
    this.connect();
    return /** 先终止状态查询和页面事件，再释放媒体资源。 */ () => {
      this.abort.abort();
      this.hold();
    };
  }

  /** 停止当前连接的源状态轮询。 */
  private stopSourceUpdates() {
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  /** 挂起页面时停止媒体连接和定时任务。 */
  private hold() {
    this.hidden = true;
    this.stopSourceUpdates();
    clearTimeout(this.reconnect);
    this.dispose?.();
  }

  /** 按当前模式建立播放连接，重试期间保留上次失败提示。 */
  private connect(continuing = false) {
    if (this.abort.signal.aborted || this.hidden || this.authenticationRequired) return;
    const { token, mode, video, live, update } = this.options;
    if (!window.navigator.onLine) {
      this.waitingForRetry = true;
      update({ message: 'Your browser is offline.', state: 'offline' });
      return;
    }

    this.waitingForRetry = false;
    clearTimeout(this.reconnect);
    const attempt = ++this.attempt;
    let media = idleView.media;
    update({ media, source: undefined, size: '', state: continuing ? 'offline' : 'connecting' });
    this.dispose = openPlayback({
      token, mode, video, live,
      /** 首次出帧后开始读取源状态。 */
      onPlaying: () => this.playing(),
      /** 标记播放器正在等待数据。 */
      onBuffering: () => update({ state: 'buffering' }),
      /** 提示用户通过交互启动播放。 */
      onGestureRequired: () => update({ message: '', state: 'gesture' }),
      /** WebRTC 分别回报音视频轨道，MSE 一次返回完整编码。 */
      onMedia(labels) {
        media = mode === 'mse' ? labels : {
          videoCodec: labels.videoCodec ?? media.videoCodec,
          audioCodec: labels.audioCodec ?? media.audioCodec,
        };
        update({ media });
      },
      /** 仅允许当前连接安排重试。 */
      onFailure: (failure, code) => void this.handleFailure(attempt, failure, code),
    });
  }

  /** 恢复播放后重置退避计数，直播会话不查询管理员接口。 */
  private playing() {
    const { live, token, update } = this.options;
    this.hasPlayed = true;
    this.failures = 0;
    update({ message: '', state: 'playing' });
    if (live) return;
    this.stopWatching ??= watchSource(signal => readSource(token, signal), /** 认证失败时保留现有播放状态。 */ (details) => {
      if (details !== 'authentication-required') update({ source: details.status });
    });
  }

  /** 页面挂起或新连接建立后，丢弃旧连接的异步结果。 */
  private isCurrent(attempt: number) {
    return !this.abort.signal.aborted && !this.hidden && attempt === this.attempt;
  }

  /** 优先尝试模式回退，确认视频源仍可用后再按指数退避重连。 */
  private async handleFailure(attempt: number, failure: PlaybackFailure, closeCode?: number) {
    if (!this.isCurrent(attempt)) return;
    const { onFallback, live, token, canSignIn, update } = this.options;
    // 已验证可用的 MSE 在断流时继续重试，避免切到网络未开放的 WebRTC。
    if (onFallback && canFallbackToRtc(window.navigator.onLine, closeCode, this.hasPlayed && failure.retry)) {
      onFallback();
      return;
    }

    this.stopSourceUpdates();
    update({ message: failure.message, state: failure.retry ? 'offline' : 'error' });
    if (!failure.retry) return;
    if (!window.navigator.onLine) {
      this.waitingForRetry = true;
      return;
    }

    const configured = !live ? await readSource(token, this.abort.signal) : undefined;
    // 查询期间页面可能已恢复并创建了另一条连接。
    if (!this.isCurrent(attempt)) return;
    if (configured === 'authentication-required' && canSignIn) {
      this.authenticationRequired = true;
      update({ message: '', state: 'authentication-required' });
      return;
    }
    if (configured !== 'authentication-required' && configured?.enabled === false) {
      update({ message: 'This stream is missing or disabled.', state: 'error' });
      return;
    }
    this.waitingForRetry = true;
    this.reconnect = setTimeout(() => this.connect(true), 1000 * 2 ** Math.min(this.failures++, 3));
  }
}
