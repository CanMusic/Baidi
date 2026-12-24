import { setup } from '/session.js'

setup('/hls', ({ hlsUrl, playbackToken }, report, stop) => {
  if (!Hls.isSupported()) throw new Error('浏览器不支持此播放方式')
  const video = document.querySelector('video')
  const origin = new URL(hlsUrl).origin
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const playerId = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  let player
  let retry

  function connect() {
    const hls = player = new Hls({
      xhrSetup(xhr, url) {
        if (new URL(url).origin !== origin) throw new Error('清单引用了其他站点')
        xhr.open('GET', url)
        xhr.setRequestHeader('Authorization', 'Bearer ' + playbackToken)
        xhr.setRequestHeader('X-Player-Id', playerId)
        // 在库开始内部重试前处理 Cloud 的授权和退避指令。
        xhr.addEventListener('readystatechange', () => {
          if (xhr.readyState !== 2 || player !== hls) return
          if ([401, 403, 410].includes(xhr.status)) return stop('播放授权已失效')
          if (xhr.status === 503) reconnect(Number(xhr.getResponseHeader('Retry-After')) || 2)
        })
      },
    })
    hls.on(Hls.Events.ERROR, (_, error) => {
      if (player !== hls || !error.fatal) return
      if (error.type === Hls.ErrorTypes.NETWORK_ERROR) reconnect(2)
      else stop('无法播放此视频')
    })
    hls.on(Hls.Events.FRAG_BUFFERED, () => report(''))
    hls.attachMedia(video)
    hls.loadSource(hlsUrl)
  }

  function destroy() {
    clearTimeout(retry)
    const old = player
    player = undefined
    old?.destroy()
  }

  function reconnect(seconds) {
    destroy()
    report('等待视频恢复…')
    retry = setTimeout(connect, seconds * 1000)
  }

  connect()
  return destroy
})
