import { useId, useState, type FormEvent } from 'react'
import { LoaderCircle } from 'lucide-react'
import { Switch } from 'radix-ui'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input, Select } from '../ui/forms'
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
  })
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
    if (!draft.token.trim() || !draft.name.trim() || !draft.rtspUrl.trim()) {
      setError('请填写 Token、名称和 RTSP 地址。')
      return
    }
    const payload = streamPayload(draft, stream)
    if (!Object.keys(payload).length) {
      onClose()
      return
    }
    setPending(true)
    try {
      if (stream) await api.update(stream.token, payload)
      else await api.create(payload)
      onSaved()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setPending(false)
    }
  }

  return { draft, setField, save, pending, error }
}

/** 在同一组控件中设置连接参数和启用状态。 */
function StreamOptions({ draft, setField }: Pick<ReturnType<typeof useStreamDraft>, 'draft' | 'setField'>) {
  const switchId = useId()
  const transportId = useId()
  const pullModeId = useId()

  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="grid min-w-33 gap-2 text-sm font-medium">
        <label htmlFor={transportId}>传输协议</label>
        <Select id={transportId} value={draft.transport} onValueChange={value => setField('transport', value as Transport)}
          options={[{ value: 'tcp', label: 'TCP' }, { value: 'udp', label: 'UDP' }]} />
      </div>
      <div className="grid min-w-33 gap-2 text-sm font-medium">
        <label htmlFor={pullModeId}>拉流方式</label>
        <Select id={pullModeId} value={draft.pullMode} onValueChange={value => setField('pullMode', value as PullMode)}
          options={[{ value: 'on-demand', label: '按需拉流' }, { value: 'always', label: '常拉流' }]} />
      </div>
      <div className="flex h-9 items-center gap-3 text-sm font-medium">
        <label htmlFor={switchId}>启用</label>
        <Switch.Root id={switchId} checked={draft.enabled} onCheckedChange={checked => setField('enabled', checked)} className="switch-track">
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
    </div>
  )
}

/** 编辑视频源参数并提交有效配置。 */
export function StreamEditor(props: EditorProps) {
  const { stream, onClose } = props
  const { draft, setField, save, pending, error } = useStreamDraft(props)
  return (
    <Modal title={stream ? '编辑视频源' : '新增视频源'} onClose={/** 提交期间阻止关闭弹窗。 */ () => { if (!pending) onClose() }}>
      <form onSubmit={save} noValidate>
        <div className="grid gap-4 px-6 py-5">
          <label className="grid gap-2 text-sm font-medium">
            Token
            <Input value={draft.token} placeholder="lobby-main" readOnly={!!stream} required
              spellCheck={false} autoCapitalize="none" maxLength={64} onChange={event => setField('token', event.target.value)} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            名称
            <Input value={draft.name} placeholder="门厅主摄像头" required maxLength={120}
              onChange={event => setField('name', event.target.value)} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            RTSP 地址
            <Input value={draft.rtspUrl} placeholder="rtsp://camera:554/live"
              required spellCheck={false} autoCapitalize="none" autoComplete="off"
              onChange={event => setField('rtspUrl', event.target.value)} />
          </label>
          <StreamOptions draft={draft} setField={setField} />
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-line bg-canvas px-6 py-4">
          <Button variant="outline" onClick={onClose} disabled={pending}>取消</Button>
          <Button type="submit" disabled={pending}>{pending && <LoaderCircle className="animate-spin" />}保存</Button>
        </div>
      </form>
    </Modal>
  )
}
