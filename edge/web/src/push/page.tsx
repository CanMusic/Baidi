import { useEffect, useState } from 'react'
import { Check, RefreshCw, Video } from 'lucide-react'
import { Checkbox } from 'radix-ui'
import { api, messageOf } from '../api'
import { PushForm } from './form'
import { Button } from '../ui/button'
import { EmptyState } from '../ui/empty-state'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { refreshExportDraft, type ExportDraft } from './exports'

/** 按版本管理发布清单，刷新时保留未提交的选择。 */
function useExportDraft() {
  const [draft, setDraft] = useState<ExportDraft>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  /** 重新获取可发布的视频源和版本。 */
  const refresh = async (signal?: AbortSignal) => {
    setBusy(true)
    setError('')
    try {
      const snapshot = await api.push.exports(signal)
      if (!signal?.aborted) setDraft(previous => refreshExportDraft(snapshot, previous))
    } catch (cause) {
      if (!signal?.aborted) setError(messageOf(cause))
    } finally {
      if (!signal?.aborted) setBusy(false)
    }
  }

  useEffect(/** 加载发布清单并取消失效的请求。 */ () => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [])

  /** 提交选中的视频源及当前版本，防止覆盖并发修改。 */
  const save = async () => {
    if (!draft || busy) return
    setBusy(true)
    setError('')
    try {
      const snapshot = await api.push.saveExports(draft.selection, draft.snapshot.version)
      setDraft(refreshExportDraft(snapshot))
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 单独修改选中项，保留刷新时记录的已移除来源。 */
  function toggle(token: string, checked: boolean) {
    setDraft(/** 以最新草稿为准，保留其余视频源的选择。 */ previous => previous && {
      ...previous,
      selection: checked ? [...previous.selection, token] : previous.selection.filter(value => value !== token),
    })
  }

  return { draft, error, busy, refresh, save, toggle }
}

/** 展示发布清单、选择变化和保存结果。 */
function ExportList({ draft, error, busy, save, toggle }: Omit<ReturnType<typeof useExportDraft>, 'refresh'>) {
  const exports = draft?.snapshot.items ?? []
  const selection = draft?.selection ?? []
  const removedEdits = draft?.removedEdits ?? []
  const changed = exports.some(source => source.exported !== selection.includes(source.token))

  return (
    <section aria-labelledby="push-exports" className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 id="push-exports" className="text-sm font-semibold">Published streams</h2>
        <Button variant="outline" size="sm" disabled={!changed || busy} onClick={() => void save()}>Save selection</Button>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {removedEdits.length > 0 && <p role="status" className="break-words text-sm text-muted">
        These streams were removed and can no longer be selected: {removedEdits.join(', ')}
      </p>}
      <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
        {exports.map(/** 渲染可发布的视频源和选择框。 */ source => (
          <li key={source.token} className="flex items-center gap-3 px-4 py-3">
            <Checkbox.Root
              id={'export-' + source.token}
              checked={selection.includes(source.token)}
              disabled={busy || source.unsupported}
              onCheckedChange={checked => toggle(source.token, Boolean(checked))}
              className="grid size-4 shrink-0 cursor-pointer place-items-center rounded border border-line focus-visible:outline-2 focus-visible:outline-primary data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-ink"
            >
              <Checkbox.Indicator><Check className="size-3.5" aria-hidden /></Checkbox.Indicator>
            </Checkbox.Root>
            <label htmlFor={'export-' + source.token} className="min-w-0 flex-1 cursor-pointer">
              <span className="block break-words text-sm font-medium">{source.name}</span>
              <span className="mt-1 block break-all font-mono text-xs text-muted">{source.token}</span>
            </label>
            {source.unsupported && <StatusMark tone="bad">H.265 detected. Switch to H.264.</StatusMark>}
            {!source.enabled && <StatusMark>Disabled</StatusMark>}
          </li>
        ))}
        {draft && !exports.length && <li><EmptyState icon={Video} title="No local streams yet" description="Add a stream in Streams, then return here to publish it." /></li>}
        {!draft && busy && <Empty>Loading…</Empty>}
      </ul>
    </section>
  )
}

/** 管理节点连接及视频源发布清单。 */
export function PushPage() {
  const { data: status, setData, error, refresh: refreshStatus } = usePolledQuery(api.push.config)
  const { refresh: refreshExports, ...exports } = useExportDraft()

  /** 刷新当前视图的数据。 */
  const refresh = () => {
    refreshStatus()
    void refreshExports()
  }

  return (
    <section className="mx-auto grid w-full max-w-5xl gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Publishing</h1>
        <div className="flex items-center gap-3">
          {status && <StatusMark tone={error || !status.enabled ? 'neutral' : status.connected ? 'active' : 'bad'}>
            {error ? 'Unknown' : !status.enabled ? 'Disabled' : status.connected ? 'Connected' : 'Disconnected'}
          </StatusMark>}
          <Button variant="outline" disabled={exports.busy} onClick={refresh}><RefreshCw aria-hidden />Refresh</Button>
        </div>
      </header>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {status?.error && <p role="alert" className="text-sm text-danger">{status.error}</p>}
      {!status && !error && <p role="status" className="text-sm text-muted">Loading…</p>}
      {status && <PushForm status={status} onSaved={/** 显示保存结果并重新查询节点状态。 */ next => { setData(next); refreshStatus() }} />}
      {status && !error && <section aria-label="Publishing streams" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">Publishing · {status.active.length}</span>
        {status.active.map(/** 展示已启动推流的源标识。 */ token => <StatusMark key={token} tone="active">
          {exports.draft?.snapshot.items.find(source => source.token === token)?.name} · {token}
        </StatusMark>)}
      </section>}
      <ExportList {...exports} />
    </section>
  )
}

/** 显示当前列表的空状态。 */
function Empty({ children }: { children: string }) {
  return <li className="px-4 py-8 text-center text-sm text-muted">{children}</li>
}
