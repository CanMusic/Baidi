import { connectMse } from './mse.ts';
import { playbackFailure, playbackSocket, signal, type LivePlayback, type MediaLabels, type PlaybackFailure, type PlaybackMode, type Signal } from './protocol.ts';
import { connectRtc } from './rtc.ts';

interface PlaybackOptions {
  token: string;
  mode: PlaybackMode;
  video: HTMLVideoElement;
  baseUrl?: string;
  live?: LivePlayback;
  onFailure: (failure: PlaybackFailure, closeCode?: number) => void;
  onMedia?: (media: MediaLabels) => void;
  onGestureRequired?: () => void;
  onPlaying?: () => void;
  onBuffering?: () => void;
}

/** 仅在已经出帧且页面可见时检查画面是否持续更新。 */
function watchFrames(video: HTMLVideoElement, fail: PlaybackOptions['onFailure']) {
  let lastVideoProgress: number | undefined;
  let lastProgressAt = performance.now();

  /** 优先按视频帧计数，避免音频进度掩盖画面停滞。 */
  function videoProgress() {
    return video.getVideoPlaybackQuality?.().totalVideoFrames ?? video.currentTime;
  }

  const watchdog = setInterval(/** 暂停或页面隐藏期间不累计停滞时间。 */ () => {
    if (lastVideoProgress === undefined || video.paused || video.ownerDocument.hidden) {
      lastProgressAt = performance.now();
      return;
    }
    const currentProgress = videoProgress();
    if (currentProgress !== lastVideoProgress) {
      lastVideoProgress = currentProgress;
      lastProgressAt = performance.now();
    } else if (performance.now() - lastProgressAt > 11000) {
      fail({ message: 'The stream stalled. Reconnecting…', retry: true });
    }
  }, 2000);

  const timeout = setTimeout(/** 首次出帧超时后触发失败处理。 */ () => fail({
    message: 'No playable video arrived. Check the stream and media port settings.',
    retry: true,
  }), 16000);

  return {
    /** 首帧或恢复播放时重置进度。 */
    playing() {
      lastVideoProgress = videoProgress();
      lastProgressAt = performance.now();
      clearTimeout(timeout);
    },
    /** 等待用户操作时暂停出帧检查。 */
    waitForGesture() {
      lastVideoProgress = undefined;
      clearTimeout(timeout);
    },
    /** 结束本次播放的计时。 */
    stop() {
      clearTimeout(timeout);
      clearInterval(watchdog);
    },
  };
}

/** 已出帧的 MSE 流可能在断线时留下残缺分片，重新协商可丢弃损坏的缓冲。 */
function mediaFailure(error: MediaError, mode: PlaybackMode, producedFrames: boolean): PlaybackFailure {
  if (mode === 'mse' && producedFrames &&
      (error.code === MediaError.MEDIA_ERR_DECODE || error.code === MediaError.MEDIA_ERR_NETWORK)) {
    return { message: 'The playback connection was interrupted.', retry: true };
  }
  return { message: 'This browser could not decode the video. Check the video codec.', retry: false };
}

/** 绑定一次播放尝试的视频事件，浏览器要求用户交互时停止自动播放。 */
function observeVideo(options: PlaybackOptions, signal: AbortSignal, fail: PlaybackOptions['onFailure']) {
  const { video, mode } = options;
  const frames = watchFrames(video, fail);
  let producedFrames = false;
  let gestureRequired = false;

  /** 请求播放并处理浏览器的自动播放限制。 */
  function play() {
    if (signal.aborted || gestureRequired || !video.paused) return;
    void video.play().catch(/** 忽略连接结束后返回的播放错误。 */ (error: unknown) => {
      if (signal.aborted || !(error instanceof DOMException) || error.name !== 'NotAllowedError') return;
      gestureRequired = true;
      frames.waitForGesture();
      options.onGestureRequired?.();
    });
  }

  // 同一轮播放使用同一取消信号，复位视频前先解除所有事件监听。
  signal.addEventListener('abort', frames.stop, { once: true });
  video.addEventListener('loadedmetadata', play, { signal });
  video.addEventListener('playing', /** 画面开始播放后同步状态。 */ () => {
    producedFrames = true;
    gestureRequired = false;
    frames.playing();
    options.onPlaying?.();
  }, { signal });
  video.addEventListener('waiting', /** 首次出帧后才显示缓冲状态。 */ () => {
    if (producedFrames) options.onBuffering?.();
  }, { signal });
  video.addEventListener('error', /** 忽略主动停止触发的媒体错误。 */ () => {
    if (!video.error || video.error.code === MediaError.MEDIA_ERR_ABORTED) return;
    fail(mediaFailure(video.error, mode, producedFrames));
  }, { signal });
  video.ownerDocument.defaultView?.addEventListener('offline', /** 断网后释放当前连接。 */ () => {
    fail({ message: 'Your browser is offline.', retry: true });
  }, { signal });
  return play;
}

