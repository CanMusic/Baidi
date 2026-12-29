import { useCallback, useEffect, useRef, useState } from 'react'
import { request } from '../lib/request'
import { Input } from '../ui/forms'
import type { FilePage } from './api'
import { RecordingPlayer } from './player'
import { TimelinePlayer, today, type TimelineFile } from './timeline-player'

/** 通过第三方服务签发的会话，在 iframe 中打开回放。 */
export function StandaloneRecording() {
  const [identity] = useState(/** 从片段标识中提取凭据并生成播放器标识。 */ () => {
    const token = new URLSearchParams(location.hash.slice(1)).get('session')
    const player = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    return token ? { Authorization: 'Bearer ' + token, 'X-Player-Id': player } : undefined
  })
  const initial = useRef(true)
  const [date, setDate] = useState(today)
  const [page, setPage] = useState<FilePage & { startAt?: string }>()
  const [file, setFile] = useState<string>()
  const [error, setError] = useState('')
  /** 为原生视频元素取得当前文件的短时地址。 */
  const content = useCallback(/** 换取原生视频元素可读取的文件地址。 */ (file: Pick<TimelineFile, 'id'>, signal?: AbortSignal) =>
    request<{ url: string }>('/playback/player/files/' + encodeURIComponent(file.id) + '/access',
      { method: 'POST', headers: identity, signal }).then(value => value.url), [identity])

  useEffect(/** 清除地址栏凭据并注册退出处理。 */ () => {
    if (!identity) return
    history.replaceState(null, '', location.pathname + location.search)
    /** 页面关闭时通知服务端结束回放。 */
    const end = () => void request('/playback/player/end', { method: 'POST', keepalive: true, headers: identity }).catch(() => {})
    window.addEventListener('pagehide', end)
    return () => window.removeEventListener('pagehide', end)
  }, [identity])
  useEffect(/** 按日期加载会话允许的内容。 */ () => {
    if (!identity || !date) return
    const controller = new AbortController()
    const signal = controller.signal
    /** 加载会话固定文件，或分页加载选定日期。 */
    async function load() {
      /** 使用当前播放器身份读取一页录像。 */
      const read = (page: number) => request<FilePage & { selection: { fileId?: string; from?: string; to?: string; startAt?: string } }>(
        '/playback/player/files?' + new URLSearchParams({ date, page: String(page) }), { headers: identity, signal })
      const result = await read(1)
      if (result.selection.fileId) {
        const url = await content({ id: result.selection.fileId }, signal)
        if (!signal.aborted) setFile(url)
        return
      }
      if (signal.aborted) return
      const startAt = initial.current ? result.selection.startAt : undefined
      if (startAt) {
        const target = new Intl.DateTimeFormat('sv-SE', { timeZone: result.timeZone }).format(Date.parse(startAt))
        if (date !== target) {
          setDate(target)
          return
        }
      }
      const items = [...result.items]
      for (let page = 2; items.length < result.total; page++) {
        const next = await read(page)
        if (!next.items.length) break
        items.push(...next.items)
      }
      if (!signal.aborted) {
        initial.current = false
        setPage({ ...result, items, startAt })
      }
    }
    setError('')
    void load().catch(/** 忽略已取消查询的错误。 */ cause => { if (!signal.aborted) setError(cause.message) })
    return () => controller.abort()
  }, [identity, date, content])
  return <main className="mx-auto grid min-h-dvh w-full max-w-6xl content-center gap-3 bg-card p-3">
    {file ? <RecordingPlayer source={file} /> : <>
      <Input type="date" aria-label="Recording date" value={date} className="max-w-44" onChange={/** 更换日期时清空旧时间轴。 */ event => { initial.current = false; setPage(undefined); setDate(event.target.value) }} />
      {page?.from && page.to && <TimelinePlayer key={date} files={page.items} from={page.from} to={page.to} timeZone={page.timeZone}
        content={content} startAt={page.startAt} />}
    </>}
    {(error || !identity) && <p role="alert" className="text-sm text-danger">{error || 'A playback session is required.'}</p>}
  </main>
}
