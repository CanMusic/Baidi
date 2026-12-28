import { useCallback, useDeferredValue, useState, type FormEvent } from 'react'
import { Download, Pencil, Play, Trash2, X } from 'lucide-react'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input, Select } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { formatDuration, recordingKindLabels, type RecordingFile, type RecordingKind } from './model'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { RecordingPlayer } from './player'
import { cell, Confirm, ErrorNotice, RecordingTable, timeLabel, useTablePage } from './shared'

type FileDialog = { mode: 'play' | 'rename' | 'delete'; file: RecordingFile }

/** 管理录像文件的筛选、回放、下载和删除。 */
export function Files({ token, history }: { token?: string; history: boolean }) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<RecordingKind | 'all'>('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const pagination = useTablePage()
  const { page, pageSize, setPage } = pagination
  const [dialog, setDialog] = useState<FileDialog>()
  const deferred = useDeferredValue(q)
  const load = useCallback(/** 按当前条件请求一页录像文件。 */ async (signal: AbortSignal) => api.recordingFiles(deferred.trim(), token, page, pageSize, signal, {
    history, kind: kind === 'all' ? undefined : kind,
    from: from ? new Date(from).toISOString() : undefined,
    to: to ? new Date(to).toISOString() : undefined,
  }), [deferred, token, page, pageSize, kind, from, to, history])
  const { data, error, refresh } = usePolledQuery(load)
  /** 关闭当前录像文件的操作窗口。 */
  const close = () => setDialog(undefined)
  return <>
    <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
      <Input aria-label="Search recording files" placeholder="Search by name or stream" className="h-9 min-w-36 max-w-72 flex-1" value={q}
        onChange={/** 更新检索词并回到首页。 */ event => { setQ(event.target.value); setPage(1) }} />
      <Select label="Recording type" value={kind} onValueChange={/** 更新类型筛选并回到首页。 */ value => { setKind(value as RecordingKind | 'all'); setPage(1) }}
        options={[{ value: 'all', label: 'All types' }, ...Object.entries(recordingKindLabels).filter(([value]) => history ? value !== 'rolling' : value !== 'scheduled').map(([value, label]) => ({ value, label }))]} />
      <fieldset className="grid w-full max-w-[33rem] grid-cols-1 gap-2 min-[580px]:max-md:grid-cols-2 min-[860px]:grid-cols-2 xl:w-[33rem]">
        <legend className="sr-only">Recording date range</legend>
        <TimeField label="Start time" value={from} onChange={/** 设置时间下限并回到首页。 */ value => { setFrom(value); setPage(1) }} />
        <TimeField label="End time" value={to} onChange={/** 设置时间上限并回到首页。 */ value => { setTo(value); setPage(1) }} />
      </fieldset>
    </div>
    <ErrorNotice error={error} />
    <RecordingTable label="Recording files" headings={['Name', 'Stream', 'Type', 'Recorded at', 'Duration', 'Size', 'Actions']}
      total={data?.total} pagination={pagination}
      emptyDescription={data ? 'Completed recordings will appear here. Try a different date range or filter.' : undefined} empty={data?.items.length ? undefined : data ? 'No recording files' : 'Loading…'}>
      {data?.items.map(file => <FileRow key={file.id} file={file} open={setDialog} />)}
    </RecordingTable>
    {dialog?.mode === 'play' && <Playback file={dialog.file} onClose={close} />}
    {dialog?.mode === 'rename' && <Rename file={dialog.file} onClose={close} onSaved={/** 关闭重命名窗口并重新加载。 */ () => { close(); refresh() }} />}
    {dialog?.mode === 'delete' && <Confirm title="Delete recording file" name={dialog.file.name} action="Delete" onClose={close}
      onConfirm={/** 删除文件并更新列表。 */ async () => {
        await api.removeRecordingFile(dialog.file.id)
        if (data?.items.length === 1 && page > 1) setPage(page - 1)
        refresh()
      }} />}
  </>
}

/** 展示录像片段的信息和可用操作。 */
function FileRow({ file, open }: { file: RecordingFile; open: (dialog: FileDialog) => void }) {
  return <tr>
    <td className={cell + ' max-w-64 break-all font-medium'}>{file.name}</td>
    <td className={cell}>{file.sourceName}</td>
    <td className={cell}>{file.kind ? recordingKindLabels[file.kind] : 'Unknown'}</td>
    <td className={cell}>{timeLabel(file.createdAt)}</td>
    <td className={cell}>{formatDuration(file.durationSeconds)}</td>
    <td className={cell}>{(file.sizeBytes / 1024 ** 2).toFixed(2)} MiB</td>
    <td className={cell}><div className="flex gap-1">
      <IconButton label="Play recording" onClick={() => open({ mode: 'play', file })}><Play /></IconButton>
      <Button asChild size="icon" variant="ghost">
        <a href={api.recordingContent(file.id, true)} download aria-label="Download"><Download /></a>
      </Button>
      <IconButton label="Rename" onClick={() => open({ mode: 'rename', file })}><Pencil /></IconButton>
      <IconButton label="Delete file" onClick={() => open({ mode: 'delete', file })}><Trash2 /></IconButton>
    </div></td>
  </tr>
}

/** 回放录像，有断流缺口时在播放器上方显示起止时间。 */
function Playback({ file, onClose }: { file: RecordingFile; onClose: () => void }) {
  return <Modal title={file.name} wide onClose={onClose}>
    {file.gapBefore && <p className="bg-amber-50 px-4 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      Gap in recording: {timeLabel(file.gapBefore.startedAt)}  to {timeLabel(file.gapBefore.endedAt)}
    </p>}
    <RecordingPlayer fileId={file.id} source={api.recordingContent(file.id)} />
  </Modal>
}

/** 编辑录像检索的起止时间。 */
function TimeField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <div className="flex h-9 items-center rounded-md border border-line bg-surface px-2.5 shadow-xs focus-within:border-ring">
    <label className="flex min-w-0 flex-1 items-center gap-2">
      <span className="shrink-0 text-xs font-medium whitespace-nowrap text-muted">{label}</span>
      <input type="datetime-local" value={value} onChange={event => onChange(event.target.value)}
        className="w-full min-w-0 appearance-none bg-transparent p-0 text-[13px] tabular-nums text-ink outline-none [&::-webkit-calendar-picker-indicator]:cursor-pointer" />
    </label>
    {value && <IconButton label={'Clear' + label} className="ml-1 size-6" onClick={() => onChange('')}><X /></IconButton>}
  </div>
}

/** 修改选中录像的名称。 */
function Rename({ file, onClose, onSaved }: { file: RecordingFile; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(file.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** 校验表单后提交，并处理成功或失败状态。 */
  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try { await api.renameRecording(file.id, name.trim()); onSaved() }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  return <Modal title="Rename recording" onClose={onClose}>
    <form className="p-6" onSubmit={submit}>
      <label htmlFor="recording-name" className="mb-1.5 block text-sm font-medium">Name</label>
      <Input id="recording-name" required maxLength={100} value={name} onChange={event => setName(event.target.value)} />
      <ErrorNotice error={error} />
      <div className="mt-5 flex justify-end gap-2"><Button variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy || !name.trim()}>Save</Button></div>
    </form>
  </Modal>
}
