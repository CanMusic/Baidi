import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api } from '../../../apps/edge/web/src/api.ts'

test('发现接口编码不透明标识，并按各步骤限定请求字段', async (context) => {
  const requests: Array<{ path: string; method?: string; body?: unknown }> = []
  context.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    requests.push({ path: input, method: options?.method, body: options?.body ? JSON.parse(String(options.body)) : undefined })
    return options?.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : Response.json({})
  })

  await api.onvif.start({ startIp: '10.0.0.100', endIp: '10.0.1.20', rtspPort: 10554 })
  await api.onvif.status('a/b')
  await api.onvif.profiles('a/b', { deviceId: 'one' })
  await api.onvif.profiles('a/b', { deviceId: 'one', credentials: { username: 'onvif', password: 'credential' } })
  await api.onvif.autoPreview('a/b', { deviceId: 'one' })
  await api.onvif.verify('a/b', { deviceId: 'one', profileId: 'main', transport: 'tcp' })
  await api.onvif.verify('a/b', { deviceId: 'one', rtspUrl: 'rtsp://10.0.0.3:10554/live', transport: 'udp' })
  await api.onvif.save('a/b', { verificationId: 'ok', name: '门厅', token: 'lobby', enabled: true, pullMode: 'on-demand' })
  await api.onvif.cancel('a/b')

  assert.deepEqual(requests, [
    { path: '/api/onvif/scans', method: 'POST', body: { startIp: '10.0.0.100', endIp: '10.0.1.20', rtspPort: 10554 } },
    { path: '/api/onvif/scans/a%2Fb', method: undefined, body: undefined },
    { path: '/api/onvif/scans/a%2Fb/profiles', method: 'POST', body: { deviceId: 'one' } },
    { path: '/api/onvif/scans/a%2Fb/profiles', method: 'POST', body: { deviceId: 'one', credentials: { username: 'onvif', password: 'credential' } } },
    { path: '/api/onvif/scans/a%2Fb/auto-preview', method: 'POST', body: { deviceId: 'one' } },
    { path: '/api/onvif/scans/a%2Fb/verify', method: 'POST', body: { deviceId: 'one', profileId: 'main', transport: 'tcp' } },
    { path: '/api/onvif/scans/a%2Fb/verify', method: 'POST', body: { deviceId: 'one', rtspUrl: 'rtsp://10.0.0.3:10554/live', transport: 'udp' } },
    { path: '/api/onvif/scans/a%2Fb/streams', method: 'POST', body: { verificationId: 'ok', name: '门厅', token: 'lobby', enabled: true, pullMode: 'on-demand' } },
    { path: '/api/onvif/scans/a%2Fb', method: 'DELETE', body: undefined },
  ])
})
