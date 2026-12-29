import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { LoaderCircle, Upload } from 'lucide-react'
import { Switch } from 'radix-ui'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input, Select } from '../ui/forms'
import { uploadMp4 } from './upload'
import { streamPayload, type PullMode, type Stream, type StreamDraft, type Transport } from './model'

interface EditorProps {
  stream?: Stream
  onClose: () => void
  onSaved: () => void
}

/** 管理草稿和提交状态。编辑时只保存有变化的字段。 */
function useStreamDraft({ stream, onClose, onSaved }: EditorProps) {
  const [draft, setDraft] = useState<StreamDraft>({
    token: stream?.token ?? '',
    name: stream?.name ?? '',
    rtspUrl: stream?.rtspUrl ?? '',
    enabled: stream?.enabled ?? true,
    transport: stream?.transport ?? 'tcp',
    pullMode: stream?.pullMode ?? 'on-demand',
    rollingEnabled: stream?.rollingEnabled ?? false,
  })
  const [sourceType, setSourceType] = useState(stream?.sourceType ?? 'rtsp')
  const [file, setFile] = useState<File>()
  const [progress, setProgress] = useState<number>()
  const upload = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => upload.current?.abort(), [])
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  /** 更新草稿中的单个字段。 */
  function setField<K extends keyof StreamDraft>(key: K, value: StreamDraft[K]) {
    setDraft(previous => ({ ...previous, [key]: value }))
    setError('')
  }

  /** 校验并保存视频源数据。 */
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    if (!draft.token.trim() || !draft.name.trim() || (sourceType === 'rtsp' && !draft.rtspUrl.trim())) {
      setError(sourceType === 'mp4' ? 'Enter a token and name.' : 'Enter a token, name, and RTSP URL.')
      return
    }
    const payload = streamPayload(draft, stream)
    if (sourceType === 'mp4') {
      delete payload.rtspUrl
      delete payload.transport
      if (!stream && !file) {
        setError('Select an MP4 file.')
        return
      }
    }
    if (!Object.keys(payload).length && !file) {
      onClose()
      return
    }
    setPending(true)
    try {
      if (sourceType === 'mp4' && file) {
        const controller = new AbortController()
        upload.current = controller
        setProgress(0)
        await uploadMp4(file, draft, Boolean(stream), setProgress, controller.signal)
      }
      if (stream && Object.keys(payload).length) await api.update(stream.token, payload)
      else if (!stream && sourceType === 'rtsp') await api.create(payload)
      onSaved()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setPending(false)
      setProgress(undefined)
      upload.current = undefined
    }
  }

  return { draft, setField, save, pending, error, sourceType, setSourceType, file, setFile, progress, cancel: /** 中断当前上传。 */ () => upload.current?.abort() }
}

/** 在同一组控件中设置连接参数和启用状态。 */
function StreamOptions({ draft, setField, sourceType }: Pick<ReturnType<typeof useStreamDraft>, 'draft' | 'setField' | 'sourceType'>) {
  const switchId = useId()
  const transportId = useId()
  const pullModeId = useId()
  const rollingId = useId()

  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      {sourceType === 'rtsp' && <div className="grid min-w-33 gap-2 text-sm font-medium">
        <label htmlFor={transportId}>Transport protocol</label>
        <Select id={transportId} value={draft.transport} onValueChange={value => setField('transport', value as Transport)}
          options={[{ value: 'tcp', label: 'TCP' }, { value: 'udp', label: 'UDP' }]} />
      </div>}
      <div className="grid min-w-33 gap-2 text-sm font-medium">
        <label htmlFor={pullModeId}>Pull mode</label>
        <Select id={pullModeId} value={draft.pullMode} onValueChange={value => setField('pullMode', value as PullMode)}
          options={[{ value: 'on-demand', label: 'On demand' }, { value: 'always', label: 'Always on' }]} />
      </div>
      <div className="flex h-9 items-center gap-3 text-sm font-medium">
        <label htmlFor={switchId}>Enable</label>
        <Switch.Root id={switchId} checked={draft.enabled} onCheckedChange={checked => setField('enabled', checked)} className="switch-track">
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="flex h-9 items-center gap-3 text-sm font-medium">
        <label htmlFor={rollingId}>Rolling recording</label>
        <Switch.Root id={rollingId} checked={draft.rollingEnabled} onCheckedChange={checked => setField('rollingEnabled', checked)} className="switch-track">
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
    </div>
  )
}

/** 编辑视频源参数并提交有效配置。 */
export function StreamEditor(props: EditorProps) {
  const { stream, onClose } = props
  const { draft, setField, save, pending, error, sourceType, setSourceType, file, setFile, progress, cancel } = useStreamDraft(props)
  return (
    <Modal title={stream ? 'Edit stream' : 'Add stream'} onClose={/** 提交期间阻止关闭弹窗。 */ () => { if (!pending) onClose() }}>
      <form onSubmit={save} noValidate>
        <div className="grid gap-4 px-6 py-5">
          <label className="grid gap-2 text-sm font-medium">
            Token
            <Input value={draft.token} placeholder="lobby-main" readOnly={!!stream} required
              spellCheck={false} autoCapitalize="none" maxLength={64} onChange={event => setField('token', event.target.value)} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            Name
            <Input value={draft.name} placeholder="Main lobby camera" required maxLength={100}
              onChange={event => setField('name', event.target.value)} />
          </label>
          {!stream && <Select label="Source type" value={sourceType} onValueChange={value => setSourceType(value as typeof sourceType)}
            options={[{ value: 'rtsp', label: 'RTSP' }, { value: 'mp4', label: 'MP4' }]} />}
          {sourceType === 'rtsp' && <label className="grid gap-2 text-sm font-medium">
            RTSP URL
            <Input value={draft.rtspUrl} placeholder="rtsp://camera:554/live"
              required spellCheck={false} autoCapitalize="none" autoComplete="off"
              onChange={event => setField('rtspUrl', event.target.value)} />
          </label>}
          {sourceType === 'mp4' && <label className="flex cursor-pointer items-center gap-2 rounded-md border border-line px-3 py-2 text-sm">
            <Upload className="size-4" />{file?.name ?? (stream ? 'Replace MP4' : 'Choose MP4')}
            <input type="file" className="sr-only" aria-label="MP4 file" accept=".mp4,video/mp4" disabled={pending}
              onChange={event => setFile(event.target.files?.[0])} />
          </label>}
          {progress !== undefined && <div role="status" className="text-sm text-muted">
            {progress < 100 ? 'Upload ' + progress + '%' : 'Checking MP4…'}
            <div className="mt-1 h-2 overflow-hidden rounded bg-soft"><div className="h-full bg-primary" style={{ width: progress + '%' }} /></div>
          </div>}
          <StreamOptions draft={draft} setField={setField} sourceType={sourceType} />
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-line bg-canvas px-6 py-4">
          <Button variant="outline" onClick={pending ? cancel : onClose} disabled={pending && progress === undefined}>Cancel</Button>
          <Button type="submit" disabled={pending}>{pending && <LoaderCircle className="animate-spin" />}Save</Button>
        </div>
      </form>
    </Modal>
  )
}
