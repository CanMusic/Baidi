import { appPath } from '../lib/base-path.ts'

/** 获取本次播放使用的播放器标识。 */
export function playerId() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** 从嵌入链接读取直播会话参数。 */
export function embeddedSession(search: string) {
  const params = new URLSearchParams(search)
  const playbackToken = params.get('session')
  if (!playbackToken || !/^[\w-]+\.[\w-]+$/.test(playbackToken)) return
  const [id] = playbackToken.split('.')
  return { playbackToken, hlsUrl: appPath('/api/live/hls/' + id + '/index.m3u8'), autoplay: params.get('autoplay') !== 'false' }
}

/** 为媒体请求写入播放凭据和播放器标识。 */
export function authorize(xhr: XMLHttpRequest, session: string, player: string) {
  xhr.setRequestHeader('Authorization', 'Bearer ' + session)
  xhr.setRequestHeader('X-Player-Id', player)
}

/** 通知服务端结束本次播放。 */
export function endPlayback(session: string, player: string) {
  return fetch(appPath('/api/live/play/end'), {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, player }),
  }).catch(/** 断网时由服务端按超时回收观看需求。 */ () => {
    // 断网时，由服务端按最后一次媒体请求时间释放观看需求。
  })
}