/** 将同一条播放连接的二进制分片和控制消息交给对应媒体通道。 */
function bindSocket(socket: WebSocket, options: PlaybackOptions, play: () => void, fail: PlaybackOptions['onFailure']) {
  const { mode, video } = options;
  let rtc: ReturnType<typeof connectRtc>;
  let mse: ReturnType<typeof connectMse>;
  let active = true;

  /** 将数据发送到当前有效连接。 */
  const send = (message: Signal) => {
    if (active && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  /** 将媒体参数传给播放控制层。 */
  const media = (labels: MediaLabels) => options.onMedia?.(labels);

  socket.binaryType = 'arraybuffer';
  socket.onopen = /** 信令可用后启动媒体协商。 */ () => {
    if (!active) return;
    try {
      if (mode === 'rtc') rtc = connectRtc(video, send, media, fail);
      else {
        mse = connectMse(video, send, media, fail);
        if (mse) play();
      }
    } catch {
      fail({ message: 'This browser could not initialize the player.', retry: false });
    }
  };
  socket.onclose = /** 保留关闭码供上层决定是否切换模式。 */ ({ code }) => fail(playbackFailure(code), code);
  socket.onmessage = /** 分流二进制媒体和文本控制消息。 */ ({ data }: MessageEvent<string | ArrayBuffer>) => {
    if (!active) return;
    if (typeof data !== 'string') return mse?.fragment(data);
    const message = signal(data);
    if (!message) return;
    if (message.type === 'error') {
      fail(message.value === 'UNSUPPORTED_CODEC'
        ? { message: 'This playback mode requires H.264 video.', retry: false }
        : { message: 'Could not connect to the stream or receive media. Check the stream status.', retry: true });
      return;
    }
    if (mode === 'rtc') void rtc?.signal(message);
    else mse?.signal(message);
  };

  return /** 先关闭媒体通道，再关闭信令连接。 */ () => {
    active = false;
    rtc?.close();
    mse?.close();
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  };
}

/** 建立播放连接并返回释放函数。 */
export function openPlayback(options: PlaybackOptions): () => void {
  const { mode, token, video } = options;
  const controller = new AbortController();
  let disconnect: (() => void) | undefined;

  /** 停止当前播放任务并释放占用。 */
  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    disconnect?.();
    video.pause();
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
  }

  /** 先释放连接再报告失败，避免关闭事件重复触发重连。 */
  function fail(failure: PlaybackFailure, closeCode?: number) {
    if (controller.signal.aborted) return;
    stop();
    options.onFailure(failure, closeCode);
  }

  const play = observeVideo(options, controller.signal, fail);
  // 延迟发起首次连接，确保调用方已取得释放连接的方法。
  queueMicrotask(/** 在当前调用结束后启动连接。 */ () => {
    if (controller.signal.aborted) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(playbackSocket(token, mode, options.baseUrl ?? window.location.href, options.live));
    } catch {
      fail({ message: 'Invalid playback URL.', retry: false });
      return;
    }
    disconnect = bindSocket(socket, options, play, fail);
  });

  return stop;
}
