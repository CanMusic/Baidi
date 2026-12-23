// 每个应用在后端复用一个客户端。切勿向浏览器透传令牌响应。
export function cloudClient(base, clientId, secret) {
  const root = base.replace(/\/+$/, '') + '/api/live'
  const basic = Buffer.from(clientId + ':' + secret).toString('base64')
  let token
  let refreshAt = 0

  async function request(path, options) {
    const response = await fetch(root + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(8000),
    })
    if (response.status === 204) return
    const result = await response.json()
    if (!response.ok) {
      const code = typeof result.error === 'string' ? result.error : result.error?.code
      throw Object.assign(new Error(code ?? 'CLOUD_ERROR'), { status: response.status })
    }
    return result
  }

  async function live(path, method = 'GET', body, retry = true) {
    if (Date.now() >= refreshAt) {
      const data = await request('/token', {
        method: 'POST',
        headers: { Authorization: 'Basic ' + basic },
        body: new URLSearchParams({ grant_type: 'client_credentials' }),
      })
      token = data.access_token
      refreshAt = Date.now() + (data.expires_in - 30) * 1000
    }
    try {
      const headers = { Authorization: 'Bearer ' + token }
      if (body) headers['Content-Type'] = 'application/json'
      return await request(path, { method, headers, body: JSON.stringify(body) })
    } catch (error) {
      // Cloud 重启可能使未到期的应用令牌失效。仅针对 401 重取一次。
      if (error.status !== 401 || !retry) throw error
      refreshAt = 0
      return live(path, method, body, false)
    }
  }

  return {
    sources: () => live('/sources'),
    create: sourceId => live('/sessions', 'POST', { sourceId }),
    renew: id => live('/sessions/' + encodeURIComponent(id) + '/keepalive', 'POST'),
    close: id => live('/sessions/' + encodeURIComponent(id), 'DELETE'),
  }
}
