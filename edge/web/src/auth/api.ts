import { ApiError, readWithTimeout } from '../lib/request.ts'
import { appPath } from '../lib/base-path.ts'
import { currentCsrfToken } from './csrf.ts'

class AuthRequestError extends ApiError {

  /** 保存认证请求失败的 HTTP 状态、业务码和请求标识。 */
  constructor(message: string, status: number, code: string | undefined, requestId?: string) {
    super(message, status, code, requestId)
  }
}

/** 发送认证请求并处理登录接口错误。 */
async function authRequest<T>(path: string, body?: unknown, upstream?: AbortSignal): Promise<T> {
  const csrf = path === '/logout' ? currentCsrfToken() : undefined
  /** 提交当前认证请求并检查会话响应。 */
  async function send(signal?: AbortSignal): Promise<T> {
    const response = await fetch(appPath('/api/auth' + path), {
      method: body === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      signal,
      ...(body === undefined ? {} : {
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}) },
        body: JSON.stringify(body),
      }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      if (signal?.aborted) throw signal.reason
      throw new AuthRequestError(payload?.error?.message || `Request failed (${response.status})`, response.status,
        payload?.error?.code, response.headers.get('X-Request-Id') ?? undefined)
    }
    if (response.status === 204) return undefined as T
    return response.json() as Promise<T>
  }
  return body === undefined ? readWithTimeout(upstream, send) : send(upstream)
}

export interface AuthStatus {
  initialized: boolean
  bootstrapAvailable: boolean
  user?: { id: number; username: string }
  csrfToken?: string
}

interface AuthResult {
  user?: AuthStatus['user']
  csrfToken?: string
}

export const authApi = {
  /** 获取并校验当前登录和初始化状态。 */
  async status(signal?: AbortSignal) {
    const status = await authRequest<AuthStatus>('/status', undefined, signal)
    if (typeof status?.initialized !== 'boolean' || typeof status.bootstrapAvailable !== 'boolean') {
      throw new Error('The server returned an invalid sign-in status.')
    }
    return status
  },
  /** 在尚未初始化时创建首个管理员账号。 */
  bootstrap: (username: string, password: string) =>
    authRequest<{ user: AuthStatus['user']; csrfToken: string }>('/bootstrap', { username, password }),
  /** 校验凭据并建立登录会话。 */
  login: (username: string, password: string) =>
    authRequest<AuthResult>('/login', { username, password }),
  /** 注销当前登录会话。 */
  logout: () => authRequest<void>('/logout', {}),
}
