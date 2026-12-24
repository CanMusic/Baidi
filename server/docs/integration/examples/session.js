async function post(path, params = {}) {
  const response = await fetch(path + '?' + new URLSearchParams(params), {
    method: 'POST', headers: { 'X-WebRTSP-Example': '1' },
    keepalive: path === '/close', signal: AbortSignal.timeout(12000),
  })
  if (response.status === 204) return
  const data = await response.json()
  if (!response.ok) throw Object.assign(new Error(data.code), { status: response.status })
  return data
}

export async function setup(path, play) {
  const sources = document.querySelector('select')
  const button = document.querySelector('button')
  const report = message => { document.querySelector('output').textContent = message }
  let current

  function stop(message = '') {
    if (!current) return
    const { id, destroy, timer } = current
    current = undefined
    clearInterval(timer)
    destroy?.()
    if (id) post('/close', { id }).catch(() => console.warn('结束会话失败，等待超时释放'))
    sources.disabled = false
    button.textContent = '播放'
    report(message)
  }

  async function start() {
    const session = current = {}
    sources.disabled = true
    button.textContent = '停止'
    report('正在连接…')
    try {
      const data = await post(path, { sourceId: sources.value })
      // 用户可能在创建请求完成前停止播放。
      if (current !== session) return await post('/close', { id: data.id })
      session.id = data.id
      session.timer = setInterval(async () => {
        try {
          await post('/renew', { id: data.id })
        } catch (error) {
          if (current !== session) return
          if ([401, 403, 404, 410].includes(error.status)) stop(error.message)
          else report('续期失败，正在重试…')
        }
      }, 30000)
      report('')
      session.destroy = play(data, report, stop)
    } catch (error) {
      if (current === session) stop(error.message)
    }
  }

  window.addEventListener('pagehide', () => stop())
  button.onclick = () => current ? stop() : start()
  try {
    const { items } = await post('/sources')
    for (const { id, name, available } of items) {
      const option = new Option(name + (available ? '' : '（离线）'), id)
      option.disabled = !available
      sources.add(option)
    }
    const first = items.find(item => item.available)
    if (!first) return report('暂无可用视频源')
    sources.value = first.id
    button.disabled = false
  } catch (error) {
    report(error.message)
  }
}
