// Changfeng UX 2bafd35 · server/auth.js
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifySync } from 'otplib'

const lifetime = 7 * 24 * 60 * 60
const cookieName = '__Secure-baidi_sid'
const digest = (value) => createHash('sha256').update(value).digest('hex')

/** 仅使用固定提示和文件系统错误码，避免启动日志包含密钥或文件内容。 */
export class TotpSecretError extends Error {
  constructor(code) {
    super(code === 'TOTP_SECRET_INVALID' ? 'TOTP Secret 格式无效，请检查 Base32 密钥' : 'TOTP Secret 读取失败，请检查文件挂载和权限')
    this.code = code
  }
}

export function createAuth({
  secretFile = join(homedir(), '.config', 'totp', 'secret'),
  stateFile = join(homedir(), '.local', 'state', 'baidi', 'auth.json'),
  now = Date.now,
} = {}) {
  let state
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    state = { sid: null, last: null, sessions: {} }
  }

  function save(next) {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 })
    const temporary = stateFile + '.tmp'
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flush: true })
    renameSync(temporary, stateFile)
    state = next
  }

  /** 启动失败时保留系统错误码，运行中读取失败时撤销现有会话。 */
  function readSecret(required) {
    let raw
    try {
      raw = readFileSync(secretFile, 'utf8').trim().toUpperCase()
    } catch (error) {
      if (required) throw new TotpSecretError(error.code)
      return null
    }
    const match = /^([A-Z2-7]+)(=*)$/.exec(raw)
    if (!match) return null
    const [, secret, padding] = match
    const remainder = secret.length % 8
    if (secret.length < 26 || ![0, 2, 4, 5, 7].includes(remainder)) return null
    if (padding && padding.length !== (8 - remainder) % 8) return null
    const unusedBits = secret.length * 5 % 8
    const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(secret.at(-1))
    if (last & ((1 << unusedBits) - 1)) return null
    return secret
  }

  function currentSecret(required = false) {
    const secret = readSecret(required)
    if (required && !secret) throw new TotpSecretError('TOTP_SECRET_INVALID')
    const sid = secret && digest('changfeng:' + secret)
    if (sid !== state.sid) save({ sid, last: null, sessions: {} })
    return secret
  }

  function login(code) {
    const secret = currentSecret()
    if (!secret || typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return null
    const epoch = now()
    let result
    try {
      result = verifySync({
        secret, token: code, algorithm: 'sha1', digits: 6, period: 30,
        epoch: Math.floor(epoch / 1000), epochTolerance: 30,
        ...(state.last === null ? {} : { afterTimeStep: state.last }),
      })
    } catch {
      return null
    }
    if (!result.valid) return null
    const sessions = Object.fromEntries(Object.entries(state.sessions).filter(([, expires]) => expires > epoch))
    const token = randomBytes(32).toString('base64url')
    sessions[digest(token)] = epoch + lifetime * 1000
    // Commit the replay watermark and session together before delivering the cookie.
    save({ ...state, last: result.timeStep, sessions })
    return token
  }

  function session(cookieHeader = '') {
    const secret = currentSecret()
    const token = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
    if (!secret || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const key = digest(token)
    return state.sessions[key] > now() ? key : null
  }

  function logout(key) {
    const sessions = { ...state.sessions }
    delete sessions[key]
    save({ ...state, sessions })
  }

  currentSecret(true)
  return { login, session, logout }
}

export function sessionCookie(token = '', path = '/') {
  return `${cookieName}=${token}; Path=${path}; HttpOnly; Secure; SameSite=Strict; Max-Age=${token ? lifetime : 0}`
}
