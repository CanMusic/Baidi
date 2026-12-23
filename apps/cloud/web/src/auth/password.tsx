import { useState, type FormEvent } from 'react'
import { KeyRound } from 'lucide-react'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { messageOf } from '../lib/request.ts'
import { useSession } from '../auth/SessionProvider'
import { api } from '../api'

/** 打开当前账号的密码修改表单。 */
export function PasswordButton() {
  const { refresh } = useSession()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** 校验表单后提交，并处理成功或失败状态。 */
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      await api.password(String(form.get('currentPassword')), String(form.get('password')))
      await refresh()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }
  return <>
    <IconButton label="修改密码" onClick={/** 清除旧提示并打开修改密码弹窗。 */ () => { setError(''); setOpen(true) }}><KeyRound /></IconButton>
    {open && <Modal title="修改密码" onClose={/** 保存期间禁止关闭密码弹窗。 */ () => { if (!busy) setOpen(false) }}>
      <form className="grid gap-4 p-6 text-sm" onSubmit={submit}>
        <label className="grid gap-2">当前密码
          <Input name="currentPassword" type="password" required autoComplete="current-password" />
        </label>
        <label className="grid gap-2">新密码（至少 12 个字符）
          <Input name="password" type="password" required minLength={12} autoComplete="new-password" />
        </label>
        {error && <p className="text-danger" role="alert">{error}</p>}
        <Button type="submit" className="justify-self-end" disabled={busy}>保存并重新登录</Button>
      </form>
    </Modal>}
  </>
}
