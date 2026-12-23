import { useState, type FormEvent } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router'
import { messageOf } from '../lib/request'
import { Button } from '../ui/button'
import { authApi } from './api'
import { updateCsrfToken } from './csrf'
import { loginReturnPath } from './return-path'
import { SessionCheck, useSession } from './SessionProvider'

/** 首次创建管理员并进入管理页面。 */
export function SetupPage({ product }: { product: string }) {
  const navigate = useNavigate()
  const location = useLocation()
  const { refresh, status, error: sessionError, checking } = useSession()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  /** 校验表单后提交，并处理成功或失败状态。 */
  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const result = await authApi.bootstrap(username, password)
      updateCsrfToken(result.csrfToken)
      await refresh()
      navigate(loginReturnPath((location.state as { from?: string } | null)?.from), { replace: true })
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  if (checking || sessionError || !status) return <SessionCheck />
  if (status.initialized && !status.user) return <Navigate to="/login" replace />
  if (status.user) return null

  return (
    <main className="grid min-h-dvh place-items-center bg-canvas px-4 py-12">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-line bg-surface p-7 shadow-sm">
        <h1 className="text-2xl font-semibold tracking-tight">初始化 {product} 管理员</h1>
        <p className="mt-2 text-sm text-muted">首次打开系统时创建管理员账号和密码。</p>
        <label className="mt-6 grid gap-2 text-sm font-medium">管理员账号
          <input autoComplete="username" required minLength={3} maxLength={64} value={username} onChange={event => setUsername(event.target.value)} className="field-control h-10 px-3 font-normal" />
        </label>
        <label className="mt-4 grid gap-2 text-sm font-medium">密码（至少 12 个字符）
          <input type="password" autoComplete="new-password" required minLength={12} value={password} onChange={event => setPassword(event.target.value)} className="field-control h-10 px-3 font-normal" />
        </label>
        {error && <p role="alert" className="mt-4 rounded-md border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger">{error}</p>}
        <Button type="submit" disabled={busy} className="mt-6 w-full">{busy ? '正在初始化' : '创建管理员'}</Button>
      </form>
    </main>
  )
}
