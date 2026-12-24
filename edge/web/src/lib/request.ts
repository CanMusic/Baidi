import { appPath } from './base-path.ts'
import { currentCsrfToken } from '../auth/csrf.ts'

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly requestId?: string

  /** 保存接口错误状态及诊断信息。 */
  constructor(message: string, status: number, code?: string, requestId?: string) {
    super(message)
    this.status = status
    this.code = code
    this.requestId = requestId
  }
}

class AuthenticationRequiredError extends Error {
  /** 标识当前操作需要重新登录。 */
  constructor() { super('Sign in to continue.'); }
}

/** 为读取操作设置超时并传递调用方的取消信号。 */
export async function readWithTimeout<T>(
  upstream: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  /** 将上游取消原因传递给当前请求。 */
  const abort = () => controller.abort(upstream?.reason)
  upstream?.addEventListener('abort', abort, { once: true })
  if (upstream?.aborted) abort()
  const timer = setTimeout(/** 到达读取时限后取消请求。 */ () => controller.abort(new DOMException('The request timed out. Try again.', 'TimeoutError')), 10_000)
  try {
    return await read(controller.signal)
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    throw error
  } finally {
    clearTimeout(timer)
    upstream?.removeEventListener('abort', abort)
  }
}

// 使用首段业务路径和状态码去重。资源标识和查询参数不进入控制台。
const lastWarnings = new Map<string, number>()

/** 发送带会话保护的请求并转换接口错误。 */
export async function request<T>(path: string, options?: { signal?: AbortSignal; method?: string; body?: unknown; keepalive?: boolean }): Promise<T> {
  const headers: Record<string, string> = {}
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json'
  const csrf = currentCsrfToken()
  if (csrf && options?.method && !['GET', 'HEAD'].includes(options.method)) headers['x-csrf-token'] = csrf
  /** 发送请求并统一处理会话过期和接口错误。 */
  async function send(signal?: AbortSignal): Promise<T> {
    const response = await fetch(appPath(`/api${path}`), {
      signal,
      method: options?.method,
      cache: 'no-store',
      keepalive: options?.keepalive,
      ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(!Object.keys(headers).length ? {} : { headers }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      if (signal?.aborted) throw signal.reason
      if (response.status === 401 && payload?.error?.code === 'AUTHENTICATION_REQUIRED') {
        window.dispatchEvent(new Event('webrtsp:auth-expired'))
        throw new AuthenticationRequiredError()
      }
      const key = path.split(/[/?]/)[1] + ':' + response.status
      if (response.status >= 500 && Date.now() - (lastWarnings.get(key) ?? -Infinity) >= 300_000) {
        lastWarnings.set(key, Date.now())
        console.warn('Server request failed', { event: 'http.failed', status: response.status, requestId: response.headers.get('X-Request-Id') })
      }
      throw new ApiError(payload?.error?.message || `Request failed (${response.status})`, response.status,
        payload?.error?.code, response.headers.get('X-Request-Id') ?? undefined)
    }
    if (response.status === 204) return undefined as T
    return response.json() as Promise<T>
  }
  return ['GET', 'HEAD'].includes(options?.method ?? 'GET')
    ? readWithTimeout(options?.signal, send)
    : send(options?.signal)
}

/** 提取可展示的错误信息和请求标识。 */
export function messageOf(error: unknown) {
  if (error instanceof ApiError && error.requestId) return `${error.message} (request ID ${error.requestId})`
  return error instanceof Error ? error.message : 'Request failed.'
}
