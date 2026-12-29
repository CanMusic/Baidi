import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, Play } from 'lucide-react'
import { usePolledQuery } from '../hooks/use-polled-query'
import { messageOf } from '../lib/request'
import { DataTable, NativeSelect, PageHeader, TableCard, type Col } from '../ui/data-table'
import { IconButton } from '../ui/icon-button'
import { Input } from '../ui/forms'
import { Modal } from '../ui/dialog'
import { recordings, type File } from './api'
import { RecordingPlayer } from './player'
import { TimelinePlayer, today } from './timeline-player'

/** 查询授权来源在指定日期的录像并管理回放会话。 */
export function RecordingPage() {
  const { data: sources, error: sourceError } = usePolledQuery(recordings.sources)
  const [source, setSource] = useState('')
  const [date, setDate] = useState(today)
  const current = sources?.items.find(item => item.id === source)
  return <>
    <PageHeader title="Recordings" />
    <div className="page-gutter grid gap-4 pb-10">
      <div className="flex flex-wrap gap-3">
        <label className="grid min-w-52 flex-1 gap-1 text-sm font-medium">Stream
          <NativeSelect value={source} onChange={event => setSource(event.target.value)} className="w-full">
            <option value="">Select a stream</option>
            {sources?.items.map(item => <option key={item.id} value={item.id}>{item.name} · {item.nodeName}{item.connected ? '' : ' · Offline'}</option>)}
          </NativeSelect>
        </label>
        <label className="grid gap-1 text-sm font-medium">Recording date
          <Input type="date" value={date} onChange={event => setDate(event.target.value)} />
        </label>
      </div>
      {sourceError && <p role="alert" className="text-sm text-danger">{sourceError}</p>}
      {current && date && (current.connected ? <SourceRecordings key={source + date} source={source} date={date} />
        : <p role="status" className="text-sm text-muted">Edge is offline.</p>)}
    </div>
  </>
}

/** 分页获取当日文件并显示录像时间轴。 */
function SourceRecordings({ source, date }: { source: string; date: string }) {
  const [player, setPlayer] = useState<{ name: string; url: string }>()
  const [actionError, setActionError] = useState('')
  const session = useRef<Promise<{ id: string }> | undefined>(undefined)
  // 关闭播放器时立即解除录像占用，独立的下载仍可继续。
  const downloads = useRef<Promise<{ id: string }> | undefined>(undefined)
  const mounted = useRef(true)

  /** 先移除旧会话，避免旧请求影响下一次播放。 */
  function close(ref: typeof session) {
    const owner = ref.current
    ref.current = undefined
    void owner?.then(item => recordings.close(item.id)).catch(() => {})
  }

  const load = useCallback(/** 合并各页结果供时间轴和列表使用。 */ async (signal: AbortSignal) => {
    const first = await recordings.files(source, date, 1, signal)
    const items = [...first.items]
    for (let page = 2; items.length < first.total; page++) {
      const result = await recordings.files(source, date, page, signal)
      if (!result.items.length) break
      items.push(...result.items)
    }
    return { ...first, items }
  }, [source, date])
  const { data, error, pending } = usePolledQuery(load)
  useEffect(/** 随页面生命周期管理会话续期。 */ () => {
    mounted.current = true
    const timer = window.setInterval(/** 续期失败时丢弃失效会话。 */ () => {
      for (const ref of [session, downloads]) {
        const owner = ref.current
        void owner?.then(item => recordings.keep(item.id)).catch(/** 忽略旧会话的延迟错误。 */ () => {
          if (ref.current === owner) close(ref)
        })
      }
    }, 30_000)
    return /** 停止续期并通知服务端结束回放。 */ () => {
      mounted.current = false
      window.clearInterval(timer)
      close(session)
      close(downloads)
    }
  }, [])

  /** 获取文件地址，连续浏览同一来源时复用会话。 */
  async function access(file: string, download = false) {
    setActionError('')
    const ref = download ? downloads : session
    const pending = ref.current ??= recordings.create(source)
    try {
      const owner = await pending
      if (!mounted.current || pending !== ref.current) throw new Error('Playback was closed.')
      return (await recordings.access(owner.id, file, download)).url
    } catch (cause) {
      if (ref.current === pending) close(ref)
      throw cause
    }
  }

  /** 播放或下载一个已完成片段。 */
  async function open(file: File, download = false) {
    try {
      const url = await access(file.id, download)
      if (download) {
        const link = document.createElement('a')
        link.href = url
        link.download = file.name + '.mp4'
        link.click()
      } else setPlayer({ name: file.name, url })
    } catch (cause) { setActionError(messageOf(cause)) }
  }

  const columns: Col<File>[] = [
    { key: 'name', title: 'Name', render: /** 显示录像名称。 */ file => file.name },
    { key: 'kind', title: 'Type', render: /** 区分手动录像和滚动录像。 */ file => file.kind === 'manual' ? 'Manual' : 'Rolling' },
    { key: 'start', title: 'Started at', render: /** 按录像所属时区显示开始时间。 */ file => new Date(file.createdAt).toLocaleString(undefined, { timeZone: data?.timeZone }) },
    { key: 'size', title: 'Size', render: /** 将字节数换算为兆字节。 */ file => (file.sizeBytes / 1024 ** 2).toFixed(2) + ' MiB' },
    { key: 'actions', title: 'Actions', render: /** 提供播放和下载操作。 */ file => <div className="flex gap-1">
      <IconButton label="Play recording" onClick={() => void open(file)}><Play /></IconButton>
      <IconButton label="Download" onClick={() => void open(file, true)}><Download /></IconButton></div> },
  ]
  return <>
    {(error || actionError) && <p role="alert" className="text-sm text-danger">{error || actionError}</p>}
    {!player && data?.from && data.to && <TimelinePlayer files={data.items.filter(item => item.kind === 'rolling')}
      from={data.from} to={data.to} timeZone={data.timeZone} content={file => access(file.id)} />}
    <TableCard><DataTable label="Recording files" rows={data?.items ?? []} cols={columns}
      rowKey={item => item.id} resetKey={date} pending={pending} empty="No recording files" /></TableCard>
    {player && <Modal wide title={player.name} onClose={/** 关闭单文件回放并解除占用。 */ () => { setPlayer(undefined); close(session) }}><RecordingPlayer source={player.url} /></Modal>}
  </>
}
