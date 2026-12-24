import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { KeyRound, Plus, ShieldCheck, UserRound, UserRoundX } from 'lucide-react'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'

type Account = { id: number; username: string; enabled: boolean; createdAt: number }

/** 生成仅用于本次账号操作的临时密码。 */
function temporaryPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#'
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return Array.from(bytes, value => alphabet[value % alphabet.length]).join('')
}

type CreateAccount = (username: string, password: string, onCreated: () => void) => Promise<void>

/** 加载账号并在每次修改成功后刷新列表。 */
function useAccounts() {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const load = useCallback(/** 获取管理员账号列表。 */ async (signal?: AbortSignal) => {
    const result = await api.accounts.list(signal)
    setAccounts(result.items)
  }, [])

  useEffect(/** 打开账号页时加载数据。 */ () => {
    const controller = new AbortController()
    void load(controller.signal).catch(/** 忽略已取消的账号列表请求。 */ cause => { if (!controller.signal.aborted) setError(messageOf(cause)) })
    return () => controller.abort()
  }, [load])

  /** 统一处理写入和列表刷新失败，保留已成功签发的临时密码。 */
  async function change(operation: () => Promise<unknown>) {
    setError('')
    try {
      await operation()
      await load()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  /** 新账号写入成功时立即通知表单清空输入。 */
  const create: CreateAccount = (username, password, onCreated) => {
    setMessage('')
    return change(/** 即使列表刷新失败，也保留账号已创建的提示。 */ async () => {
      await api.accounts.create(username, password)
      onCreated()
      setMessage('Account created. Share the initial password securely.')
    })
  }

  /** 用户确认后重置账号密码，成功后显示新密码。 */
  function reset(account: Account) {
    const nextPassword = temporaryPassword()
    if (!window.confirm(`Reset the password for ${account.username}?`)) return
    void change(/** 仅在服务端接受新密码后显示。 */ async () => {
      await api.accounts.reset(account.id, nextPassword)
      setMessage(`${account.username}’s new temporary password is ${nextPassword}. Share it securely now.`)
    })
  }

  /** 切换指定账号的启用状态。 */
  function toggle(account: Account) {
    void change(() => api.accounts.setEnabled(account.id, !account.enabled))
  }

  return { accounts, error, message, create, reset, toggle }
}

/** 管理新账号的输入和提交状态，写入成功后立即清空密码。 */
function CreateAccountForm({ onCreate }: { onCreate: CreateAccount }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  /** 提交新账号，并在刷新列表后恢复提交按钮。 */
  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    await onCreate(username, password, /** 创建失败时保留输入，便于修正后重试。 */ () => {
      setUsername('')
      setPassword('')
    })
    setBusy(false)
  }

  return (
    <form onSubmit={submit} className="grid gap-4 rounded-xl border border-line bg-surface p-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <label className="grid gap-2 text-sm font-medium">Username
        <input required minLength={3} maxLength={64} value={username} onChange={event => setUsername(event.target.value)} className="field-control h-10 px-3 font-normal" />
      </label>
      <label className="grid gap-2 text-sm font-medium">Initial password (at least 12 characters)
        <input required minLength={12} type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} className="field-control h-10 px-3 font-normal" />
      </label>
      <Button type="submit" disabled={busy}><Plus aria-hidden />Create account</Button>
    </form>
  )
}

/** 管理账号、启用状态和密码重置。 */
export function AccountsPage() {
  const { accounts, error, message, create, reset, toggle } = useAccounts()

  return (
    <section className="mx-auto grid w-full max-w-5xl gap-6 p-4 sm:p-6">
      <header>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Accounts</h1>
        <p className="mt-2 text-sm text-muted">All accounts have administrator access.</p>
      </header>
      <CreateAccountForm onCreate={create} />
      {message && <p role="status" className="break-all rounded-md border border-success-line bg-success-surface px-3 py-2 text-sm text-success">{message}</p>}
      {error && <p role="alert" className="rounded-md border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger">{error}</p>}
      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        <ul className="divide-y divide-line" aria-label="Administrator accounts">
          {accounts.map(/** 展示账号及可执行操作。 */ account => (
            <li key={account.id} className="flex flex-wrap items-center gap-3 p-4">
              <span className="grid size-9 place-items-center rounded-full bg-subtle text-muted"><UserRound aria-hidden className="size-4" /></span>
              <div className="min-w-40 flex-1">
                <p className="font-medium">{account.username}</p>
                <p className="mt-1 flex items-center gap-1.5 text-xs text-muted">
                  {account.enabled ? <ShieldCheck aria-hidden className="size-3.5" /> : <UserRoundX aria-hidden className="size-3.5" />}
                  {account.enabled ? 'Enabled' : 'Disabled'}
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => reset(account)}><KeyRound aria-hidden />Reset password</Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => toggle(account)}>{account.enabled ? 'Disable' : 'Enable'}</Button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
