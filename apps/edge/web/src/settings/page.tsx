import { useEffect, useState, type FormEvent } from 'react'
import { Info, RotateCcw, Save } from 'lucide-react'
import { api, messageOf } from '../api'
import { ErrorNotice } from '../recordings/shared'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import type { SettingsSnapshot, SystemSettings } from './model'

const fields = [
  { key: 'publicUrl', label: '对外播放地址', tip: '用于生成对外播放链接。填写客户端可访问的 HTTP 或 HTTPS 地址，例如 https://video.example.com。留空时使用访问管理端的地址' },
  { key: 'timeZone', label: '录像计划时区', tip: '使用 IANA 时区名称，修改后按新时区计算当前计划' },
  { key: 'segmentSeconds', label: '分段时长（秒）', min: 1, tip: '应用到新启动的录制进程' },
  { key: 'minFreeBytes', label: '磁盘剩余空间阈值（字节）', min: 0, tip: '剩余空间达到阈值时暂停录像' },
  { key: 'perSourceLimit', label: '单源并发录像上限', min: 1, tip: '下调上限时，已经启动的录像会话继续运行' },
  { key: 'totalLimit', label: '服务并发录像上限', min: 1, tip: '下调上限时，已经启动的录像会话继续运行' },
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
            <IconButton label={tip + '。默认值：' + (initial ?? '留空')} className="size-7"><Info /></IconButton>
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
    <Modal title="恢复系统默认值" onClose={/** 提交期间保持弹窗打开。 */ () => { if (!busy) onClose() }}>
      <div className="p-6">
        <ErrorNotice error={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={busy} onClick={onConfirm}>确认恢复</Button>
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
    void change(() => api.saveSettings(patch), '已保存设置')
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
        <Button variant="outline" disabled={busy} onClick={/** 清除旧错误并确认重置。 */ () => { setError(''); setReset(true) }}><RotateCcw />恢复默认值</Button>
        <Button type="submit" disabled={busy || !changed}><Save />保存设置</Button>
      </div>
    </form>
    {reset && <ResetDialog busy={busy} error={error} onClose={() => setReset(false)}
      onConfirm={() => void change(api.resetSettings, '已恢复默认值')} />}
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
    <h1 className="mb-5 text-2xl font-semibold tracking-tight sm:text-[28px]">系统设置</h1>
    {!snapshot && <div className="max-w-3xl rounded-xl border border-line bg-surface p-5">
      {error ? <><ErrorNotice error={error} /><Button variant="outline" onClick={retry}>重试</Button></>
        : <p role="status" className="text-sm text-muted">正在加载</p>}
    </div>}
    {snapshot && <SettingsForm snapshot={snapshot} onSaved={setSnapshot} />}
  </>
}
