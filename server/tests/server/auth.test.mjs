import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRequire } from 'node:module'
const { generateSync } = createRequire(new URL('../../server/package.json', import.meta.url))('otplib')
import { createAuth, sessionCookie } from '../../server/dist/auth/auth.js'
import { diagnostic } from '../../server/dist/core/logger.js'
import { checkLogin, recordFailure } from '../../server/dist/auth/rate-limit.js'

// RFC test vector, unrelated to the deployed authenticator.
const fixture = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const replacement = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'changfeng-auth-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const secretFile = join(directory, 'fixture')
  const stateFile = join(directory, 'auth.json')
  let timestamp = 1800000010000
  const auth = () => createAuth({ secretFile, stateFile, now: () => timestamp })
  const code = (offset = 0, secret = fixture) => generateSync({ secret, epoch: timestamp / 1000 + offset })
  return { auth, code, secretFile, setSecret: (secret) => writeFileSync(secretFile, secret), advance: (ms) => { timestamp += ms } }
}

test('启动时区分验证码文件缺失、挂载为目录和格式错误，日志不含密钥', t => {
  const { auth, setSecret, secretFile } = setup(t)
  assert.throws(auth, { code: 'ENOENT', message: /TOTP Secret/ })
  mkdirSync(secretFile)
  assert.throws(auth, { code: 'EISDIR', message: /TOTP Secret/ })
  rmSync(secretFile, { recursive: true })
  for (const value of ['', 'INVALID-BASE32', 'TOOSHORT', fixture + '=', fixture.slice(0, 25) + 'B']) {
    setSecret(value)
    assert.throws(auth, error => {
      const details = diagnostic(error)
      assert.equal(details.code, 'TOTP_SECRET_INVALID')
      assert.doesNotMatch(JSON.stringify(details), /GEZDGNBV|INVALID-BASE32|changfeng-auth-/)
      return true
    })
  }
})

test('运行中密钥失效时拒绝访问，恢复原密钥后旧会话仍失效', t => {
  const { auth, code, setSecret } = setup(t)
  setSecret(fixture)
  const gate = auth()
  const cookie = sessionCookie(gate.login(code()))
  assert.ok(gate.session(cookie))
  setSecret('')
  assert.equal(gate.session(cookie), null)
  assert.equal(gate.login(code()), null)
  setSecret(fixture)
  assert.equal(gate.session(cookie), null)
})

test('validates ±1 step, rejects replay across restart and isolates the session cookie', (t) => {
  const { auth, code, setSecret } = setup(t)
  assert.throws(auth, /TOTP Secret/)
  setSecret('INVALID-BASE32')
  assert.throws(auth, /TOTP Secret/)
  setSecret(fixture)
  const gate = auth()
  assert.equal(gate.login(code(-60)), null)
  assert.equal(gate.login(code(60)), null)
  assert.ok(gate.login(code(-30)))
  const token = gate.login(code())
  assert.ok(token)
  const cookie = sessionCookie(token)
  assert.match(cookie, /^__Secure-baidi_sid=.*; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800$/)
  const restarted = auth()
  assert.equal(restarted.login(code()), null)
  assert.equal(restarted.session('console_sid=' + token), null)
  assert.ok(restarted.session(cookie))
  assert.ok(restarted.login(code(30)))
  restarted.logout(restarted.session(cookie))
  assert.equal(auth().session(cookie), null)
})

test('expires sessions at seven days and revokes them when the file changes', (t) => {
  const { auth, code, setSecret, advance } = setup(t)
  setSecret(fixture)
  const gate = auth()
  const cookie = sessionCookie(gate.login(code()))
  advance(604799999)
  assert.ok(gate.session(cookie))
  advance(1)
  assert.equal(gate.session(cookie), null)
  const second = sessionCookie(gate.login(code()))
  assert.ok(gate.session(second))
  setSecret(replacement)
  assert.equal(gate.session(second), null)
  assert.ok(gate.login(code(0, replacement)))
  setSecret(fixture)
  assert.equal(gate.session(second), null)
})

test('limits individual attempts and global failures', () => {
  for (let i = 0; i < 8; i++) assert.ok(checkLogin('single').allowed)
  assert.equal(checkLogin('single').allowed, false)
  for (let i = 0; i < 30; i++) {
    assert.ok(checkLogin('fixture-' + i).allowed)
    recordFailure('fixture-' + i)
  }
  assert.ok(checkLogin('new-client').retryAfter > 0)
})
