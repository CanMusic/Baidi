import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { messageOf } from '../lib/request'
import { Button } from '../ui/button'
import { authApi, type AuthStatus } from './api'
import { updateCsrfToken } from './csrf'

interface SessionValue {
  status: AuthStatus | null
  error: string
  checking: boolean
  refresh: () => Promise<void>
  signOut: () => Promise<void>
}

const SessionContext = createContext<SessionValue | null>(null)

/** 维护登录状态并响应会话过期事件。 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null)
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(true)
  const pending = useRef<AbortController | null>(null)

  const refresh = useCallback(/** 中止上次检查并获取最新认证状态。 */ async () => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setError('')
    setChecking(true)
    try {
      const next = await authApi.status(controller.signal)
      if (controller.signal.aborted) return
      setStatus(next)
      updateCsrfToken(next.csrfToken)
    } catch (cause) {
      if (!controller.signal.aborted) setError(messageOf(cause))
    } finally {
      if (pending.current === controller) {
        pending.current = null
        if (!controller.signal.aborted) setChecking(false)
      }
    }
  }, [])

  useEffect(/** 挂载时检查登录状态，卸载时终止请求。 */ () => {
    void refresh()
    return () => pending.current?.abort()
  }, [refresh])

  const clearSession = useCallback(/** 清除本次会话的令牌和认证状态。 */ () => {
    pending.current?.abort()
    updateCsrfToken(undefined)
    setError('')
    setChecking(false)
    setStatus(previous => previous ? { ...previous, user: undefined, csrfToken: undefined } : previous)
  }, [])

  useEffect(/** 订阅会话过期通知并在卸载时移除。 */ () => {
    window.addEventListener('webrtsp:auth-expired', clearSession)
    return () => window.removeEventListener('webrtsp:auth-expired', clearSession)
  }, [clearSession])

  /** 清理本地会话并回到未登录状态。 */
  async function signOut() {
    await authApi.logout()
    clearSession()
  }

  return <SessionContext.Provider value={{ status, error, checking, refresh, signOut }}>{children}</SessionContext.Provider>
}

/** 获取当前认证上下文。 */
export function useSession() {
  const value = useContext(SessionContext)
  if (!value) throw new Error('SessionProvider is missing.')
  return value
}

/** 只允许已认证用户访问受保护页面。 */
export function RequireSession({ children }: { children: ReactNode }) {
  const { status, error, checking } = useSession()
  const location = useLocation()
  const navigate = useNavigate()

  useEffect(/** 根据初始化和登录状态选择下一页。 */ () => {
    if (!checking && !error && status && !status.user) {
      navigate(status.initialized ? '/login' : '/setup', { replace: true, state: { from: location.pathname + location.search + location.hash } })
    }
  }, [checking, error, status, location.pathname, location.search, location.hash, navigate])

  if (checking || error || !status) return <SessionCheck />
  if (!status.user) return null
  return children
}

/** 显示会话检查过程及失败后的重试入口。 */
export function SessionCheck() {
  const { error, refresh } = useSession()
  if (!error) return <p role="status" className="p-6 text-sm text-muted">Checking your session…</p>
  return <div className="grid justify-items-start gap-3 p-6">
    <p role="alert" className="text-sm text-danger">Could not check your session. {error}</p>
    <Button variant="outline" onClick={() => void refresh()}>Try again</Button>
  </div>
}
