import { lazy, Suspense, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { CameraOff, Grid2X2, List, Play, RefreshCw } from 'lucide-react'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { Modal } from '../ui/dialog'
import { DataTable, PageHeader, TableCard, Toolbar, type Col } from '../ui/data-table'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { api, type Stream } from '../api'
import { NodeFilter } from './node-filter'
import { canPlay, visibleStreams } from './model'

const Preview = lazy(() => import('../player/preview'))
const empty: Stream[] = []

/** 按最新连接状态渲染Stream信息和Play按钮。 */
function streamColumns(onPlay: (id: string) => void): Col<Stream>[] {
  return [
    {
      key: 'name', title: 'Stream',
      /** 按Stream名称排序。 */
      sort: (a, b) => a.name.localeCompare(b.name, 'zh-CN'),
      /** 显示名称与完整Stream标识。 */
      render: row => <div className="grid min-w-40 gap-1">
        <span className="font-medium">{row.name}</span>
        <span className="break-all font-mono text-xs text-muted">{row.id}</span>
      </div>,
    },
    { key: 'node', title: 'Edge', /** 显示发布Edge名称。 */ render: row => row.nodeName },
    {
      key: 'connection', title: 'Edge status',
      /** 区分Online、重连和Offline状态。 */
      render: row => <StatusMark tone={row.connected ? 'active' : row.reconnecting ? 'warning' : 'neutral'}>
        {row.connected ? 'Online' : row.reconnecting ? 'Reconnecting' : 'Offline'}
      </StatusMark>,
    },
    { key: 'camera', title: 'Camera', render: /** 独立展示摄像机端口状态。 */ row => <StatusMark tone={row.camera === 'online' ? 'active' : 'neutral'}>
      {row.camera === 'online' ? 'Online' : row.camera === 'offline' ? 'Offline' : row.camera === 'disabled' ? 'Disabled' : 'Unknown'}
    </StatusMark> },
    {
      key: 'status', title: 'Stream status',
      /** 按现有Play规则展示可用性。 */
      render: row => <StatusMark tone={canPlay(row) ? 'active' : 'neutral'}>
        {!canPlay(row) ? 'Unavailable' : row.streaming ? 'Streaming' : 'Playable'}
      </StatusMark>,
    },
    {
      key: 'actions', title: 'Actions',
      /** 对不Playable的Stream禁用预览按钮。 */
      render: row => <Button variant="outline" size="sm" disabled={!canPlay(row)} onClick={() => onPlay(row.id)}>
        <Play aria-hidden />Play
      </Button>,
    },
  ]
}

/** 管理Stream查询、选择和Actions反馈。 */
export function StreamsPage() {
  const { data, error, pending, refresh } = usePolledQuery(api.streams)
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const [playing, setPlaying] = useState<string>()
  const [view, setView] = useState<'grid' | 'list'>(() => localStorage.getItem('baidi-stream-view') === 'list' ? 'list' : 'grid')
  const items = data?.items ?? empty
  const selection = params.get('nodeId')
  const selectedIds = useMemo(/** 区分不限制Edge和未勾选任何Edge。 */ () => {
    if (selection === null) return undefined
    return selection ? selection.split(',') : []
  }, [selection])
  const nodes = Array.from(new Map(items.map(item => [item.nodeId, { id: item.nodeId, name: item.nodeName }])).values())
  const rows = useMemo(() => visibleStreams(items, search, selectedIds), [items, search, selectedIds])
  const active = items.find(item => item.id === playing)
  /** 关闭当前Stream视图并清理临时状态。 */
  const close = () => setPlaying(undefined)
  /** 保存网格或列表显示偏好。 */
  const changeView = (next: 'grid' | 'list') => { setView(next); localStorage.setItem('baidi-stream-view', next) }

  return <>
    <PageHeader title="Streams" />
    <div className="page-gutter pb-10">
      <TableCard>
        {error && <p role="alert" className="px-4 py-3 text-sm text-danger">Unable to refresh Streams.{error}</p>}
        <Toolbar q={search} onQ={setSearch} placeholder="Search stream name, ID, or Edge">
          <NodeFilter nodes={nodes} selectedIds={selectedIds} onChange={ids => setParams(ids ? { nodeId: ids.join(',') } : {})} />
          <div className="ml-auto flex gap-1"><IconButton label="Grid view" variant={view === 'grid' ? 'default' : 'outline'} onClick={() => changeView('grid')}><Grid2X2 /></IconButton><IconButton label="List view" variant={view === 'list' ? 'default' : 'outline'} onClick={() => changeView('list')}><List /></IconButton><IconButton label="Refresh" variant="outline" onClick={refresh}><RefreshCw /></IconButton></div>
        </Toolbar>
        {view === 'grid' ? <div className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">{!rows.length && <div className="col-span-full grid place-items-center px-6 py-20 text-center"><div className="grid size-12 place-items-center rounded-full bg-accent text-accent-foreground"><CameraOff /></div><h2 className="mt-4 text-lg font-semibold">No Streams yet</h2><p className="mt-2 max-w-md text-sm text-muted">Connect an Edge and publish a Stream to see live media here.</p><Button className="mt-5" asChild><Link to="/settings/edges">Open Edge settings</Link></Button></div>}{rows.map(row => <Link key={row.id} to={'/streams/' + encodeURIComponent(row.id)} className="group overflow-hidden rounded-xl border bg-card transition hover:border-primary hover:shadow-sm"><div className="grid aspect-video place-items-center bg-muted text-sm text-muted">No Preview</div><div className="grid gap-2 p-4"><span className="truncate font-medium">{row.name}</span><span className="text-xs text-muted">{row.nodeName}</span><StatusMark tone={row.connected ? 'active' : 'neutral'}>{row.connected ? 'Online' : 'Offline'}</StatusMark></div></Link>)}</div> : <DataTable label="Streams" rows={rows} cols={streamColumns(setPlaying)} rowKey={row => row.id} resetKey={JSON.stringify([search, selection])} pending={pending} empty="No Streams" />}
      </TableCard>
    </div>
    {active && <Modal title={active.name} wide onClose={close}>
      <div className="p-4">
        <Suspense fallback={<p role="status" className="text-sm text-muted">Loading</p>}>
          <Preview sourceId={active.id} onStop={close} />
        </Suspense>
      </div>
    </Modal>}
  </>
}
