import type { default as Hls, ErrorData } from 'hls.js'
import { authorize, endPlayback } from './session.ts'

interface Playback {
  hlsUrl: string
  playbackToken: string
  player: string
}

interface SessionOptions extends Playback {
  Client: typeof Hls
  video: HTMLVideoElement
  status: (value: string) => void
}

/** 检查浏览器支持后建立 HLS Play并返回释放函数。 */
export function playHls(Client: typeof Hls, video: HTMLVideoElement, playback: Playback, status: SessionOptions['status']) {
  if (!Client.isSupported()) {
    status('This browser does not support HLS playback')
    return
  }
  return new HlsSession({ ...playback, Client, video, status }).start()
}

/** 每次重连替换 HLS 客户端，保留同一个Play凭据和进度检查。 */
class HlsSession {
  private readonly options: SessionOptions
  private client?: Hls
  private retry?: ReturnType<typeof setTimeout>
  private watchdog?: ReturnType<typeof setInterval>
  private stopped = false
  private lastProgress = 0
  private position = 0

  /** 保存本次Play所用的视频元素、Play器标识和回调。 */
  constructor(options: SessionOptions) {
    this.options = options
  }

  /** 绑定页面事件，定期检查清单停更和网络请求挂起。 */
  start() {
    const { video, status } = this.options
    this.watchdog = setInterval(/** 连接长时间未出帧时重新请求媒体。 */ () => {
      if (this.client && Date.now() - this.lastProgress >= 15_000) this.reconnect()
    }, 3000)
    status('Connecting')
    window.addEventListener('pagehide', this.stop)
    video.addEventListener('timeupdate', this.progress)
    this.connect()
    return this.stop
  }

  /** 结束Play并释放观看占用，页面退出与组件卸载共用此入口。 */
  private stop = () => {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.watchdog)
    clearTimeout(this.retry)
    this.client?.destroy()
    const { video, playbackToken, player } = this.options
    video.removeEventListener('timeupdate', this.progress)
    window.removeEventListener('pagehide', this.stop)
    void endPlayback(playbackToken, player)
  }

  /** 仅当playback position实际改变时更新状态。 */
  private progress = () => {
    const { video, status } = this.options
    if (!this.client || video.currentTime === this.position || video.paused) return
    this.position = video.currentTime
    this.lastProgress = Date.now()
    status('Playing')
  }

  /** 清理失效连接后重新请求媒体。 */
  private reconnect(message = 'Stream offline. Reconnecting…') {
    if (this.stopped || !this.client) return
    const previous = this.client
    // 先清除当前客户端，忽略销毁过程中触发的错误。
    this.client = undefined
    previous.destroy()
    this.options.status(message)
    this.retry = setTimeout(() => this.connect(), 3000)
  }

  /** 会话失效时停止Play，普通分片错误由 HLS 客户端自行恢复。 */
  private handleError(error: ErrorData) {
    const code = error.response?.code
    if (code === 401 || code === 403 || code === 409 || code === 410) {
      this.stop()
      this.options.status('The playback session expired or is already in use')
      return
    }
    if (!error.fatal && code !== 503 && code !== 404) return
    const body = error.response?.data
    const unsupported = typeof body === 'string' && body.includes('UNSUPPORTED_VIDEO')
    this.reconnect(unsupported ? 'Set the camera video codec to H.264' : undefined)
  }

  /** 建立当前会话的连接。 */
  private connect() {
    const { Client, video, hlsUrl, playbackToken, player, status } = this.options
    this.lastProgress = Date.now()
    const hls = new Client({
      lowLatencyMode: false,
      /** 为媒体请求添加Play授权和Play器标识。 */
      xhrSetup: xhr => authorize(xhr, playbackToken, player),
    })
    this.client = hls
    hls.on(Client.Events.MANIFEST_PARSED, /** 收到可用媒体后启动Play。 */ () => {
      void video.play().catch(/** 仅处理当前Play器的启动失败。 */ () => {
        if (this.client === hls && !this.stopped) status('Click to play')
      })
    })
    hls.on(Client.Events.ERROR, /** 忽略已销毁客户端迟到的故障。 */ (_, error) => {
      if (this.client === hls && !this.stopped) this.handleError(error)
    })
    hls.attachMedia(video)
    hls.loadSource(hlsUrl)
  }
}
