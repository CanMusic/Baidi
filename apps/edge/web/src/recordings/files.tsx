import { useCallback, useDeferredValue, useState, type FormEvent } from 'react'
import { Download, Pencil, Play, Trash2, X } from 'lucide-react'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input, Select } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { formatDuration, recordingKindLabels, type RecordingFile, type RecordingKind } from './model'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { cell, Confirm, ErrorNotice, RecordingTable, timeLabel, useTablePage } from './shared'

type FileDialog = { mode: 'play' | 'rename' | 'delete'; file: RecordingFile }

/** 管理录像文件的筛选、回放、下载和删除。 */
export function Files({ token }: { token?: string }) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<RecordingKind | 'all'>('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const pagination = useTablePage()
  const { page, pageSize, setPage } = pagination
  const [dialog, setDialog] = useState<FileDialog>()
  const deferred = useDeferredValue(q)
  const load = useCallback(/** 按当前条件请求一页录像文件。 */ async (signal: AbortSignal) => api.recordingFiles(deferred.trim(), token, page, pageSize, signal, {
    kind: kind === 'all' ? undefined : kind,
    from: from ? new Date(from).toISOString() : undefined,
    to: to ? new Date(to).toISOString() : undefined,
  }), [deferred, token, page, pageSize, kind, from, to])
  const { data, error, refresh } = usePolledQuery(load)
  /** 关闭当前录像文件的操作窗口。 */
  const close = () => setDialog(undefined)
  return <>
    <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
      <Input aria-label="搜索录像文件" placeholder="搜索名称或视频源" className="h-9 min-w-36 max-w-72 flex-1" value={q}
        onChange={/** 更新检索词并回到首页。 */ event => { setQ(event.target.value); setPage(1) }} />
      <Select label="录像文件类型" value={kind} onValueChange={/** 更新类型筛选并回到首页。 */ value => { setKind(value as RecordingKind | 'all'); setPage(1) }}
        options={[{ value: 'all', label: '全部类型' }, ...Object.entries(recordingKindLabels).map(([value, label]) => ({ value, label }))]} />
      <fieldset className="grid w-full max-w-[33rem] grid-cols-1 gap-2 min-[580px]:max-md:grid-cols-2 min-[860px]:grid-cols-2 xl:w-[33rem]">
        <legend className="sr-only">录制时间范围</legend>
        <TimeField label="开始时间" value={from} onChange={/** 设置时间下限并回到首页。 */ value => { setFrom(value); setPage(1) }} />
        <TimeField label="结束时间" value={to} onChange={/** 设置时间上限并回到首页。 */ value => { setTo(value); setPage(1) }} />
      </fieldset>
    </div>
    <ErrorNotice error={error} />
    <RecordingTable label="录像文件" headings={['名称', '视频源', '录像类型', '录制时间', '时长', '大小', '操作']}
      total={data?.total} pagination={pagination} empty={data?.items.length ? undefined : data ? '没有录像文件' : '正在加载'}>
      {data?.items.map(file => <FileRow key={file.id} file={file} open={setDialog} />)}
    </RecordingTable>
    {dialog?.mode === 'play' && <Playback file={dialog.file} onClose={close} />}
    {dialog?.mode === 'rename' && <Rename file={dialog.file} onClose={close} onSaved={/** 关闭重命名窗口并重新加载。 */ () => { close(); refresh() }} />}
    {dialog?.mode === 'delete' && <Confirm title="删除录像文件" name={dialog.file.name} action="删除" onClose={close}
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
    <td className={cell}>{file.kind ? recordingKindLabels[file.kind] : '未知'}</td>
    <td className={cell}>{timeLabel(file.createdAt)}</td>
    <td className={cell}>{formatDuration(file.durationSeconds)}</td>
    <td className={cell}>{(file.sizeBytes / 1024 ** 2).toFixed(2)} MiB</td>
    <td className={cell}><div className="flex gap-1">
      <IconButton label="回放" onClick={() => open({ mode: 'play', file })}><Play /></IconButton>
      <Button asChild size="icon" variant="ghost">
        <a href={api.recordingContent(file.id, true)} download aria-label="下载"><Download /></a>
      </Button>
      <IconButton label="改名" onClick={() => open({ mode: 'rename', file })}><Pencil /></IconButton>
      <IconButton label="删除文件" onClick={() => open({ mode: 'delete', file })}><Trash2 /></IconButton>
    </div></td>
  </tr>
}

/** 回放录像，有断流缺口时在播放器上方显示起止时间。 */
function Playback({ file, onClose }: { file: RecordingFile; onClose: () => void }) {
  return <Modal title={file.name} wide onClose={onClose}>
    {file.gapBefore && <p className="bg-amber-50 px-4 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      断流缺口 {timeLabel(file.gapBefore.startedAt)} 至 {timeLabel(file.gapBefore.endedAt)}
    </p>}
    <video autoPlay controls playsInline preload="metadata" className="aspect-video w-full bg-black" src={api.recordingContent(file.id)} />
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
    {value && <IconButton label={'清除' + label} className="ml-1 size-6" onClick={() => onChange('')}><X /></IconButton>}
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
  return <Modal title="修改录像名称" onClose={onClose}>
    <form className="p-6" onSubmit={submit}>
      <label htmlFor="recording-name" className="mb-1.5 block text-sm font-medium">名称</label>
      <Input id="recording-name" required maxLength={100} value={name} onChange={event => setName(event.target.value)} />
      <ErrorNotice error={error} />
      <div className="mt-5 flex justify-end gap-2"><Button variant="outline" onClick={onClose}>取消</Button><Button type="submit" disabled={busy || !name.trim()}>保存</Button></div>
    </form>
  </Modal>
}
