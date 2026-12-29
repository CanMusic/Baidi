import { useMemo } from 'react'
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable, type CellContext } from '@tanstack/react-table'
import { Copy, History, Play, Star, Video } from 'lucide-react'
import { Link } from 'react-router'
import { cn } from '../ui/cn'
import { EmptyState } from '../ui/empty-state'
import { StreamRowActions, type RowAction } from './row-actions'
import { StatusMark } from '../ui/status'
import { IconButton } from '../ui/icon-button'
import { recordingsPath } from '../recordings/model'
import { pullLabels, recordingStatusLabels, type StreamRow } from './model'

const helper = createColumnHelper<StreamRow>()
const codecClass = 'inline-flex rounded border border-line bg-canvas px-1.5 py-0.5 font-mono text-[11px] font-medium'

/** 视频和音频编码使用相同的标签和缺省标记。 */
function codecCell({ getValue }: CellContext<StreamRow, string | null>) {
  const codec = getValue()
  return codec ? <span className={codecClass}>{codec}</span> : <span className="font-mono text-muted">—</span>
}

// 这些列只读取当前行，操作按钮的忙碌状态不影响列定义。
const statusColumns = [
  helper.accessor('enabled', {
    header: 'Status',
    /** 显示视频源启用状态。 */
    cell: ({ getValue }) => <StatusMark tone={getValue() ? 'active' : 'neutral'}>
      {getValue() ? 'Enabled' : 'Disabled'}
    </StatusMark>,
  }),
  helper.accessor(row => row.status.state, {
    id: 'pull-state',
    header: 'Pull status',
    /** 将拉流状态统一显示为拉流中或未拉流。 */
    cell: info => {
      const pulling = info.getValue() === 'pulling'
      return <StatusMark tone={pulling ? 'active' : 'neutral'}>{pullLabels[pulling ? 'pulling' : 'not-pulling']}</StatusMark>
    },
  }),
  helper.accessor(row => row.status.videoCodec, {
    id: 'codec',
    header: 'Video codec',
    cell: codecCell,
  }),
  helper.display({
    id: 'resolution',
    header: 'Resolution',
    /** 宽高齐全时显示分辨率。 */
    cell: ({ row }) => {
      const { width, height } = row.original.status
      return <span className="font-mono text-xs text-muted">{width && height ? `${width} × ${height}` : '—'}</span>
    },
  }),
  helper.accessor(row => row.status.audioCodec, {
    id: 'audio-codec',
    header: 'Audio codec',
    cell: codecCell,
  }),
  helper.accessor('recordingState', {
    id: 'recordingState',
    header: 'Recording status',
    /** 已有录像会话时提供查看入口。 */
    cell: ({ row, getValue }) => {
      const state = getValue()
      if (!state) return <span className="text-xs text-muted">—</span>
      const { token, recordingCount } = row.original
      const badge = <StatusMark tone={state === 'recording' ? 'active' : 'neutral'}>
        {recordingStatusLabels[state]}
      </StatusMark>
      return recordingCount ? <Link className="rounded-full outline-ring hover:underline" aria-label="View recordings for this stream"
        to={recordingsPath('sessions', token)}>{badge}</Link> : badge
    },
  }),
]

interface RowActions {
  pendingRows: ReadonlySet<string>
  onAction: (action: RowAction, stream: StreamRow) => void
  onFavorite: (stream: StreamRow) => void
}

