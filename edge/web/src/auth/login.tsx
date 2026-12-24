import { useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { ShieldCheck } from 'lucide-react'
import { Button } from '../ui/button'
import { authApi } from './api'
import { updateCsrfToken } from './csrf'
import { loginReturnPath } from './return-path'
import { SessionCheck, useSession } from './SessionProvider'
import { messageOf } from '../lib/request'

/** 校验登录表单并返回原访问页面。 */
export function LoginPage({ product }: { product: string }) {
  const { status, error: sessionError, checking, refresh } = useSession()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()

  /** 校验表单后提交，并处理成功或失败状态。 */
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await authApi.login(username, password)
      updateCsrfToken(result.csrfToken)
      await refresh()
      navigate(loginReturnPath(location.state?.from), { replace: true })
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  if (checking || sessionError || !status) return <SessionCheck />

  return (
    <main className="grid min-h-dvh place-items-center bg-canvas px-4 py-12">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-line bg-surface p-7 shadow-sm">
        <div className="mb-7 grid size-11 place-items-center rounded-xl bg-primary text-primary-ink"><ShieldCheck aria-hidden /></div>
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to {product}</h1>
        <p className="mt-2 text-sm text-muted">Enter your administrator username and password.</p>
        <label className="mt-6 grid gap-2 text-sm font-medium">Username
          <input autoComplete="username" required disabled={busy} value={username} onChange={event => setUsername(event.target.value)} className="field-control h-10 px-3 font-normal" />
        </label>
        <label className="mt-4 grid gap-2 text-sm font-medium">Password
          <input type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} className="field-control h-10 px-3 font-normal" />
        </label>
        {error && <p role="alert" className="mt-4 rounded-md border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger">{error}</p>}
        <Button type="submit" disabled={busy} className="mt-6 w-full">{busy ? 'Signing in…' : 'Sign in'}</Button>
        {status.bootstrapAvailable && <p className="mt-5 text-center text-sm text-muted">First time here? <Link to="/setup" className="font-medium text-ink underline underline-offset-4">Set up an administrator account</Link></p>}
      </form>
    </main>
  )
}
