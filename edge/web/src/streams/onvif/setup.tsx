import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Image, Info, RefreshCw } from 'lucide-react'
import { Switch } from 'radix-ui'
import { ApiError, api, messageOf } from '../../api'
import { Button } from '../../ui/button'
import { Input, Select } from '../../ui/forms'
import { IconButton } from '../../ui/icon-button'
import { BusyIcon, CredentialFields } from './fields'
import { connectionDraft, saveInput, updateConnection, verifiedDraft, verifyInput, type ConnectionDraft, type Device, type Verification } from './model'
import type { PullMode, Transport } from '../model'

interface SetupProps {
  scanId: string
  device: Device
  profileId?: string
  primary?: boolean
  retained?: Verification
  initialPreview?: { proof?: Verification; error?: string }
  onDeviceError?: (scanId: string, deviceId: string, cause: unknown) => boolean
  onSaved: (token: string) => void
  onSavingChange: (pending: boolean) => void
  onVerified: (preview?: Verification) => void
}

/** 维护连接草稿。更改连接或离开页面时取消取帧请求。 */
function useProfileDraft({ scanId, device, profileId, retained, initialPreview, onVerified, onDeviceError }: SetupProps) {
  const manual = !retained && profileId === undefined
  const initialUrl = manual ? `rtsp://${device.host}:${device.rtspPorts[0]}/` : ''
  const [draft, setDraft] = useState(/** 根据保留的验证结果初始化连接草稿。 */ () => {
    const proof = retained ?? initialPreview?.proof
    const draft = connectionDraft(initialUrl)
    return proof ? verifiedDraft(draft, proof) : draft
  })
  const [pending, setPending] = useState<'verify' | 'save'>()
  const [error, setError] = useState<{ phase: 'verify' | 'save'; message: string } | undefined>(() =>
    initialPreview?.error ? { phase: 'verify', message: initialPreview.error } : undefined)
  const request = useRef<AbortController | undefined>(undefined)
  useEffect(/** 离开配置页面时取消验证。 */ () => () => request.current?.abort(), [])

  /** 修改连接参数后重新验证。 */
  function changeConnection(change: Parameters<typeof updateConnection>[1]) {
    request.current?.abort()
    if (draft.verification) onVerified(undefined)
    setPending(undefined)
    setError(undefined)
    setDraft(current => updateConnection(current, change))
  }

  /** 只更新视频源属性，保留已验证的连接。 */
  function setField<K extends 'name' | 'token' | 'pullMode' | 'enabled'>(key: K, value: ConnectionDraft[K]) {
    setDraft(current => ({ ...current, [key]: value }))
  }

  /** 验证设备的实际取流能力。 */
  async function verify() {
    if (pending) return
    const controller = new AbortController()
    try {
      const payload = verifyInput(device, profileId, draft.connection)
      request.current = controller
      onVerified(undefined)
      setDraft(current => ({ ...current, verification: undefined }))
      setPending('verify')
      setError(undefined)
      const result = await api.onvif.verify(scanId, payload, controller.signal)
      if (!controller.signal.aborted) {
        setDraft(current => verifiedDraft(current, result))
        onVerified(result)
      }
    } catch (cause) {
      if (!controller.signal.aborted && !onDeviceError?.(scanId, device.id, cause)) {
        setError({ phase: 'verify', message: messageOf(cause) })
      }
    } finally {
      if (!controller.signal.aborted) setPending(undefined)
    }
  }

  return { draft, manual, initialUrl, pending, error, setDraft, setPending, setError, changeConnection, setField, verify }
}

