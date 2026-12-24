import { mediaLabels, mseCodecs, type MediaLabels, type PlaybackFailure, type Signal } from './protocol.ts';

const maxQueuedBytes = 8 * 1024 * 1024;
const retainedSeconds = 14;

/** 追赶直播位置，清理已播放的旧分片。 */
function maintainPlayback(video: HTMLVideoElement, buffer: SourceBuffer) {
  const ranges = buffer.buffered;
  if (!ranges.length) return;
  const last = ranges.length - 1;
  const start = ranges.start(last);
  const end = ranges.end(last);

  // 播放停滞后跳过积压内容，在最新帧前留出缓冲。
  if (video.currentTime < start || video.currentTime > end || end - video.currentTime > 2) {
    video.currentTime = Math.max(start, end - 0.25);
  }

  const cutoff = video.currentTime - retainedSeconds;
  if (cutoff > ranges.start(0) + 2) buffer.remove(0, cutoff);
}

/** 配额不足时尝试回收更短的历史片段。成功后由 updateend 重新写入队首。 */
function freeQuota(buffer: SourceBuffer, cutoff: number, error: unknown) {
  if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') return false;
  if (!buffer.buffered.length || cutoff <= buffer.buffered.start(0)) return false;
  try {
    buffer.remove(0, cutoff);
    return true;
  } catch {
    return false;
  }
}

/** 串行写入协商后的分片，限制等待写入的数据总量。 */
function queueFragments(video: HTMLVideoElement, source: MediaSource, buffer: SourceBuffer, fail: () => void) {
  const queued: ArrayBuffer[] = [];
  let queuedBytes = 0;

  /** 缓冲区写入或清理期间，等待下一次 updateend。 */
  function appendPending() {
    if (buffer.updating || source.readyState !== 'open') return;
    try {
      maintainPlayback(video, buffer);
      if (buffer.updating || !queued.length) return;
      const data = queued[0];
      // 写入成功再出队，配额不足时保留分片。
      buffer.appendBuffer(data);
      queued.shift();
      queuedBytes -= data.byteLength;
    } catch (error) {
      if (!freeQuota(buffer, video.currentTime - retainedSeconds, error)) fail();
    }
  }

  buffer.addEventListener('updateend', appendPending);
  buffer.addEventListener('error', fail);
  return {
    /** 接收非空分片，队列超限时终止本次播放。 */
    push(data: ArrayBuffer) {
      if (!data.byteLength) return;
      if (queuedBytes + data.byteLength > maxQueuedBytes) return fail();
      queued.push(data);
      queuedBytes += data.byteLength;
      appendPending();
    },
    /** 丢弃队列并停止监听缓冲区。 */
    close() {
      buffer.removeEventListener('updateend', appendPending);
      buffer.removeEventListener('error', fail);
      queued.length = 0;
    },
  };
}

/** 建立 MSE 媒体通道，收到可播放的编码后再创建分片队列。 */
export function connectMse(
  video: HTMLVideoElement,
  send: (message: Signal) => void,
  media: (labels: MediaLabels) => void,
  fail: (failure: PlaybackFailure) => void,
) {
  const managed = (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  const Source = managed ?? (typeof MediaSource === 'undefined' ? undefined : MediaSource);
  const codecs = Source && mseCodecs((type) => Source.isTypeSupported(type));
  if (!Source || !codecs) {
    fail({ message: 'This browser does not support H.264 playback over MSE.', retry: false });
    return;
  }

  const source = new Source();
  let queue: ReturnType<typeof queueFragments> | undefined;
  let active = true;
  /** 上报缓冲区异常并终止当前播放尝试。 */
  const bufferFailure = () => fail({ message: 'The video could not be decoded or the buffer is full.', retry: true });

  source.addEventListener('sourceopen', /** 缓冲区可用后协商。 */ () => {
    if (active) send({ type: 'mse', value: codecs });
  }, { once: true });
  const release = attachSource(video, source, Boolean(managed));

  return {
    /** 只接受第一次有效协商，避免重复创建缓冲区。 */
    signal({ type, value }: Signal) {
      if (!active || type !== 'mse' || queue || !value) return;
      const labels = mediaLabels(value);
      if (!Source.isTypeSupported(value) || !labels.videoCodec) {
        fail({ message: 'This stream does not provide H.264 video this browser can play.', retry: false });
        return;
      }
      try {
        queue = queueFragments(video, source, source.addSourceBuffer(value), bufferFailure);
        media(labels);
      } catch {
        bufferFailure();
      }
    },
    /** 协商成功后才接收媒体分片。 */
    fragment(data: ArrayBuffer) {
      if (active) queue?.push(data);
    },
    /** 停止协商和写入，释放本次连接创建的地址。 */
    close() {
      active = false;
      queue?.close();
      release?.();
    },
  };
}

/** 托管媒体源直接绑定视频元素，普通媒体源需要创建和回收临时地址。 */
function attachSource(video: HTMLVideoElement, source: MediaSource, managed: boolean) {
  if (managed) {
    video.disableRemotePlayback = true;
    video.srcObject = source;
    return;
  }
  const url = URL.createObjectURL(source);
  video.src = url;
  return /** 回收普通媒体源的临时地址。 */ () => URL.revokeObjectURL(url);
}
