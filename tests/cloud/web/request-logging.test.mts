import assert from 'node:assert/strict'
import test from 'node:test'
import { request } from '../../../apps/cloud/web/src/lib/request.ts'

test('浏览器按业务和状态限制告警，保留请求标识并过滤地址及响应正文', async t => {
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const warnings = t.mock.method(console, 'warn', () => {})
  t.mock.method(globalThis, 'fetch', async () => new Response('private', {
    status: 503, headers: { 'X-Request-Id': 'req-3' },
  }))
  /** 验证请求失败仍由调用端处理。 */
  const fail = (path: string) => assert.rejects(request(path), { status: 503, requestId: 'req-3' })
  await fail('/streams/private?token=private')
  now = 299_999
  await fail('/streams/private')
  await fail('/auth/private')
  assert.equal(warnings.mock.calls.length, 2)
  now++
  await fail('/streams/private')
  assert.equal(warnings.mock.calls.length, 3)
  const messages = JSON.stringify(warnings.mock.calls.map(call => call.arguments))
  assert.match(messages, /http.failed/)
  assert.match(messages, /req-3/)
  assert.doesNotMatch(messages, /private/)
})
