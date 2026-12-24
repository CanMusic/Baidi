import { useEffect, useState } from 'react'
import { CheckCircle2, Clipboard, LoaderCircle, XCircle } from 'lucide-react'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { playbackLinks, type MediaInfo, type PlaybackMode, type ProbeResult, type PublicUrlState, type Stream } from './model'

const missingMedia: MediaInfo = { videoCodec: null, audioCodec: null, width: null, height: null }

/** 将完整的摄像机连接地址写入剪贴板。 */
export async function copyRtspAddress(address: string) {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(address)
      return
    } catch {
      // 使用与普通 HTTP 部署相同的备用方式。
    }
  }
  const focused = document.activeElement
  const field = document.createElement('textarea')
  field.value = address
  field.readOnly = true
  field.tabIndex = -1
  field.className = 'pointer-events-none fixed top-0 left-0 opacity-0'
  document.body.append(field)
  try {
    field.select()
    if (!document.execCommand('copy')) throw new Error('Could not copy the RTSP URL.')
  } finally {
    field.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

/** 发起连接测试并显示媒体信息或失败原因。 */
export function ProbeDialog({ stream, onClose }: { stream: Stream; onClose: () => void }) {
  const [result, setResult] = useState<ProbeResult>()
  useEffect(/** 发起探测并在关闭时取消。 */ () => {
    const controller = new AbortController()
    api.test(stream.token, undefined, controller.signal).then(setResult).catch(/** 仅展示当前探测的失败信息。 */ error => {
      if (!controller.signal.aborted) setResult({ ...missingMedia, ok: false, message: messageOf(error) })
    })
    return () => controller.abort()
  }, [stream.token])

  return (
    <Modal title="Test connection" onClose={onClose}>
      <div className="px-6 py-5">
        <div role="status" className="flex items-center gap-2.5 text-sm font-semibold">
          {!result ? <LoaderCircle className="size-4 animate-spin text-accent" /> :
            result.ok ? <CheckCircle2 className="size-4 text-accent" /> : <XCircle className="size-4 text-danger" />}
          {result ? result.message : 'Connecting…'}
        </div>
        {result && (
          <dl className="mt-4 grid grid-cols-3 gap-3 rounded-lg border border-line bg-canvas p-3.5 text-sm">
            <div><dt className="text-xs text-muted">Video codec</dt><dd className="mt-1 font-mono">{result.videoCodec || '—'}</dd></div>
            <div><dt className="text-xs text-muted">Audio codec</dt><dd className="mt-1 font-mono">{result.audioCodec || '—'}</dd></div>
            <div><dt className="text-xs text-muted">Resolution</dt><dd className="mt-1 font-mono">{result.width && result.height ? `${result.width} × ${result.height}` : '—'}</dd></div>
          </dl>
        )}
      </div>
      <div className="flex justify-end border-t border-line px-6 py-4">
        <Button variant="outline" onClick={onClose}>Done</Button>
      </div>
    </Modal>
  )
}

/** 在删除视频源前确认操作。 */
export function DeleteDialog({ stream, onClose, onDeleted }: { stream: Stream; onClose: () => void; onDeleted: () => void }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  /** 移除指定视频源记录。 */
  async function remove() {
    setPending(true)
    try {
      await api.remove(stream.token)
      onDeleted()
    } catch (cause) {
      setError(messageOf(cause))
      setPending(false)
    }
  }

  return (
    <Modal title="Delete stream" onClose={/** 提交期间阻止关闭弹窗。 */ () => { if (!pending) onClose() }}>
      <div className="grid gap-2 px-6 py-5 text-sm">
        <p>Delete “{stream.name}”? This will close its active playback connections.</p>
        {error && <p role="alert" className="text-danger">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-line bg-canvas px-6 py-4">
        <Button variant="outline" onClick={onClose} disabled={pending}>Cancel</Button>
        <Button variant="destructive" onClick={remove} disabled={pending}>{pending && <LoaderCircle className="animate-spin" />}Delete stream</Button>
      </div>
    </Modal>
  )
}

/** 读取对外地址，重试或关闭时取消旧请求。 */
function usePublicUrl() {
  const [state, setState] = useState<PublicUrlState>({ status: 'loading' })
  const [version, setVersion] = useState(0)
  useEffect(/** 加载播放地址所需的系统配置。 */ () => {
    const controller = new AbortController()
    api.system(controller.signal).then(/** 仅更新仍在展示的链接。 */ result => {
      if (!controller.signal.aborted) setState({ status: 'ready', publicUrl: result.publicUrl })
    }).catch(/** 记录公开地址加载失败。 */ cause => {
      if (!controller.signal.aborted) setState({ status: 'failed', error: messageOf(cause) })
    })
    return () => controller.abort()
  }, [version])

  /** 清除失败信息并重新读取对外地址。 */
  function retry() {
    setState({ status: 'loading' })
    setVersion(value => value + 1)
  }
  return { state, retry }
}

/** 展示可用播放链接并提供复制操作。 */
export function CopyDialog({ stream, onClose }: { stream: Stream; onClose: () => void }) {
  const { state, retry } = usePublicUrl()
  const [feedback, setFeedback] = useState('')

  /** 将选中的内容复制到剪贴板。 */
  async function copy(mode: PlaybackMode, url: string) {
    const input = document.getElementById(`copy-${mode}`) as HTMLInputElement | null
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(url)
      else {
        input?.focus()
        input?.select()
        if (!document.execCommand('copy')) throw new Error('clipboard')
      }
      setFeedback('Playback URL copied.')
    } catch {
      input?.focus()
      input?.select()
      setFeedback('Could not copy automatically. Copy the selected URL.')
    }
  }

  return (
    <Modal title="Copy playback URL" onClose={onClose}>
      <div className="grid gap-4 px-6 py-5">
        {state.status === 'loading' && <p role="status" className="flex items-center gap-2 text-sm text-muted"><LoaderCircle className="size-4 animate-spin" />Loading playback URL…</p>}
        {state.status === 'failed' && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="alert" className="text-sm text-danger">Could not load the playback URL ({state.error})</p>
            <Button variant="outline" onClick={retry}>Try again</Button>
          </div>
        )}
        {playbackLinks(stream.token, state, location.origin).map(/** 按协议显示可复制链接。 */ ({ mode, url }) => (
            <div key={mode}>
              <label htmlFor={`copy-${mode}`} className="mb-2 block text-sm font-medium">{mode === 'rtc' ? 'WebRTC' : 'MSE'}</label>
              <div className="flex gap-2">
                <Input id={`copy-${mode}`} value={url} readOnly onFocus={event => event.target.select()} className="h-9 min-w-0 font-mono text-xs" />
                <Button variant="outline" onClick={() => copy(mode, url)}><Clipboard />Copy</Button>
              </div>
            </div>
        ))}
        {feedback && <p role="status" className="text-sm text-accent">{feedback}</p>}
      </div>
    </Modal>
  )
}