/** 配置取流参数，保存期间阻止重复提交和切换设备。 */
export function ProfileSetup(props: SetupProps) {
  const { scanId, retained, onVerified, onSaved, onSavingChange } = props
  const editor = useProfileDraft(props)
  const { draft, pending, error, setDraft, setPending, setError } = editor
  const saving = useRef(false)
  const locked = pending === 'save'

  /** 校验并保存视频源数据。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    const payload = saveInput(draft)
    if (!payload || pending || saving.current) return
    saving.current = true
    onSavingChange(true)
    setPending('save')
    setError(undefined)
    try {
      const stream = await api.onvif.save(scanId, payload)
      if (editor.manual) setDraft(connectionDraft(editor.initialUrl))
      onSaved(stream.token)
    } catch (cause) {
      if (cause instanceof ApiError && (cause.code === 'ONVIF_VERIFICATION_REQUIRED' || cause.code === 'ONVIF_SCAN_NOT_FOUND')) {
        setDraft(current => ({ ...current, verification: undefined }))
        onVerified(undefined)
      }
      setError({ phase: 'save', message: messageOf(cause) })
    } finally {
      saving.current = false
      setPending(undefined)
      onSavingChange(false)
    }
  }

  return (
    <form onSubmit={save} noValidate className="grid min-w-0 gap-4 border-t border-line pt-4
      lg:grid-cols-[minmax(0,1fr)_minmax(13rem,26%)] lg:grid-rows-[auto_auto_1fr] lg:gap-x-5">
      {!retained && <ConnectionFields connection={draft.connection} locked={locked} changeConnection={editor.changeConnection}
        manual={editor.manual} ports={props.device.rtspPorts} />}
      <VideoPreview verification={draft.verification} pending={pending} error={error?.phase === 'verify' ? error.message : undefined}
        verify={retained ? undefined : editor.verify} primary={props.primary} />
      <SourceFields draft={draft} locked={locked} setField={editor.setField} />
      <div className="flex flex-wrap items-start justify-end gap-2 self-start lg:col-start-2 lg:row-start-3">
        {error?.phase === 'save' && <p role="alert" className="mr-auto text-sm text-danger">{error.message}</p>}
        <Button type="submit" disabled={!!pending || !saveInput(draft)}>{locked && <BusyIcon />}{retained ? 'Add stream' : 'Save'}</Button>
      </div>
    </form>
  )
}

/** 编辑取流参数。直接连接时显示设备已探测端口上的 RTSP 地址。 */
function ConnectionFields({ connection, locked, manual, ports, changeConnection }: {
  connection: ConnectionDraft['connection']
  locked: boolean
  manual: boolean
  ports: number[]
  changeConnection: (change: Partial<ConnectionDraft['connection']>) => void
}) {
  const transportId = useId()
  const separateId = useId()
  const addressId = useId()
  return (
    <fieldset disabled={locked} className="grid min-w-0 content-start gap-2 lg:col-start-2 lg:row-start-1">
      {manual && (
        <div className="grid min-w-0 gap-1 text-sm font-medium">
          <div className="flex items-center gap-1">
            <label htmlFor={addressId}>RTSP URL</label>
            <IconButton label={`Enter the stream path for this device. Detected ports: ${ports.join(', ')}. Enter the username and password below.`}
              className="size-6"><Info /></IconButton>
          </div>
          <Input id={addressId} value={connection.rtspUrl} onChange={event => changeConnection({ rtspUrl: event.target.value })}
            autoComplete="off" spellCheck={false} autoCapitalize="none" className="font-mono" required />
        </div>
      )}
      <div className="flex flex-wrap items-end gap-x-5 gap-y-2">
        <div className="grid w-full gap-2 text-sm font-medium min-[340px]:w-31">
          <label htmlFor={transportId}>Transport protocol</label>
          <Select id={transportId} value={connection.transport}
            options={[{ value: 'tcp', label: 'TCP' }, { value: 'udp', label: 'UDP' }]}
            onValueChange={value => changeConnection({ transport: value as Transport })} />
        </div>
        <label htmlFor={separateId} className="flex h-9 items-center gap-2 text-sm font-medium">
          <Switch.Root id={separateId} checked={connection.useSeparateCredentials}
            onCheckedChange={checked => changeConnection({ useSeparateCredentials: checked })} className="switch-track">
            <Switch.Thumb className="switch-thumb" />
          </Switch.Root>
          {manual ? 'Use RTSP credentials' : 'Use separate RTSP credentials'}
        </label>
      </div>
      {connection.useSeparateCredentials && <CredentialFields prefix="RTSP" value={connection}
        onChange={changeConnection} stacked />}
    </fieldset>
  )
}

/** 显示预览结果。使用已保留的凭据时隐藏重新取帧入口。 */
function VideoPreview({ verification, pending, error, verify, primary }: {
  verification?: Verification
  pending?: 'save' | 'verify'
  error?: string
  verify?: () => Promise<void>
  primary?: boolean
}) {
  return (
    <section aria-label="Video preview" className="grid min-w-0 self-start gap-2 border-t border-line pt-3
      lg:col-start-1 lg:row-span-3 lg:row-start-1 lg:border-t-0 lg:pt-0">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Video preview</h3>
        {verify && <Button variant="outline" size="sm" onClick={() => { void verify() }} disabled={!!pending}>
          {pending === 'verify' ? <BusyIcon /> : <RefreshCw />}
          {pending === 'verify' ? 'Loading preview…' : verification ? 'Refresh preview' : primary ? 'Preview main stream' : 'Preview'}
        </Button>}
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {verification ? (
        <>
          <div role="status" className="sr-only">Video preview updated</div>
          <p className="font-mono text-xs text-muted break-all">{verification.rtspAddress}</p>
          <div className="flex justify-center rounded-lg border border-line bg-black">
            <img src={`data:image/jpeg;base64,${verification.previewJpeg}`} alt="Stream preview"
              onLoad={event => event.currentTarget.scrollIntoView({ block: 'nearest' })}
              className="block h-auto max-h-[42dvh] w-auto max-w-full object-contain
                lg:max-h-[clamp(11rem,calc(100dvh-31rem),56dvh)]" />
          </div>
        </>
      ) : (
        <div aria-hidden className="grid aspect-video max-h-[42dvh] place-items-center rounded-lg border border-line bg-canvas text-muted
          lg:max-h-[clamp(11rem,calc(100dvh-31rem),56dvh)]">
          <Image className="size-5" />
        </div>
      )}
    </section>
  )
}

/** 编辑视频源属性，连接验证不受这些字段的影响。 */
function SourceFields({ draft, locked, setField }: {
  draft: ConnectionDraft
  locked: boolean
  setField: ReturnType<typeof useProfileDraft>['setField']
}) {
  const pullModeId = useId()
  const enabledId = useId()
  return (
    <fieldset disabled={locked} className="grid min-w-0 gap-2 border-t border-line pt-3 lg:col-start-2 lg:row-start-2">
      <div className="grid gap-2 sm:max-lg:grid-cols-2">
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          Name
          <Input value={draft.name ?? ''} onChange={event => setField('name', event.target.value)} maxLength={120} required className="h-9" />
        </label>
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          Token
          <Input value={draft.token ?? ''} onChange={event => setField('token', event.target.value)} maxLength={64}
            autoComplete="off" spellCheck={false} autoCapitalize="none" required className="h-9" />
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
        <div className="grid w-full gap-1.5 text-sm font-medium min-[340px]:w-29">
          <label htmlFor={pullModeId}>Pull mode</label>
          <Select id={pullModeId} value={draft.pullMode}
            options={[{ value: 'on-demand', label: 'On demand' }, { value: 'always', label: 'Always on' }]}
            onValueChange={value => setField('pullMode', value as PullMode)} />
        </div>
        <label htmlFor={enabledId} className="flex h-9 items-center gap-2 text-sm font-medium">
          <Switch.Root id={enabledId} checked={draft.enabled} onCheckedChange={checked => setField('enabled', checked)} className="switch-track">
            <Switch.Thumb className="switch-thumb" />
          </Switch.Root>
          Enable
        </label>
      </div>
    </fieldset>
  )
}
