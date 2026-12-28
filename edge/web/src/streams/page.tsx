import { useEffect, useRef, useState, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, CircleAlert, Plus, Radar, RefreshCw, Search, X } from 'lucide-react'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input, Select } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { cn } from '../ui/cn'
import { Player } from '../player/Player'
import { CameraHistory, DistributionDialog, CopyDialog, DeleteDialog, ProbeDialog } from './actions'
import { StreamEditor } from './editor'
import { pullLabels, recordingLabels, type StreamFilters, type StreamRow } from './model'
import { DiscoveryDialog } from './onvif/dialog'
import { useListStore } from './store'
import { StreamsTable } from './table'
import { StreamTransfer } from './transfer'
import { useStreamActions, useStreamList, type StreamDialog } from './use-stream-list'

const empty: StreamRow[] = []

/** 更新搜索和筛选条件，列表状态负责重置页码。 */
function StreamSearch({ pending, refresh }: { pending: boolean; refresh: () => void }) {
  const { query, filters, setQuery, setFilters } = useListStore()
  return (
    <div className="flex flex-wrap items-center gap-3 border-b px-4 py-4 sm:px-6 sm:py-5">
      <div className="relative w-full min-w-0 max-w-76">
        <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
        <Input aria-label="Search streams" placeholder="Search by name, token, or URL"
          maxLength={200} value={query} onChange={event => setQuery(event.target.value)} className="h-9 pr-9 pl-9" />
        {query && <IconButton label="Clear search" className="absolute top-1/2 right-1 -translate-y-1/2" onClick={() => setQuery('')}><X /></IconButton>}
      </div>
      <Select label="Filter by enabled status" value={filters.enabled ?? 'all'}
        options={[{ value: 'all', label: 'All stream statuses' }, { value: 'true', label: 'Enabled' }, { value: 'false', label: 'Disabled' }]}
        onValueChange={value => setFilters({ ...filters, enabled: value === 'all' ? undefined : value as StreamFilters['enabled'] })} />
      <Select label="Filter by pull status" value={filters.state ?? 'all'}
        options={[{ value: 'all', label: 'All pull statuses' }, ...Object.entries(pullLabels).map(([value, label]) => ({ value, label }))]}
        onValueChange={value => setFilters({ ...filters, state: value === 'all' ? undefined : value as StreamFilters['state'] })} />
      <Select label="Camera status" value={filters.cameraState ?? 'all'}
        options={[{ value: 'all', label: 'All camera statuses' }, { value: 'online', label: 'Online' }, { value: 'offline', label: 'Offline' },
          { value: 'unknown', label: 'Unknown' }, { value: 'disabled', label: 'Disabled' }]}
        onValueChange={value => setFilters({ ...filters, cameraState: value === 'all' ? undefined : value as StreamFilters['cameraState'] })} />
      <Select label="Filter by recording status" value={filters.recordingState ?? 'all'}
        options={[{ value: 'all', label: 'All recording statuses' }, ...Object.entries(recordingLabels).map(([value, label]) => ({ value, label }))]}
        onValueChange={value => setFilters({ ...filters, recordingState: value === 'all' ? undefined : value as StreamFilters['recordingState'] })} />
      <Select label="Filter by favorites" value={filters.favorite ?? 'all'} options={[{ value: 'all', label: 'All streams' }, { value: 'true', label: 'Favorites only' }]}
        onValueChange={value => setFilters({ ...filters, favorite: value === 'all' ? undefined : 'true' })} />
      <IconButton label="Refresh" className="ml-auto size-9" variant="outline" onClick={refresh} aria-busy={pending}>
        <RefreshCw className={cn(pending && 'animate-spin')} />
      </IconButton>
    </div>
  )
}

/** 显示总数并限制翻页范围。 */
function StreamPagination({ total }: { total: number }) {
  const { page, pageSize, setPage, setPageSize } = useListStore()
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6">
      <span className="text-sm text-muted">{total ? (page - 1) * pageSize + 1 : 0}–{Math.min(page * pageSize, total)} / {total} total</span>
      <div className="flex items-center gap-2">
        <Select label="Rows per page" value={String(pageSize)} onValueChange={value => setPageSize(Number(value))}
          options={[10, 20, 50].map(size => ({ value: String(size), label: `${size} rows per page` }))} />
        <IconButton label="Previous page" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></IconButton>
        <span className="min-w-12 text-center font-mono text-xs tabular-nums text-muted">{page} / {pageCount}</span>
        <IconButton label="Next page" variant="outline" disabled={page >= pageCount} onClick={() => setPage(page + 1)}><ChevronRight /></IconButton>
      </div>
    </div>
  )
}

