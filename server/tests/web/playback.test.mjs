import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { playHls } from '../../web/src/player/playback.ts'

const playback = { hlsUrl: '/index.m3u8', playbackToken: 'session', player: 'player' }

/** 用可控时钟和事件模拟 HLS 客户端，记录重连和释放结果。 */
function setup(context) {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const clients = []
  const statuses = []
  const video = Object.assign(new EventTarget(), { currentTime: 0, paused: false, play: context.mock.fn(async () => {}) })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const requests = context.mock.method(globalThis, 'fetch', async () => new Response())

  class Client extends EventEmitter {
    static Events = { MANIFEST_PARSED: 'manifest', ERROR: 'error' }

    /** 模拟已支持的浏览器。 */
    static isSupported() { return true }

    /** 保留授权配置和客户端创建顺序。 */
    constructor(config) {
      super()
      this.config = config
      clients.push(this)
    }

    /** 检查新客户端是否绑定原始视频元素。 */
    attachMedia(element) { assert.equal(element, video) }

    /** 检查每次连接使用的清单地址。 */
    loadSource(url) { assert.equal(url, playback.hlsUrl) }

    /** 模拟销毁时同步产生错误，验证不会重复重连。 */
    destroy() {
      this.destroyed = true
      this.emit('error', null, { fatal: true })
    }
  }

  const stop = playHls(Client, video, playback, value => statuses.push(value))
  context.after(/** 释放定时器并还原浏览器环境。 */ () => {
    stop()
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete globalThis.window
  })
  return { clients, statuses, stop, video, requests }
}

test('媒体请求携带播放凭据，只有播放位置推进后才显示Playing', context => {
  const { clients, statuses, video } = setup(context)
  const headers = new Headers()
  clients[0].config.xhrSetup({ setRequestHeader: headers.set.bind(headers) })
  assert.equal(headers.get('Authorization'), 'Bearer session')
  assert.equal(headers.get('X-Player-Id'), 'player')
  clients[0].emit('manifest')
  assert.equal(video.play.mock.callCount(), 1)
  video.dispatchEvent(new Event('timeupdate'))
  assert.deepEqual(statuses, ['Connecting'])
  video.currentTime = 1
  video.dispatchEvent(new Event('timeupdate'))
  assert.deepEqual(statuses, ['Connecting', 'Playing'])
})

test('画面停滞满十五秒时销毁旧连接，三秒后重连并忽略迟到的错误', context => {
  const { clients, statuses, requests } = setup(context)
  context.mock.timers.tick(14_999)
  assert.equal(clients[0].destroyed, undefined)
  context.mock.timers.tick(1)
  assert.equal(clients[0].destroyed, true)
  assert.equal(statuses.at(-1), 'Stream offline. Reconnecting…')
  context.mock.timers.tick(2999)
  assert.equal(clients.length, 1)
  context.mock.timers.tick(1)
  assert.equal(clients.length, 2)
  clients[0].emit('error', null, { response: { code: 401 } })
  assert.equal(requests.mock.callCount(), 0)
  assert.deepEqual(statuses, ['Connecting', 'Stream offline. Reconnecting…'])
})

test('非致命错误交给客户端恢复，编码不兼容时提示调整摄像机，退出页面取消重试', context => {
  const { clients, statuses, requests, stop } = setup(context)
  clients[0].emit('error', null, { fatal: false })
  assert.equal(clients[0].destroyed, undefined)
  clients[0].emit('error', null, { response: { code: 503, data: 'UNSUPPORTED_VIDEO' } })
  assert.equal(statuses.at(-1), 'Set the camera video codec to H.264')
  window.dispatchEvent(new Event('pagehide'))
  stop()
  context.mock.timers.tick(30_000)
  assert.equal(clients.length, 1)
  assert.equal(requests.mock.callCount(), 1)
  const [url, options] = requests.mock.calls[0].arguments
  assert.equal(url, '/api/live/play/end')
  assert.deepEqual(JSON.parse(options.body), { session: 'session', player: 'player' })
})

test('会话被占用时停止播放且不再重连', context => {
  const { clients, statuses, requests } = setup(context)
  clients[0].emit('error', null, { response: { code: 409 } })
  context.mock.timers.tick(30_000)
  assert.equal(clients.length, 1)
  assert.equal(clients[0].destroyed, true)
  assert.equal(statuses.at(-1), 'The playback session expired or is already in use')
  assert.equal(requests.mock.callCount(), 1)
})
