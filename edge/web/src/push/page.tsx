import { useCallback, useEffect, useState } from 'react'
import { Check, Plus, Trash2 } from 'lucide-react'
import { Checkbox } from 'radix-ui'
import { api, messageOf, type PushGrant, type PushTarget } from '../api'
import { PushForm } from './form'
import { Button } from '../ui/button'
import { Select } from '../ui/forms'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query'
import { Confirm, ErrorNotice } from '../recordings/shared'

const empty: PushTarget = { id: '', name: '', enabled: false, connected: false, hasToken: false,
  ignoreCertificateErrors: false, url: '', nodeId: '', active: [] }

/** 管理各 Cloud 目标及其各自的连接和授权。 */
export function PushPage() {
  const { data, error, refresh } = usePolledQuery(api.push.targets)
  const [selected, setSelected] = useState<string>()
  const [remove, setRemove] = useState<PushTarget>()
  const [saved, setSaved] = useState<PushTarget>()
  const targets = data?.items ?? []
  const current = (selected === '' ? undefined : targets.find(item => item.id === selected) ??
    (saved && selected === saved.id ? saved : targets[0])) ?? empty

  return <section className="mx-auto grid w-full max-w-5xl gap-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Publishing</h1>
      <div className="flex flex-wrap gap-2">
        <Select label="Cloud" value={current.id || 'new'} onValueChange={value => setSelected(value === 'new' ? '' : value)}
          options={current.id ? targets.map(item => ({ value: item.id, label: item.name })) :
            [{ value: 'new', label: 'New Cloud' }, ...targets.map(item => ({ value: item.id, label: item.name }))]} />
        <Button variant="outline" onClick={() => setSelected('')}><Plus />Add Cloud</Button>
        {current.id && <Button variant="outline" onClick={() => setRemove(current)}><Trash2 />Remove</Button>}
      </div>
    </header>
    <ErrorNotice error={error || current.error || ''} />
    {current.id && <div className="flex flex-wrap items-center gap-2">
      <StatusMark tone={!current.enabled ? 'neutral' : current.connected ? 'active' : 'bad'}>
        {!current.enabled ? 'Disabled' : current.connected ? 'Connected' : 'Disconnected'}
      </StatusMark>
      {current.active.map(token => <StatusMark key={token} tone="active">{token}</StatusMark>)}
    </div>}
    <PushForm key={current.id} status={current} name={current.name} onSave={/** 保存当前目标并重新拉取连接状态。 */ async settings => {
      const result = await api.push.saveTarget(current.id || undefined, settings)
      setSaved(result)
      setSelected(result.id)
      refresh()
    }} />
    {current.id && <Grants key={current.id} id={current.id} />}
    {remove && <Confirm title="Remove Cloud" name={remove.name} action="Remove" onClose={() => setRemove(undefined)}
      onConfirm={/** 移除目标并清空当前选择。 */ async () => { await api.push.removeTarget(remove.id); setSelected(undefined); setSaved(undefined); refresh() }} />}
  </section>
}

/** 编辑当前目标的直播和录像回放授权。 */
function Grants({ id }: { id: string }) {
  const load = useCallback((signal: AbortSignal) => api.push.targetExports(id, signal), [id])
  const { data, error, setData, refresh } = usePolledQuery(load)
  const [changes, setChanges] = useState<Map<string, PushGrant>>()
  const [version, setVersion] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState('')
  const items = data?.items ?? []

  /** 保留当前草稿版本，避免覆盖其他管理员的修改。 */
  function change(grant: PushGrant) {
    setVersion(current => current ?? data?.version)
    setChanges(current => new Map(current).set(grant.token, grant))
  }

  /** 提交完整授权清单。 */
  async function save() {
    if (!version) return
    setBusy(true)
    setSaveError('')
    try {
      const grants = items.map(/** 合并本地勾选项和服务端授权。 */ item => changes?.get(item.token) ??
        { token: item.token, live: item.exported, playback: Boolean(item.playback) })
      setData(await api.push.saveTargetExports(id, grants.filter(item => item.live || item.playback), version))
      setChanges(undefined)
      setVersion(undefined)
    } catch (cause) { setSaveError(messageOf(cause)) }
    finally { setBusy(false) }
  }

  useEffect(/** 仅在没有未保存修改时刷新清单。 */ () => { if (!changes) refresh() }, [changes, refresh])
  return <section className="grid gap-3">
    <div className="flex justify-end gap-2">
      {changes && <Button variant="outline" onClick={/** 放弃本地改动和版本记录。 */ () => { setChanges(undefined); setVersion(undefined); setSaveError('') }}>Reset selection</Button>}
      <Button disabled={!changes || busy} onClick={() => void save()}>Save permissions</Button>
    </div>
    <ErrorNotice error={error || saveError} />
    <div className="overflow-auto rounded-lg border border-line bg-surface">
      <table className="w-full min-w-[23rem] text-sm">
        <thead><tr className="border-b border-line bg-soft text-left"><th className="px-4 py-2">Stream</th><th className="p-2">Live</th><th className="p-2">Playback</th></tr></thead>
        <tbody className="divide-y divide-line">
          {items.map(/** 按源显示两项独立权限。 */ item => {
            const grant = changes?.get(item.token) ?? { token: item.token, live: item.exported, playback: Boolean(item.playback) }
            return <tr key={item.token}><td className="px-4 py-2"><span className="block font-medium">{item.name}</span>
              <span className="text-xs text-muted">{item.token}</span></td>
              <td className="p-2"><Permission label={'Live · ' + item.name} checked={grant.live} disabled={busy || Boolean(item.unsupported && !grant.live)}
                change={live => change({ ...grant, live })} /></td>
              <td className="p-2"><Permission label={'Playback · ' + item.name} checked={grant.playback} disabled={busy}
                change={playback => change({ ...grant, playback })} /></td></tr>
          })}
        </tbody>
      </table>
      {data && !items.length && <p className="p-4 text-sm text-muted">No streams</p>}
    </div>
  </section>
}

/** 显示单项分发权限。 */
function Permission({ label, checked, disabled, change }: { label: string; checked: boolean; disabled: boolean; change: (value: boolean) => void }) {
  return <Checkbox.Root aria-label={label} checked={checked} disabled={disabled} onCheckedChange={value => change(value === true)}
    className="grid size-5 place-items-center rounded border border-line outline-ring data-[state=checked]:bg-primary data-[state=checked]:text-primary-ink disabled:opacity-50">
    <Checkbox.Indicator><Check className="size-3.5" /></Checkbox.Indicator>
  </Checkbox.Root>
}