/** 只在保存、删除或结束探测和预览时刷新列表，发现设备可连续保存。 */
function ActiveDialog({ dialog, close, refresh, notify, discoveryTrigger }: {
  dialog: StreamDialog
  close: () => void
  refresh: () => void
  notify: (message: string) => void
  discoveryTrigger: RefObject<HTMLButtonElement | null>
}) {
  /** 关闭当前弹窗，并按需提示操作结果。 */
  function completed(message?: string) {
    close()
    if (message) notify(message)
    refresh()
  }

  switch (dialog.action) {
    case 'discover':
      return <DiscoveryDialog onClose={close} onSaved={refresh} onCloseAutoFocus={/** 将焦点交还发现设备的入口。 */ event => {
        event.preventDefault()
        discoveryTrigger.current?.focus()
      }} />
    case 'create':
      return <StreamEditor onClose={close} onSaved={() => completed('Stream added.')} />
    case 'edit':
      return <StreamEditor stream={dialog.stream} onClose={close} onSaved={() => completed('Stream saved.')} />
    case 'probe':
      return <ProbeDialog stream={dialog.stream} onClose={() => completed()} />
    case 'copy':
      return <CopyDialog stream={dialog.stream} onClose={close} />
    case 'distribution':
      return <DistributionDialog stream={dialog.stream} onClose={close} />
    case 'history':
      return <CameraHistory stream={dialog.stream} onClose={close} />
    case 'delete':
      return <DeleteDialog stream={dialog.stream} onClose={close} onDeleted={() => completed('Stream deleted.')} />
    case 'preview':
      return <Modal title={dialog.stream.name} wide onClose={() => completed()}>
        <div className="p-4"><Player token={dialog.stream.token} autoplay /></div>
      </Modal>
  }
}

/** 组织视频源列表、工具栏、操作反馈和当前弹窗。 */
export function StreamsPage() {
  const { data, setData, error, pending, refresh, filtering, page, pageSize } = useStreamList()
  const [notice, setNotice] = useState('')
  const { dialog, setDialog, ...rowActions } = useStreamActions(setData, refresh, setNotice)
  const discoveryTrigger = useRef<HTMLButtonElement>(null)

  useEffect(/** 自动清除短期操作提示。 */ () => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  return (
    <>
      <div className="mb-5 flex shrink-0 flex-wrap items-center justify-between gap-3 sm:mb-6">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Streams</h1>
        <div className="flex flex-wrap gap-2">
          <StreamTransfer refresh={refresh} notify={setNotice} />
          <Button ref={discoveryTrigger} variant="outline" onClick={() => setDialog({ action: 'discover' })}><Radar />Discover devices</Button>
          <Button onClick={() => setDialog({ action: 'create' })}><Plus />Add stream</Button>
        </div>
      </div>
      {error && <div role="alert" className="mb-3 flex shrink-0 items-center gap-2 rounded-lg border border-danger-line bg-danger-surface px-4 py-3 text-sm text-danger">
        <CircleAlert className="size-4" />{error}
      </div>}
      <section className="rounded-2xl border bg-card shadow-sm">
        <StreamSearch pending={pending} refresh={refresh} />
        <StreamsTable key={page + ':' + pageSize} items={data?.items ?? empty} loading={pending}
          filtering={filtering} failed={Boolean(error)} {...rowActions} />
        <StreamPagination total={data?.total ?? 0} />
      </section>
      {notice && <div role="status" className="fixed right-4 bottom-4 z-30 max-w-[calc(100%-2rem)] rounded-lg border border-line bg-surface px-4 py-3 text-sm shadow-lg">
        {notice}
      </div>}
      {dialog && <ActiveDialog dialog={dialog} close={() => setDialog(undefined)}
        refresh={refresh} notify={setNotice} discoveryTrigger={discoveryTrigger} />}
    </>
  )
}
