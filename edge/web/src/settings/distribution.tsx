import { useState } from 'react'
import { api, messageOf } from '../api'
import { usePolledQuery } from '../hooks/use-polled-query'
import { Button } from '../ui/button'
import { Input } from '../ui/forms'
import { StatusMark } from '../ui/status'
import { ErrorNotice } from '../recordings/shared'

/** 配置对外 RTSP 地址和全局凭据。 */
export function DistributionForm() {
  const { data, refresh } = usePolledQuery(api.rtspSettings)
  const [draft, setDraft] = useState<{ host: string; username: string; password: string }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const fields = draft ?? { host: data?.host ?? '', username: data?.username ?? '', password: '' }
  if (!data) return null
  /** 将有效输入写入 Edge，保存后不保留密码。 */
  async function save(next: typeof fields) {
    setBusy(true)
    setError('')
    try {
      await api.saveRtspSettings(next)
      setDraft(undefined)
      refresh()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  return <form className="mt-5 grid max-w-3xl gap-4 rounded-xl border border-line bg-surface p-5 sm:p-6"
    onSubmit={/** 提交主机和凭据并阻止页面跳转。 */ event => { event.preventDefault(); void save(fields) }}>
    <div className="flex items-center justify-between gap-2"><h2 className="font-semibold">RTSP distribution</h2>
      <StatusMark tone={data.ready ? 'active' : 'bad'}>{data.ready ? 'Available' : 'Unavailable'}</StatusMark>
    </div>
    <label className="grid gap-1.5 text-sm font-medium">Public host
      <Input value={fields.host} placeholder={location.hostname} onChange={event => setDraft({ ...fields, host: event.target.value.trim() })} />
    </label>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="grid gap-1.5 text-sm font-medium">RTSP username
        <Input value={fields.username} onChange={event => setDraft({ ...fields, username: event.target.value })} />
      </label>
      <label className="grid gap-1.5 text-sm font-medium">RTSP password
        <Input type="password" autoComplete="new-password" value={fields.password} placeholder={data.authenticated ? '••••••••' : ''}
          onChange={event => setDraft({ ...fields, password: event.target.value })} />
      </label>
    </div>
    <ErrorNotice error={error} />
    <div className="flex flex-wrap justify-end gap-2">
      {data.authenticated && <Button variant="outline" disabled={busy} onClick={() => void save({ host: fields.host, username: '', password: '' })}>Allow anonymous RTSP</Button>}
      <Button type="submit" disabled={busy || !draft}>Save RTSP settings</Button>
    </div>
  </form>
}