/** 为当前的行操作和锁定状态生成交互列。 */
function useStreamColumns({ pendingRows, onAction, onFavorite }: RowActions) {
  return useMemo(/** 将交互列放在状态列两侧。 */ () => {
    const videoColumn = helper.accessor('name', {
      header: 'Stream',
      /** 按可播放状态提供预览入口和收藏按钮。 */
      cell: ({ row: { original: stream }, getValue }) => (
        <div className="grid min-w-32 max-w-52 gap-1 py-2">
          <div className="flex items-center gap-1">
            <IconButton label={stream.favorite ? 'Remove from favorites' : 'Add to favorites'} className="size-7 shrink-0"
              aria-pressed={stream.favorite} disabled={pendingRows.has(stream.token)} onClick={() => onFavorite(stream)}>
              <Star className={cn('size-3.5', stream.favorite && 'fill-current text-amber-500')} />
            </IconButton>
            {(stream.playable || stream.enabled && stream.cameraState === 'offline') ? (
              <button type="button" className="flex min-w-0 cursor-pointer items-center gap-1 rounded-sm text-left font-medium outline-ring hover:text-accent"
                aria-label={'Preview stream ' + getValue()} title={getValue()} onClick={() => onAction('preview', stream)}>
                <span className="truncate">{getValue()}</span><Play aria-hidden className="size-3.5 shrink-0 opacity-65" />
              </button>
            ) : <span className="truncate font-medium" title={getValue()}>{getValue()}</span>}
          </div>
          <span className="truncate font-mono text-[11px] text-muted" title={stream.token}>{stream.token}</span>
        </div>
      ),
    })
    return [
      videoColumn,
      helper.accessor('rtspUrl', {
        id: 'rtspUrl',
        header: 'RTSP URL',
        /** 显示截断的地址，复制时仍使用完整地址。 */
        cell: ({ row, getValue }) => !getValue()
          ? <span className="text-xs text-muted">{row.original.sourceType === 'mp4' ? 'MP4' : '—'}</span>
          : <div className="flex items-center gap-1">
            <span className="block max-w-[clamp(8rem,17vw,21rem)] truncate font-mono text-xs text-muted" title={getValue() ?? undefined}>{getValue()}</span>
            <IconButton label="Copy full RTSP URL" onClick={() => onAction('copy-rtsp', row.original)}><Copy /></IconButton>
          </div>,
      }),
      helper.display({
        id: 'camera', header: 'Camera',
        cell: /** 显示摄像机端口状态及历史入口。 */ ({ row }) => {
          const stream = row.original
          const state = stream.cameraState ?? 'unknown'
          return <div className="flex items-center gap-1">
            <StatusMark tone={state === 'online' ? 'active' : state === 'offline' ? 'bad' : 'neutral'}>
              {stream.deleting ? 'Deleting' : state[0]!.toUpperCase() + state.slice(1)}
            </StatusMark>
            <IconButton label="Connection history" onClick={() => onAction('history', stream)}><History /></IconButton>
          </div>
        },
      }),
      helper.display({
        id: 'rtsp-clients', header: 'RTSP clients',
        cell: /** 显示外部 RTSP 客户端数量。 */ ({ row }) => row.original.rtspClients === undefined ? '—' :
          <IconButton label="RTSP distribution" onClick={() => onAction('distribution', row.original)}>{row.original.rtspClients}</IconButton>,
      }),
      helper.accessor(row => row.status.clients, { id: 'web-clients', header: 'Web clients' }),
      ...statusColumns,
      helper.display({
        id: 'actions',
        header: 'Actions',
        /** 提交期间禁用行内写操作。 */
        cell: ({ row }) => <StreamRowActions stream={row.original} busy={pendingRows.has(row.original.token)} onAction={onAction} />,
      }),
    ]
  }, [pendingRows, onAction, onFavorite])
}

/** 显示当前页视频源和加载、筛选后的空状态。 */
export function StreamsTable({ items, loading, filtering, failed, ...actions }: RowActions & {
  items: StreamRow[]
  loading: boolean
  filtering: boolean
  failed: boolean
}) {
  const emptyTitle = loading ? 'Loading streams…' : failed ? 'Could not load streams'
    : filtering ? 'No matching streams' : 'No streams yet'
  const emptyDescription = loading || failed ? undefined
    : filtering ? 'Try another search term or adjust the filters.' : 'Add an RTSP stream or discover a device to get started.'
  const columns = useStreamColumns(actions)
  const table = useReactTable({
    columns,
    data: items,
    getCoreRowModel: getCoreRowModel(),
    /** 用视频源标识跟踪轮询后的表格行。 */
    getRowId: row => row.token,
  })
  return (
    <div className="overflow-auto overscroll-contain outline-ring"
      tabIndex={0} role="region" aria-label="Streams table">
      <table className="w-full min-w-[880px] border-separate border-spacing-0 text-left text-sm">
        <thead className="bg-soft/60">
          {table.getHeaderGroups().map(/** 逐组输出表头。 */ group => (
            <tr key={group.id}>
              {group.headers.map(/** 渲染列标题和对齐样式。 */ header => (
                <th scope="col" className={cn('th', header.id === 'actions' && 'sticky right-0 bg-soft text-right')} key={header.id}>
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map(/** 渲染当前视频源行。 */ row => (
            <tr key={row.id} className={cn('group', row.original.cameraState === 'offline' && 'text-muted bg-soft/40')}>
              {row.getVisibleCells().map(/** 按列定义显示单元格。 */ cell => (
                <td className={cn(
                  'td whitespace-nowrap transition-colors group-hover:bg-soft',
                  cell.column.id === 'actions' && 'sticky right-0 bg-card',
                )} key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {items.length === 0 && (
        <EmptyState icon={Video} title={emptyTitle} description={emptyDescription} />
      )}
    </div>
  )
}
