import { useEffect, useRef, useState } from 'react'
import { RecordingPlayer } from './player'

export interface TimelineFile { id: string; name: string; createdAt: string; endedAt: string }

/** 按浏览器日期生成初始筛选条件。 */
export function today() { return new Intl.DateTimeFormat('sv-SE').format(new Date()) }

/** 显示已完成的滚动录像，定位或连续播放时自动跳过缺口。 */
export function TimelinePlayer({ files, from, to, timeZone, content, startAt }: {
  files: TimelineFile[]; from: string; to: string; timeZone: string; content: (file: TimelineFile) => Promise<string>; startAt?: string
}) {
  const start = Date.parse(from)
  const end = Date.parse(to)
  const width = end - start
  const segments = files.map(file => ({ file, start: Date.parse(file.createdAt), end: Date.parse(file.endedAt) }))
    .filter(segment => Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.start < end && segment.end > start)
    .sort((a, b) => a.start - b.start)
  const latest = Math.min(end, Math.max(start, ...segments.map(item => item.end)))
  const [position, setPosition] = useState(startAt ? Date.parse(startAt) : start)
  const [view, setView] = useState<{ source: string; offset: number; start: number; end: number; attempt: number }>()
  const [notice, setNotice] = useState('')
  const attempt = useRef(0)
  const time = new Intl.DateTimeFormat(undefined, { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit' })

  /** 选择覆盖该时间的片段，或切换到缺口后的第一条记录。 */
  async function seek(point: number) {
    const id = ++attempt.current
    setPosition(point)
    const segment = segments.find(item => item.end > point)
    if (!segment) {
      setView(undefined)
      setNotice('No completed recording at this time.')
      return
    }
    const offset = Math.max(0, (point - segment.start) / 1000)
    setNotice(segment.start > point ? 'Skipped ' + time.format(point) + '–' + time.format(segment.start) : '')
    try {
      const source = await content(segment.file)
      if (attempt.current === id) setView({ source, offset, start: segment.start, end: segment.end, attempt: id })
    } catch (error) {
      if (attempt.current !== id) return
      setView(undefined)
      setNotice(error instanceof Error ? error.message : 'Could not open the recording.')
    }
  }

  useEffect(/** 只在首次进入指定起播时间所在的日期时定位。 */ () => {
    if (startAt && attempt.current === 0) void seek(Date.parse(startAt))
  }, [startAt])

  return <div className="overflow-hidden rounded-xl border border-line bg-surface">
    {view ? <RecordingPlayer attempt={view.attempt} source={view.source} offset={view.offset}
      onEnded={/** 片段结束后查找下一段可用录像。 */ () => { if (view.end < latest) void seek(view.end) }}
      onTime={seconds => setPosition(view.start + seconds * 1000)} />
      : <div className="grid aspect-video max-h-[45vh] place-items-center bg-black text-sm text-slate-300">
        {segments.length > 0 ? 'Select a time to play' : 'No completed recordings'}
      </div>}
    <div className="p-4">
      <div className="relative h-6 overflow-hidden rounded bg-slate-400/40">
        {segments.map(/** 按片段在查询区间的占比绘制色条。 */ segment => <span key={segment.file.id} aria-hidden className="absolute inset-y-0 bg-cyan-600"
          style={{ left: (Math.max(start, segment.start) - start) / width * 100 + '%',
            width: (Math.min(end, segment.end) - Math.max(start, segment.start)) / width * 100 + '%' }} />)}
        <input type="range" aria-label="Recording timeline" aria-valuetext={time.format(position)} min={start} max={end} step={1000}
          className="absolute inset-0 w-full cursor-pointer appearance-none bg-transparent accent-white outline-ring
            [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white"
          value={Math.max(start, Math.min(end, position))} onChange={event => void seek(Number(event.target.value))} />
      </div>
      <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs tabular-nums text-muted">
        <span>00:00</span><span>{timeZone} · Available through {latest > start ? time.format(latest) : '—'}</span><span>24:00</span>
      </div>
      {notice && <p role="status" className="mt-2 text-sm text-muted">{notice}</p>}
    </div>
  </div>
}
