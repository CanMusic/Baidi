import test from 'node:test'
import assert from 'node:assert/strict'
import { currentCsrfToken, updateCsrfToken } from '../../../apps/edge/web/src/auth/csrf.ts'
import { loginReturnPath } from '../../../apps/edge/web/src/auth/return-path.ts'

test('客户端 CSRF 状态可更新和清除', () => {
  updateCsrfToken('token-one')
  assert.equal(currentCsrfToken(), 'token-one')
  updateCsrfToken(undefined)
  assert.equal(currentCsrfToken(), undefined)
})

test('登录返回同源管理播放地址并保留查询参数和片段', () => {
  const path = '/rtc.html?token=CAM01&autoplay=true#live'
  assert.equal(loginReturnPath(path), path)
  assert.equal(loginReturnPath('/recordings/files'), '/recordings/files')
  for (const unsafe of [undefined, 'https://outside.example/play', '//outside.example', '/\\outside.example', '/a/..//outside.example']) {
    assert.equal(loginReturnPath(unsafe), '/')
  }
})
