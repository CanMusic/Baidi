import { useCallback, useState } from 'react'
import { CalendarDays, CircleDot, Film, History, Info, Repeat2, Square } from 'lucide-react'
import { Link, useParams, useSearchParams } from 'react-router'
import { api } from '../api'
import { Button } from '../ui/button'
import { Input } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { StatusMark } from '../ui/status'
import { Files } from './files'
import { Rolling } from './rolling'
import { RecordingTimeline } from './timeline'
import { matchesKeyword, recordingsPath, recordingsView, recordingKindLabels, sessionLabels, type RecordingSession } from './model'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { cell, Confirm, ErrorNotice, RecordingTable, tablePageItems, timeLabel, useTablePage } from './shared'

const tabs = [
  { id: 'sessions', title: 'Active', icon: CircleDot },
  { id: 'files', title: 'Files', icon: Film },
  { id: 'timeline', title: 'Timeline', icon: CalendarDays },
  { id: 'rolling', title: 'Rolling', icon: Repeat2 },
  { id: 'history', title: 'History', icon: History },
] as const
/** 展示正在进行或等待执行的录像会话。 */
function Sessions({ token }: { token?: string }) {
  const load = useCallback(/** 查询当前来源的录像会话。 */ (signal: AbortSignal) => api.recordingSessions(token, signal), [token])
  const { data, error, refresh } = usePolledQuery(load)
  const [target, setTarget] = useState<RecordingSession>()
  const [query, setQuery] = useState('')
  const pagination = useTablePage()
  const sessions = data?.items.filter(item => matchesKeyword(query, item.sourceName, item.token))
  const items = tablePageItems(sessions, pagination.page, pagination.pageSize)
  return <>
    <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
      <Input aria-label="Search recording sessions" placeholder="Search by stream name or token" className="h-9 max-w-72" value={query}
        onChange={/** 检索录像会话时重置页码。 */ event => { setQuery(event.target.value); pagination.setPage(1) }} />
    </div>
    <ErrorNotice error={error} />
    <RecordingTable label="Active recordings" headings={['Stream', 'Type', 'Started at', 'Status', 'Actions']} total={sessions?.length} pagination={pagination}
      emptyDescription={data ? 'Start a manual recording or enable rolling recording.' : undefined} empty={items?.length ? undefined : data ? 'No matching recording sessions' : 'Loading…'}>
      {items?.map(/** 显示会话状态和停止操作。 */ session => <tr key={session.id}>
        <td className={cell + ' font-medium'}>{session.sourceName}</td><td className={cell}>{recordingKindLabels[session.kind]}</td>
        <td className={cell}>{timeLabel(session.createdAt)}</td>
        <td className={cell}><div className="flex items-center gap-1"><StatusMark tone={session.status === 'recording' ? 'active' : 'neutral'}>{sessionLabels[session.status]}</StatusMark>
          {session.reason && <IconButton label={session.reason}><Info /></IconButton>}</div>
        </td>
        <td className={cell}><Button size="sm" variant="outline" onClick={() => setTarget(session)}><Square />Stop</Button></td>
      </tr>)}
    </RecordingTable>
    {target && <Confirm title={target.kind === 'rolling' ? 'Disable rolling recording' : 'Stop recording'} action="Stop" name={target.sourceName} onClose={() => setTarget(undefined)} onConfirm={/** 停止目标会话并刷新。 */ async () => { await api.stopRecording(target.id); refresh() }} />}
  </>
}

/** 根据路由切换录像会话、文件、时间轴和滚动设置。 */
export function RecordingsPage() {
  const [params] = useSearchParams()
  const { view } = useParams()
  const current = recordingsView(params.get('tab') ?? view ?? null)
  const token = params.get('token') || undefined
  return <>
    <h1 className="mb-5 shrink-0 text-3xl font-semibold tracking-tight sm:text-4xl">Recordings</h1>
    <div className="mb-5 flex shrink-0 flex-wrap items-center justify-between gap-2">
      <nav aria-label="Recording views" className="flex flex-wrap gap-1 rounded-lg border border-line bg-surface p-1">
        {tabs.map(/** 生成录像视图切换入口。 */ ({ id, title, icon: Icon }) => <Button key={id} asChild size="sm" variant="ghost" className={id === current ? 'bg-selection text-ink hover:bg-selection' : undefined}>
          <Link aria-current={id === current ? 'page' : undefined} to={recordingsPath(id, token)}><Icon />{title}</Link>
        </Button>)}
      </nav>
      {token && <Button asChild variant="outline" size="sm"><Link to={recordingsPath(current)}>Clear filter · {token}</Link></Button>}
    </div>
    {(current === 'files' || current === 'history') && <Files key={current + ':' + token} token={token} history={current === 'history'} />}
    {current === 'rolling' && <Rolling key={token} token={token} />}
    {current === 'timeline' && <RecordingTimeline key={token} token={token} />}
    {current === 'sessions' && <Sessions key={token} token={token} />}
  </>
}
