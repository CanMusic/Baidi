import { lazy, Suspense, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { ChevronLeft, ChevronRight, Play, RefreshCw, Search } from 'lucide-react'
import { createColumnHelper, flexRender, getCoreRowModel, getPaginationRowModel, useReactTable } from '@tanstack/react-table'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { api, type Stream } from '../api'
import { NodeFilter } from './node-filter'
import { canPlay, visibleStreams } from './model'

const Preview = lazy(() => import('../player/preview'))
const column = createColumnHelper<Stream>()
const columns = [
  column.accessor('name', {
    header: '视频源',
    /** 渲染当前列的单元格内容。 */
    cell: ({ row }) => <div className="grid max-w-96 gap-1 py-3">
      <span className="truncate font-medium" title={row.original.name}>{row.original.name}</span>
      <span className="break-all font-mono text-xs text-muted">{row.original.id}</span>
    </div>,
  }),
  column.accessor('nodeName', {
    header: '节点',
    /** 渲染当前列的单元格内容。 */
    cell: info => <span className="block max-w-56 truncate" title={info.getValue()}>{info.getValue()}</span>,
  }),
  column.accessor('connected', {
    header: '节点状态',
    /** 渲染当前列的单元格内容。 */
    cell: ({ row }) => <StatusMark tone={row.original.connected ? 'active' : 'neutral'}>
      {row.original.connected ? '在线' : row.original.reconnecting ? '重连中' : '离线'}
    </StatusMark>,
  }),
  column.accessor('available', {
    header: '视频源状态',
    /** 渲染当前列的单元格内容。 */
    cell: ({ row }) => <StatusMark tone={canPlay(row.original) ? 'active' : 'neutral'}>
      {!canPlay(row.original) ? '不可用' : row.original.streaming ? '推流中' : '可播放'}
    </StatusMark>,
  }),
]

const empty: Stream[] = []
const pageSize = 20

/** 展示筛选后的当前页，按最新连接状态决定是否可播放。 */
function StreamsTable({ rows, pageIndex, onPlay, emptyMessage }: {
  rows: Stream[]
  pageIndex: number
  onPlay: (id: string) => void
  emptyMessage: string
}) {
  const table = useReactTable({
    columns,
    data: rows,
    state: { pagination: { pageIndex, pageSize } },
    /** 使用稳定的业务标识跟踪表格行。 */
    getRowId: row => row.id,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    autoResetPageIndex: false,
  })
  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-surface">
      <table className="w-full min-w-[700px] border-separate border-spacing-0 text-left text-sm">
        <thead className="sticky top-0 z-10 bg-canvas text-xs text-muted">
          {table.getHeaderGroups().map(/** 显示一组列表标题。 */ group => <tr key={group.id}>
            {group.headers.map(/** 按列定义渲染标题。 */ header => <th key={header.id} className="h-10 border-b border-line px-4 font-medium">
              {flexRender(header.column.columnDef.header, header.getContext())}
            </th>)}
            <th className="sticky right-0 border-b border-line bg-canvas px-4 text-right font-medium">操作</th>
          </tr>)}
        </thead>
        <tbody>
          {table.getRowModel().rows.map(/** 渲染节点发布的视频源。 */ row => <tr key={row.id} className="group">
            {row.getVisibleCells().map(/** 按当前列显示源信息和操作。 */ cell => <td key={cell.id} className="border-b border-line px-4 group-hover:bg-subtle">
              {flexRender(cell.column.columnDef.cell, cell.getContext())}
            </td>)}
            <td className="sticky right-0 border-b border-line bg-surface px-4 text-right group-hover:bg-subtle">
              <Button variant="outline" size="sm" disabled={!canPlay(row.original)} onClick={() => onPlay(row.id)}>
                <Play />播放
              </Button>
            </td>
          </tr>)}
        </tbody>
      </table>
      {!rows.length && <p role="status" className="py-16 text-center text-sm text-muted">
        {emptyMessage}
      </p>}
    </div>
  )
}

/** 管理视频源查询、选择和操作反馈。 */
export function StreamsPage() {
  const { data, error, pending, refresh } = usePolledQuery(api.streams)
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const [playing, setPlaying] = useState<string>()
  const [page, setPage] = useState(0)
  const items = data?.items ?? empty
  const selection = params.get('nodeId')
  const selectedIds = useMemo(/** 区分不限制节点和未勾选任何节点。 */ () => {
    if (selection === null) return undefined
    return selection ? selection.split(',') : []
  }, [selection])
  const nodes = Array.from(new Map(items.map(item => [item.nodeId, { id: item.nodeId, name: item.nodeName }])).values())
  const rows = useMemo(() => visibleStreams(items, search, selectedIds), [items, search, selectedIds])
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const pageIndex = Math.min(page, pageCount - 1)
  const active = items.find(item => item.id === playing)
  /** 关闭当前视频源视图并清理临时状态。 */
  const close = () => setPlaying(undefined)

  return <>
    <h1 className="mb-5 text-2xl font-semibold tracking-tight sm:text-[28px]">视频源管理</h1>
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <div className="relative w-full sm:max-w-76">
        <Search aria-hidden className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
        <Input className="h-9 pl-9" aria-label="搜索视频源" placeholder="搜索名称、标识或节点" value={search}
          onChange={/** 更新关键词并回到首页。 */ event => { setSearch(event.target.value); setPage(0) }} />
      </div>
      <NodeFilter nodes={nodes} selectedIds={selectedIds} onChange={/** 将选中节点同步到地址参数。 */ ids => {
        setParams(ids ? { nodeId: ids.join(',') } : {})
        setPage(0)
      }} />
      <IconButton label="刷新" className="ml-auto size-9" variant="outline" onClick={refresh} aria-busy={pending}><RefreshCw /></IconButton>
    </div>
    {error && <p role="alert" className="mb-3 text-sm text-danger">无法刷新视频源。{error}</p>}
    <StreamsTable rows={rows} pageIndex={pageIndex} onPlay={setPlaying}
      emptyMessage={pending ? '正在加载' : search || selectedIds ? '没有匹配的视频源' : '暂无视频源'} />
    <div className="mt-4 flex items-center gap-2 text-sm text-muted">
      <span className="mr-auto">共 {rows.length} 条</span>
      <IconButton label="上一页" variant="outline" disabled={!pageIndex} onClick={() => setPage(pageIndex - 1)}><ChevronLeft /></IconButton>
      <span className="min-w-12 text-center font-mono text-xs">{pageIndex + 1} / {pageCount}</span>
      <IconButton label="下一页" variant="outline" disabled={pageIndex + 1 >= pageCount} onClick={() => setPage(pageIndex + 1)}><ChevronRight /></IconButton>
    </div>
    {active && <Modal title={active.name} wide onClose={close}>
      <div className="p-4">
        <Suspense fallback={<p role="status" className="text-sm text-muted">正在加载</p>}>
          <Preview sourceId={active.id} onStop={close} />
        </Suspense>
      </div>
    </Modal>}
  </>
}
