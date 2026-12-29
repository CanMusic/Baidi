import { useCallback, useState } from 'react'
import { api } from '../api'
import { Input } from '../ui/forms'
import { usePolledQuery } from '../hooks/use-polled-query'
import { SourcePicker, type SourceChoice } from './source-picker'
import { ErrorNotice } from './shared'
import { TimelinePlayer, today, type TimelineFile } from './timeline-player'

/** 按视频源和当地录像日期查看回放时间轴。 */
export function RecordingTimeline({ token }: { token?: string }) {
  const [sources, setSources] = useState<SourceChoice[]>(token ? [{ token, name: token }] : [])
  const [date, setDate] = useState(today)
  const selected = sources[0]?.token
  const load = useCallback(/** 按页读取指定日期的滚动录像。 */ async (signal: AbortSignal) => {
    if (!selected || !date) return
    const first = await api.recordingFiles('', selected, 1, 100, signal, { kind: 'rolling', date, history: false })
    const items: TimelineFile[] = [...first.items]
    for (let page = 2; items.length < first.total; page++) {
      const next = await api.recordingFiles('', selected, page, 100, signal, { kind: 'rolling', date, history: false })
      if (!next.items.length) break
      items.push(...next.items)
    }
    return { ...first, items, selected, date }
  }, [date, selected])
  const { data, error } = usePolledQuery(load)
  const current = data?.selected === selected && data?.date === date ? data : undefined
  return <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
    <div className="grid content-start gap-4">
      <SourcePicker selected={sources} onChange={setSources} multiple={false} disabled={false} />
      <label className="grid gap-1.5 text-sm font-medium">Recording date
        <Input type="date" value={date} onChange={event => setDate(event.target.value)} />
      </label>
    </div>
    <div className="min-w-0">
      <ErrorNotice error={error} />
      {current?.from && current.to && <TimelinePlayer key={selected + date} files={current.items} from={current.from}
        to={current.to} timeZone={current.timeZone} content={file => Promise.resolve(api.recordingContent(file.id))} />}
    </div>
  </div>
}
