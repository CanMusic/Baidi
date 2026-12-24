import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Check } from 'lucide-react'
import { api, messageOf } from '../../api'
import { Button } from '../../ui/button'
import { BusyIcon, CredentialFields, emptyCredentials, interactiveRowClass, profileDetails, rowClass } from './fields'
import { connectionDraft, primaryProfile, type Credentials, type Device, type Profile, type Verification } from './model'
import { ProfileSetup } from './setup'

interface DevicePanelProps {
  saving: boolean
  scanId: string
  device: Device
  initialRequiresAuth?: boolean
  onDeviceError: (scanId: string, deviceId: string, cause: unknown) => boolean
  onSaved: (token: string) => void
  onSavingChange: (pending: boolean) => void
  onVerified: (preview?: Verification) => void
}

/** 展示选中设备的连接和码流信息。 */
export function DevicePanel({ autoError, ...props }: DevicePanelProps & { autoError?: boolean }) {
  const { device, saving, onVerified, onSaved, onSavingChange, scanId } = props
  const supportsOnvif = device.status !== 'not-detected'
  const supportsRtsp = device.rtspPorts.length > 0
  const [method, setMethod] = useState<'onvif' | 'rtsp'>(supportsOnvif ? 'onvif' : 'rtsp')
  return (
    <>
      {autoError && <p role="alert" className="text-sm text-danger">Could not sign in or preview automatically. Load the device streams manually.</p>}
      {supportsOnvif && supportsRtsp && (
        <div role="group" aria-label="Stream source" className="flex w-fit max-w-full flex-wrap gap-1 rounded-lg border border-line bg-canvas p-1">
          <Button size="sm" variant={method === 'onvif' ? 'outline' : 'ghost'} aria-pressed={method === 'onvif'}
            disabled={saving} onClick={/** 切换设备连接方式。 */ () => {
              if (method === 'onvif') return
              onVerified(undefined)
              setMethod('onvif')
            }}>ONVIF stream</Button>
          <Button size="sm" variant={method === 'rtsp' ? 'outline' : 'ghost'} aria-pressed={method === 'rtsp'}
            disabled={saving} onClick={() => setMethod('rtsp')}>Enter RTSP URL</Button>
        </div>
      )}
      {method === 'onvif' ? (
        <OnvifProfiles {...props} />
      ) : (
        <ProfileSetup scanId={scanId} device={device} onSaved={onSaved} onSavingChange={onSavingChange} onVerified={onVerified} />
      )}
    </>
  )
}

/** 认证后尝试预览主码流。已取消或确认不支持的设备不再更新面板。 */
async function previewMain(scanId: string, deviceId: string, profileId: string, signal: AbortSignal,
  onDeviceError: DevicePanelProps['onDeviceError']) {
  try {
    const proof = await api.onvif.verify(scanId, {
      deviceId, profileId, transport: connectionDraft().connection.transport,
    }, signal)
    if (!signal.aborted) return { proof }
  } catch (cause) {
    if (!signal.aborted && !onDeviceError(scanId, deviceId, cause)) return { error: messageOf(cause) }
  }
}

/** 读取设备码流并选中未添加的主码流。切换设备时取消所有在途请求。 */
function useProfiles({ scanId, device, initialRequiresAuth, onDeviceError }: DevicePanelProps) {
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [selected, setSelected] = useState<string>()
  const [initialPreview, setInitialPreview] = useState<{ proof?: Verification; error?: string }>()
  const [requiresAuth, setRequiresAuth] = useState(initialRequiresAuth ?? device.status === 'auth-required')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | undefined>(undefined)

  const load = useCallback(/** 取消旧请求并重新加载媒体配置。 */ async (credentials?: Credentials, publish?: (proof: Verification) => void) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const signal = controller.signal
    setPending(true)
    setError('')
    try {
      const next = await api.onvif.profiles(scanId, { deviceId: device.id, credentials }, signal)
      if (signal.aborted) return
      const main = primaryProfile(next.profiles)
      if (publish && main && !main.addedToken) {
        // 仅在手动认证后自动取帧。取帧失败时保留码流列表，允许修改连接参数。
        const preview = await previewMain(scanId, device.id, main.id, signal, onDeviceError)
        if (signal.aborted || !preview) return
        setInitialPreview(preview)
        if (preview.proof) publish(preview.proof)
      }
      setRequiresAuth(next.requiresAuth)
      setProfiles(next.profiles)
      if (!next.requiresAuth) {
        setSelected(main && !main.addedToken ? main.id : undefined)
      }
    } catch (cause) {
      if (!signal.aborted && !onDeviceError(scanId, device.id, cause)) setError(messageOf(cause))
    } finally {
      if (!signal.aborted) setPending(false)
    }
  }, [device.id, onDeviceError, scanId])

  useEffect(/** 按认证要求加载配置并清理请求。 */ () => {
    if (!initialRequiresAuth) void load()
    return () => request.current?.abort()
  }, [initialRequiresAuth, load])

  /** 切换码流后不再复用主码流的截图和验证标识。 */
  function select(id: string) {
    setInitialPreview(undefined)
    setSelected(id)
  }

  return { profiles, selected, initialPreview, requiresAuth, pending, error, setError, load, select }
}

