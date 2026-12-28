import { useState, type FormEvent } from 'react'
import { CircleHelp } from 'lucide-react'
import { Switch } from 'radix-ui'
import { Button } from '../ui/button'
import { Input } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { messageOf, type PushSettings, type PushStatus } from '../api'
import { pushFields, pushPayload } from './config'

/** 显示可切换的布尔设置。 */
function Toggle({ label, checked, change }: { label: string; checked: boolean; change: (value: boolean) => void }) {
  return <label className="flex cursor-pointer items-center gap-2">
    <Switch.Root checked={checked} onCheckedChange={change} className="switch-track">
      <Switch.Thumb className="switch-thumb" />
    </Switch.Root>
    {label}
  </label>
}

interface ConnectionFieldsProps {
  fields: PushSettings
  update: (change: Partial<PushSettings>) => void
}

/** 管理推流开关和地址，切换地址时清除原服务的证书例外。 */
function ConnectionFields({ fields, update }: ConnectionFieldsProps) {
  const https = /^https:\/\//i.test(fields.url.trim())
  return <>
    <div className="flex flex-wrap items-center gap-5 sm:col-span-2">
      <Toggle label="Enable publishing" checked={fields.enabled} change={enabled => update({ enabled })} />
      {https && <div className="flex items-center gap-1">
        <Toggle label="Ignore certificate errors" checked={fields.ignoreCertificateErrors}
          change={ignoreCertificateErrors => update({ ignoreCertificateErrors })} />
        <IconButton label="Both the control connection and media uploads skip certificate checks, so the server’s identity cannot be verified." className="size-6"><CircleHelp /></IconButton>
      </div>}
    </div>
    <div className="grid gap-2 sm:col-span-2">
      <div className="flex items-center gap-1">
        <label htmlFor="push-url">Server URL</label>
        <IconButton label="HTTP sends video and credentials in plain text. Use it only on a trusted private network." className="size-6"><CircleHelp /></IconButton>
      </div>
      <Input id="push-url" type="url" required={fields.enabled} value={fields.url} placeholder="https://changfeng.space365.cc/webrtsp"
        onChange={event => update({ url: event.target.value, ignoreCertificateErrors: false })} />
    </div>
  </>
}

/** 编辑节点地址与认证配置。 */
export function PushForm({ status, name, onSave }: {
  status: PushStatus; name: string; onSave: (settings: PushSettings & { name: string; token?: string }) => Promise<void>
}) {
  const [draft, setDraft] = useState<PushSettings>()
  const [label, setLabel] = useState<string>()
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fields = draft ?? pushFields(status)
  const reuse = status.hasToken && fields.url.trim() === status.url && fields.nodeId.trim() === status.nodeId
  /** 更新指定推流配置的字段。 */
  function update(change: Partial<PushSettings>) {
    setDraft({ ...fields, ...change })
    setError('')
  }
  /** 校验并保存推流配置数据。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onSave({ ...pushPayload(fields, token), name: (label ?? name).trim() })
      setLabel(undefined)
      setToken('')
      setDraft(undefined)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={save}>
      <fieldset disabled={busy} className="grid min-w-0 gap-4 rounded-lg border border-line bg-surface p-5 text-sm sm:grid-cols-2">
        <label className="grid gap-2 sm:col-span-2">Cloud name
          <Input value={label ?? name} maxLength={100} required onChange={event => setLabel(event.target.value)} />
        </label>
        <ConnectionFields fields={fields} update={update} />
        <label className="grid min-w-0 gap-2">Edge ID
          <Input required={fields.enabled} value={fields.nodeId} onChange={event => update({ nodeId: event.target.value })} />
        </label>
        <label className="grid min-w-0 gap-2">Edge secret
          <Input type="password" value={token} required={fields.enabled && !reuse} autoComplete="new-password"
            placeholder={reuse ? 'Leave blank to keep the saved secret' : 'Enter the Edge secret'} onChange={event => setToken(event.target.value)} />
        </label>
        <div className="flex items-center justify-end gap-3 sm:col-span-2">
          {error && <p role="alert" className="mr-auto text-danger">{error}</p>}
          <Button type="submit" disabled={busy || (!draft && !token && label === undefined)}>{busy ? 'Saving…' : 'Save configuration'}</Button>
        </div>
      </fieldset>
    </form>
  )
}
