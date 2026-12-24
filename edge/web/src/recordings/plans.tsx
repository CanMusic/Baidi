import { useState, type FormEvent } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { Switch } from 'radix-ui'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input, Select } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { daysLabel, matchesKeyword, planPayload, weekdays, type RecordingPlan, type RecordingPlanInput } from './model'
import { SourcePicker, type SourceChoice } from './source-picker'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { usePendingRows } from '../ui/use-pending-rows'
import { cell, Confirm, ErrorNotice, RecordingTable, tablePageItems, useTablePage } from './shared'

/** 轮询录像计划，切换启用状态时锁定对应行并同步列表。 */
function useRecordingPlans() {
  const { data, setData, error, refresh } = usePolledQuery(api.recordingPlans)
  const [actionError, setActionError] = useState('')
  const { pendingRows, runForRow } = usePendingRows()
  /** 切换目标计划的启用状态。 */
  function toggle(id: string, enabled: boolean) {
    return runForRow(id, /** 锁定当前计划并切换启用状态。 */ async () => {
      setActionError('')
      try {
        const updated = await api.setRecordingPlanEnabled(id, enabled)
        setData(/** 保留轮询期间其他计划的变更。 */ current => current && {
          ...current, items: current.items.map(plan => plan.id === id ? updated : plan),
        })
        refresh()
      } catch (cause) {
        setActionError(messageOf(cause))
      }
    })
  }
  return { data, error: error || actionError, refresh, pendingRows, toggle }
}

/** 展示录像计划并处理筛选和编辑。 */
export function Plans({ token }: { token?: string }) {
  const { data, error, refresh, pendingRows, toggle } = useRecordingPlans()
  const [dialog, setDialog] = useState<'create' | { type: 'edit' | 'delete'; plan: RecordingPlan }>()
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const pagination = useTablePage()
  const plans = data?.items.filter(/** 按视频源和关键词筛选计划。 */ plan => (!token || token === plan.token) &&
    (status === 'all' || String(plan.enabled) === status) && matchesKeyword(query, plan.name, plan.token))
  const items = tablePageItems(plans, pagination.page, pagination.pageSize)
  /** 关闭计划编辑或删除窗口。 */
  const close = () => setDialog(undefined)
  return <>
    <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
      <Input aria-label="Search recording schedules" placeholder="Search by schedule name or token" className="h-9 max-w-72" value={query}
        onChange={/** 检索计划时重置页码。 */ event => { setQuery(event.target.value); pagination.setPage(1) }} />
      <Select label="Schedule status" value={status} onValueChange={/** 切换状态筛选时重置页码。 */ value => { setStatus(value); pagination.setPage(1) }}
        options={[{ value: 'all', label: 'All statuses' }, { value: 'true', label: 'Enabled' }, { value: 'false', label: 'Disabled' }]} />
      <Button className="ml-auto" onClick={() => setDialog('create')}><Plus />Add schedule</Button>
    </div>
    <ErrorNotice error={error} />
    <RecordingTable label="Recording schedules" headings={['Name', 'Stream', 'Repeat', 'Time', 'Enabled', 'Actions']}
      total={plans?.length} pagination={pagination}
      emptyDescription={data ? 'Add a schedule to record one or more streams automatically.' : undefined} empty={items?.length ? undefined : data ? 'No recording schedules' : 'Loading…'}>
      {items?.map(/** 展示单个计划和操作。 */ plan => <tr key={plan.id}>
        <td className={cell + ' max-w-64 break-all font-medium'}>{plan.name}</td>
        <td className={cell}>{plan.token}</td>
        <td className={cell}>{daysLabel(plan.days)}</td>
        <td className={cell + ' font-mono text-xs'}>{plan.startTime}–{plan.endTime}{plan.startTime > plan.endTime ? ' (next day)' : ''}</td>
        <td className={cell}><Switch.Root className="switch-track" aria-label={'Enable ' + plan.name} checked={plan.enabled} disabled={pendingRows.has(plan.id)}
          onCheckedChange={value => void toggle(plan.id, value)}><Switch.Thumb className="switch-thumb" /></Switch.Root></td>
        <td className={cell}><div className="flex gap-1">
          <IconButton label="Edit schedule" disabled={pendingRows.has(plan.id)} onClick={() => setDialog({ type: 'edit', plan })}><Pencil /></IconButton>
          <IconButton label="Delete schedule" disabled={pendingRows.has(plan.id)} onClick={() => setDialog({ type: 'delete', plan })}><Trash2 /></IconButton>
        </div></td>
      </tr>)}
    </RecordingTable>
    {(dialog === 'create' || dialog?.type === 'edit') && <PlanEditor initial={dialog === 'create' ? undefined : dialog.plan} token={token}
      onClose={close} onSaved={/** 保存后重新加载计划。 */ () => { close(); refresh() }} />}
    {dialog && dialog !== 'create' && dialog.type === 'delete' && <Confirm title="Delete recording schedule" name={dialog.plan.name} action="Delete" onClose={close}
      onConfirm={/** 删除计划并刷新列表。 */ async () => {
        await api.removeRecordingPlan(dialog.plan.id)
        refresh()
      }} />}
  </>
}

