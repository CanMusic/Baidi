import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api, ApiError, messageOf } from '../../web/src/api.ts'
import { authApi } from '../../web/src/auth/api.ts'

function awaitAbort(signal: AbortSignal) {
  return new Promise<Response>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

test('管理读取超时后返回错误，写操作仍使用调用者指定的信号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals: (AbortSignal | null | undefined)[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    signals.push(options.signal)
    if (options.method === 'POST') return new Response(null, { status: 204 })
    return awaitAbort(options.signal!)
  })
  const request = assert.rejects(api.system(), { name: 'TimeoutError', message: 'The request timed out. Try again.' })
  t.mock.timers.tick(10_000)
  await request
  assert.equal(signals[0]?.aborted, true)

  const caller = new AbortController()
  await api.onvif.profiles('scan', { deviceId: 'device' }, caller.signal)
  assert.equal(signals[1], caller.signal)
})

test('登录状态区分读取取消、错误响应和明确未登录', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => awaitAbort(options.signal!))
  const controller = new AbortController()
  const pending = assert.rejects(authApi.status(controller.signal), { name: 'AbortError' })
  controller.abort()
  await pending

  fetchMock.mock.mockImplementationOnce(async () => new Response('proxy failure', {
    status: 502, headers: { 'X-Request-Id': 'req-status' },
  }))
  await assert.rejects(authApi.status(), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.status, 502)
    assert.equal(messageOf(error), 'Request failed (502) (request ID req-status)')
    return true
  })

  fetchMock.mock.mockImplementationOnce(async () => Response.json({}))
  await assert.rejects(authApi.status(), /invalid sign-in status/)
  const signedOut = { initialized: true, bootstrapAvailable: false }
  fetchMock.mock.mockImplementationOnce(async () => Response.json(signedOut))
  assert.deepEqual(await authApi.status(), signedOut)
})

test('本地视频源筛选只提交启用、拉流、录像和收藏条件', async t => {
  let requestedUrl = ''
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    requestedUrl = String(url)
    return Response.json({ items: [], total: 0, page: 1, pageSize: 20 })
  })

  await api.list('', 1, 20, undefined, { enabled: 'false', state: 'not-pulling', favorite: 'true', recordingState: 'recording' })
  const params = new URL(requestedUrl, 'http://localhost').searchParams
  assert.deepEqual(Object.fromEntries(params), {
    q: '', page: '1', pageSize: '20', enabled: 'false', state: 'not-pulling', favorite: 'true', recordingState: 'recording',
  })
  await api.list('', 1, 20, undefined, { enabled: undefined })
  assert.equal(requestedUrl, '/api/streams?q=&page=1&pageSize=20')
})