/** 按加载状态显示认证、重试或码流配置。 */
function OnvifProfiles(props: DevicePanelProps) {
  const { scanId, device, onDeviceError, onSaved, onSavingChange, onVerified, saving } = props
  const { profiles, selected, initialPreview, requiresAuth, pending, error, setError, load, select } = useProfiles(props)

  /** 清除旧预览，再用新的设备凭据读取并预览主码流。 */
  function authenticate(credentials: Credentials) {
    onVerified(undefined)
    void load(credentials, onVerified)
  }

  if (requiresAuth) return <AuthenticationForm pending={pending} error={error} onEdit={() => setError('')} onSubmit={authenticate} />
  if (pending) return <p role="status" className="flex items-center gap-2 text-sm text-muted"><BusyIcon />Loading streams…</p>
  if (error) return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="mr-auto text-sm text-danger">{error}</p>
      <Button variant="outline" onClick={() => { void load() }}>Try again</Button>
    </div>
  )
  if (!profiles.length) return <p className="rounded-lg border border-line p-4 text-center text-sm text-muted">No streams available</p>

  const mainId = primaryProfile(profiles)?.id
  return (
    <>
      <ProfileList profiles={profiles} mainId={mainId} selected={selected} saving={saving} onSelect={select} />
      {selected && (
        <ProfileSetup key={selected} scanId={scanId} device={device} profileId={selected} primary={selected === mainId}
          onSavingChange={onSavingChange} onVerified={onVerified} initialPreview={initialPreview} onSaved={onSaved} onDeviceError={onDeviceError} />
      )}
    </>
  )
}

/** 仅在需要认证时保留设备凭据。 */
function AuthenticationForm({ pending, error, onEdit, onSubmit }: {
  pending: boolean
  error: string
  onEdit: () => void
  onSubmit: (credentials: Credentials) => void
}) {
  const [credentials, setCredentials] = useState(emptyCredentials)

  /** 使用输入的凭据请求设备媒体配置。 */
  function authenticate(event: FormEvent) {
    event.preventDefault()
    const username = credentials.username.trim()
    if (!pending && username) {
      onSubmit({ username, password: credentials.password })
    }
  }

  return (
    <form onSubmit={authenticate} className="grid gap-3">
      <CredentialFields prefix="ONVIF" value={credentials} disabled={pending}
        onChange={/** 更新凭据后清除上次认证错误。 */ change => { setCredentials(current => ({ ...current, ...change })); onEdit() }} />
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={pending || !credentials.username.trim()}>
          {pending && <BusyIcon />}{pending ? 'Loading and previewing…' : 'Load and preview main stream'}
        </Button>
      </div>
    </form>
  )
}

/** 展示设备码流，已添加的码流仅显示对应的视频源标识。 */
function ProfileList({ profiles, mainId, selected, saving, onSelect }: {
  profiles: Profile[]
  mainId?: string
  selected?: string
  saving: boolean
  onSelect: (id: string) => void
}) {
  return (
    <ul aria-label="Available ONVIF streams" className="flex min-w-0 shrink-0 divide-x divide-line overflow-x-auto rounded-lg border border-line">
      {profiles.map(/** 显示码流详情与选择项。 */ profile => {
        const details = profileDetails(profile)
        const label = <span className="grid min-w-0 flex-1 gap-1">
          <strong title={profile.name ?? undefined} className="truncate text-sm font-medium">{profile.name ?? (profile.id === mainId ? 'Main stream' : 'Unnamed stream')}</strong>
          {details && <span className="font-mono text-xs text-muted">{details}</span>}
        </span>
        return (
          <li key={profile.id} className="flex min-w-36 max-w-60 flex-1 shrink-0">
            {profile.addedToken ? (
              <div className={rowClass}>
                {label}
                <span className="grid max-w-[45%] gap-1 text-right text-xs text-muted">
                  <span>Added</span>
                  <span title={profile.addedToken} className="truncate font-mono">{profile.addedToken}</span>
                </span>
              </div>
            ) : (
              <button type="button" disabled={saving} aria-pressed={selected === profile.id}
                className={`${rowClass} ${interactiveRowClass} disabled:opacity-60`} onClick={/** 切换当前码流。 */ () => {
                  if (profile.id !== selected) onSelect(profile.id)
                }}>
                {label}
                {selected === profile.id && <Check aria-hidden className="size-4 shrink-0 text-accent" />}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