const week = weekdays.map((_, index) => index + 1)

/** 选择计划执行日，支持一键选中整周。 */
function RepeatDays({ days, onChange }: { days: number[]; onChange: (days: number[]) => void }) {
  const daily = days.length === week.length
  return <fieldset>
    <legend className="mb-1.5 text-sm font-medium">Repeat</legend>
    <div className="grid grid-cols-4 gap-1.5">
      <Button size="sm" variant="outline" aria-pressed={daily} className={daily ? 'bg-selection' : ''}
        onClick={() => onChange(week)}>Daily</Button>
      {weekdays.map(/** 对应星期一至星期日的编号为一至七。 */ (label, index) => {
        const day = index + 1
        const checked = days.includes(day)
        return <Button key={day} size="sm" variant="outline" aria-pressed={checked} className={checked ? 'bg-selection' : ''}
          onClick={() => onChange(checked ? days.filter(value => value !== day) : [...days, day])}>{label}</Button>
      })}
    </div>
  </fieldset>
}

/** 编辑录像来源、执行日期和时间段。 */
function PlanEditor({ initial, token, onClose, onSaved }: {
  initial?: RecordingPlan; token?: string; onClose: () => void; onSaved: () => void
}) {
  const [draft, setDraft] = useState<Omit<RecordingPlanInput, 'token'>>(initial ?? {
    name: '', enabled: true, days: week, startTime: '08:00', endTime: '18:00',
  })
  const [sources, setSources] = useState<SourceChoice[]>(/** 初始化计划编辑时选中的视频源。 */ () => {
    const selected = initial?.token ?? token
    return selected ? [{ token: selected, name: selected }] : []
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** 更新指定录像的字段。 */
  const update = <K extends keyof typeof draft>(key: K, value: typeof draft[K]) => setDraft(current => ({ ...current, [key]: value }))

  /** 校验表单后提交，并处理成功或失败状态。 */
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)
    try {
      const body = planPayload({ ...draft, token: sources[0]?.token ?? '' })
      if (initial) await api.updateRecordingPlan(initial.id, body)
      else await api.createRecordingPlans(body, sources.map(source => source.token))
      onSaved()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }

  return <Modal wide title={initial ? 'Edit recording schedule' : 'New recording schedule'} onClose={/** 仅在空闲时关闭编辑框。 */ () => { if (!busy) onClose() }}>
    <form onSubmit={submit}>
      <div className="grid gap-5 p-4 sm:p-6 md:grid-cols-2 md:gap-6">
        <SourcePicker selected={sources} onChange={setSources} multiple={!initial} disabled={busy} />
        <fieldset disabled={busy} className="grid min-w-0 content-start gap-4">
          <label className="grid gap-1.5 text-sm font-medium">Name<Input value={draft.name} required maxLength={100} onChange={event => update('name', event.target.value)} /></label>
          <RepeatDays days={draft.days} onChange={days => update('days', days)} />
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5 text-sm font-medium">Start time<Input type="time" required value={draft.startTime} onChange={event => update('startTime', event.target.value)} /></label>
            <label className="grid gap-1.5 text-sm font-medium">End time<Input type="time" required value={draft.endTime} onChange={event => update('endTime', event.target.value)} /></label>
          </div>
          <div className="flex items-center gap-2 text-sm"><Switch.Root id="plan-enabled" className="switch-track" checked={draft.enabled}
            onCheckedChange={value => update('enabled', value)}><Switch.Thumb className="switch-thumb" /></Switch.Root><label htmlFor="plan-enabled">Enable schedule</label></div>
        </fieldset>
      </div>
      {error && <div className="px-4 sm:px-6"><ErrorNotice error={error} /></div>}
      <div className="sticky bottom-0 z-10 flex justify-end gap-2 border-t border-line bg-surface px-4 py-3 sm:px-6">
        <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy || !sources.length}>Save</Button>
      </div>
    </form>
  </Modal>
}
