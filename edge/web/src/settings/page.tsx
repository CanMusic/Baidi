import { useEffect, useState, type FormEvent } from 'react'
import { Info, RotateCcw, Save } from 'lucide-react'
import { api, messageOf } from '../api'
import { ErrorNotice } from '../recordings/shared'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { DistributionForm } from './distribution'
import type { SettingsSnapshot, SystemSettings } from './model'

const fields = [
  { key: 'publicUrl', label: 'Public playback URL', tip: 'Used in playback links. Enter an HTTP or HTTPS origin that clients can reach, such as https://video.example.com. Leave blank to use the address of this console.' },
  { key: 'timeZone', label: 'Recording time zone', tip: 'Use an IANA time zone name for recording dates and the timeline.' },
  { key: 'segmentSeconds', label: 'Segment duration (seconds)', min: 1, tip: 'Applies to new recording processes.' },
  { key: 'minFreeBytes', label: 'Minimum free disk space (bytes)', min: 0, tip: 'Recording pauses when free space reaches this threshold.' },
  { key: 'perSourceLimit', label: 'Concurrent recordings per stream', min: 1, tip: 'Reducing the limit lets existing recordings finish.' },
  { key: 'totalLimit', label: 'Total concurrent recordings', min: 0, tip: 'Use 0 for unlimited concurrency. Reducing the limit lets existing recordings finish.' },
  { key: 'retentionDays', label: 'Rolling recording retention (days)', min: 1, tip: 'Completed rolling recordings older than this value are removed.' },
] as const

type Draft = Record<keyof SystemSettings, string>
/** 将已保存的设置转换为表单草稿。 */
const toDraft = (values: SystemSettings) => Object.fromEntries(
  fields.map(({ key }) => [key, String(values[key] ?? '')]),
) as Draft

/** 按原始值筛出修改项，空地址按约定提交 null。 */
function settingsPatch(original: Draft, draft: Draft) {
  const changes = fields.filter(({ key }) => draft[key].trim() !== original[key])
  return Object.fromEntries(changes.map(/** 仅数值字段转换为数字。 */ field => {
    const value = draft[field.key].trim()
    return [field.key, 'min' in field ? Number(value) : value || null]
  }))
}

interface SettingsFieldsProps {
  draft: Draft
  defaults: SystemSettings
  busy: boolean
  onChange: (draft: Draft) => void
}

/** 按字段定义展示默认值、输入约束和当前草稿。 */
function SettingsFields({ draft, defaults, busy, onChange }: SettingsFieldsProps) {
  return (
    <div className="grid gap-x-6 gap-y-5 sm:grid-cols-2">
      {fields.map(/** 展示设置项标签和提示。 */ field => {
        const { key, label, tip } = field
        const numeric = 'min' in field
        const initial = defaults[key]
        return <div key={key} className="min-w-0">
          <div className="flex items-center gap-1">
            <label className="text-sm font-medium" htmlFor={key}>{label}</label>
            <IconButton label={tip + '. Default: ' + (initial ?? 'Blank')} className="size-7"><Info /></IconButton>
          </div>
          <Input id={key} type={numeric ? 'number' : 'text'} min={numeric ? field.min : undefined}
            step={numeric ? 1 : undefined} required={key !== 'publicUrl'} disabled={busy}
            value={draft[key]} onChange={event => onChange({ ...draft, [key]: event.target.value })} />
        </div>
      })}
    </div>
  )
}

interface ResetDialogProps {
  busy: boolean
  error: string
  onClose: () => void
  onConfirm: () => void
}

/** 恢复默认值失败时在原确认框内提示错误。 */
function ResetDialog({ busy, error, onClose, onConfirm }: ResetDialogProps) {
  return (
    <Modal title="Restore defaults" onClose={/** 提交期间保持弹窗打开。 */ () => { if (!busy) onClose() }}>
      <div className="p-6">
        <ErrorNotice error={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy} onClick={onConfirm}>Restore defaults</Button>
        </div>
      </div>
    </Modal>
  )
}

/** 编辑已加载的设置，保存或恢复成功后以服务端快照为准。 */
function SettingsForm({ snapshot, onSaved }: { snapshot: SettingsSnapshot; onSaved: (result: SettingsSnapshot) => void }) {
  const [edited, setEdited] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reset, setReset] = useState(false)
  const original = toDraft(snapshot.values)
  const draft = edited ?? original
  const patch = settingsPatch(original, draft)
  const changed = Object.keys(patch).length > 0

  /** 仅在写入成功后同步快照，失败时保留当前编辑状态。 */
  async function change(makeRequest: () => Promise<SettingsSnapshot>, success: string) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      onSaved(await makeRequest())
      setEdited(undefined)
      setReset(false)
      setNotice(success)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 只提交发生变化的字段。 */
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!changed || busy) return
    void change(() => api.saveSettings(patch), 'Settings saved.')
  }

  return <>
    <form onSubmit={submit} className="max-w-3xl rounded-xl border border-line bg-surface p-5 sm:p-6">
      <SettingsFields draft={draft} defaults={snapshot.defaults} busy={busy} onChange={/** 修改后清除旧提示。 */ next => {
        setEdited(next)
        setNotice('')
      }} />
      {!reset && <ErrorNotice error={error} />}
      {notice && <p role="status" className="mt-4 text-sm text-success">{notice}</p>}
      <div className="mt-6 flex flex-wrap justify-end gap-2 border-t border-line pt-4">
        <Button variant="outline" disabled={busy} onClick={/** 清除旧错误并确认重置。 */ () => { setError(''); setReset(true) }}><RotateCcw />Restore defaults</Button>
        <Button type="submit" disabled={busy || !changed}><Save />Save settings</Button>
      </div>
    </form>
    {reset && <ResetDialog busy={busy} error={error} onClose={() => setReset(false)}
      onConfirm={() => void change(api.resetSettings, 'Defaults restored.')} />}
  </>
}

/** 首次加载或重试成功后显示设置表单。 */
export function SettingsPage() {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(/** 读取当前配置并在离开时取消。 */ () => {
    const controller = new AbortController()
    api.settings(controller.signal).then(/** 仅展示当前请求返回的设置。 */ result => {
      if (!controller.signal.aborted) setSnapshot(result)
    }).catch(/** 仅提示未取消请求的失败。 */ cause => {
      if (!controller.signal.aborted) setError(messageOf(cause))
    })
    return () => controller.abort()
  }, [reload])

  /** 清除旧错误并重新加载设置。 */
  function retry() {
    setError('')
    setReload(value => value + 1)
  }

  return <>
    <h1 className="mb-5 text-3xl font-semibold tracking-tight sm:text-4xl">Settings</h1>
    {!snapshot && <div className="max-w-3xl rounded-xl border border-line bg-surface p-5">
      {error ? <><ErrorNotice error={error} /><Button variant="outline" onClick={retry}>Try again</Button></>
        : <p role="status" className="text-sm text-muted">Loading…</p>}
    </div>}
    {snapshot && <SettingsForm snapshot={snapshot} onSaved={setSnapshot} />}
    <DistributionForm />
  </>
}
