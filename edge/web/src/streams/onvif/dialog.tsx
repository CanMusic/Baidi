import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { ChevronRight } from 'lucide-react'
import { Button } from '../../ui/button'
import { Modal } from '../../ui/dialog'
import { StatusMark } from '../../ui/status'
import { BusyIcon, interactiveRowClass, rowClass } from './fields'
import type { Device, Scan, Verification } from './model'
import { DevicePanel } from './profiles'
import { ScanToolbar } from './scan-toolbar'
import { ProfileSetup } from './setup'
import { useAutoPreview, type PreviewState } from './use-auto-preview'
import { useScan } from './use-scan'

type Devices = ReturnType<typeof useDeviceSelection>
type SelectedDevice = NonNullable<Devices['selected']>

/** 协调设备扫描、选择、验证和保存。 */
export function DiscoveryDialog({ onClose, onSaved, onCloseAutoFocus }: {
  onClose: () => void
  onSaved: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const scan = useScan()
  const result = scan.view.scan
  const { saving, selected, savedToken, list, reset } = useDeviceSelection(scan, onSaved)
  const selectedButton = useRef<HTMLButtonElement>(null)

  return (
    <Modal title="Discover devices" onClose={/** 保存期间保留对话框。 */ () => { if (!saving) onClose() }} onCloseAutoFocus={onCloseAutoFocus}
      className={`flex max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] flex-col overflow-hidden
        [&>div:first-child]:min-h-14 [&>div:first-child]:shrink-0 [&>div:first-child]:py-3
        ${result ? 'h-[calc(100dvh-1rem)] max-w-480' : 'max-w-5xl'}`}>
      <ScanToolbar scan={scan} saving={saving} savedToken={savedToken} onReset={reset}
        onBack={selected ? () => selectedButton.current?.focus() : undefined} />
      {result && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain md:grid md:grid-cols-[clamp(12rem,21vw,20rem)_minmax(0,1fr)] md:overflow-hidden">
          <DeviceList result={result} list={list} selectedButton={selectedButton} />
          <DeviceSection selected={selected} hasDevices={result.devices.length > 0} />
        </div>
      )}
    </Modal>
  )
}

/** 缓存本轮设备的自动及手动预览，并将验证过的端口合并到扫描结果。 */
function useDevicePreviews(scan: ReturnType<typeof useScan>) {
  const [previews, setPreviews] = useState<Record<string, Verification>>({})
  const { markVerified, hideUnsupportedDevice } = scan
  const updatePreview = useCallback(/** 根据验证结果更新预览和端口。 */ (scanId: string, deviceId: string, proof?: Verification) => {
    if (proof) markVerified(scanId, deviceId, proof.verifiedRtspPorts)
    setPreviews(/** 新增或移除指定设备的预览凭据。 */ previous => {
      if (proof) return { ...previous, [deviceId]: proof }
      if (!previous[deviceId]) return previous
      const next = { ...previous }
      delete next[deviceId]
      return next
    })
  }, [markVerified])
  const { states: autoStates, reset: resetAutoPreview } = useAutoPreview(scan.view.scan, updatePreview, hideUnsupportedDevice)

  /** 清空截图并终止旧任务的在途请求。 */
  function clearPreviews() {
    setPreviews({})
    resetAutoPreview()
  }

  return { previews, autoStates, updatePreview, clearPreviews }
}

/** 同步设备列表和配置面板的选中状态，保存后移除对应的设备。 */
function useDeviceSelection(scan: ReturnType<typeof useScan>, refreshSources: () => void) {
  const { previews, autoStates, updatePreview, clearPreviews } = useDevicePreviews(scan)
  const [choice, setChoice] = useState<{ id: string; retained?: Verification }>()
  const [saving, setSaving] = useState(false)
  const [savedToken, setSavedToken] = useState('')
  const result = scan.view.scan
  const device = result?.devices.find(item => item.id === choice?.id)

  /** 用户主动选择设备时固定当时的预览，后续取帧不覆盖编辑中的草稿。 */
  function selectDevice(id: string) {
    setChoice({ id, retained: previews[id] })
  }

  /** 重扫或取消时清除上一轮的选择、预览和保存提示。 */
  function reset() {
    setChoice(undefined)
    clearPreviews()
    setSavedToken('')
  }

  const list = { selectedId: choice?.id, previews, autoStates, saving, selectDevice }
  const selected = result && device && {
    scanId: result.id, device, saving, onSavingChange: setSaving, onDeviceError: scan.hideUnsupportedDevice,
    status: autoStates[device.id], preview: previews[device.id], retained: choice?.retained,
    /** 放弃保留的截图，重新读取设备码流。 */
    onReselect() {
      updatePreview(result.id, device.id)
      setChoice({ id: device.id })
    },
    /** 将当前设备的预览同步到列表。 */
    onVerified: (proof?: Verification) => updatePreview(result.id, device.id, proof),
    /** 保存成功后清除当前设备，刷新外部视频源列表。 */
    onSaved(token: string) {
      scan.hideDevice(result.id, device.id)
      updatePreview(result.id, device.id)
      setChoice(undefined)
      setSavedToken(token)
      refreshSources()
    },
  }
  return { list, selected, saving, savedToken, reset }
}

/** 展示扫描结果和已验证设备的快捷添加入口。 */
function DeviceList({ result, list, selectedButton }: {
  result: Scan
  list: Devices['list']
  selectedButton: RefObject<HTMLButtonElement | null>
}) {
  const { selectedId, previews, autoStates, saving, selectDevice } = list
  return (
    <aside aria-label="Device list" className="max-h-48 min-h-0 overflow-y-auto p-3 md:max-h-none md:overscroll-contain md:border-r md:border-line">
      {result.devices.length > 0 ? (
        <ul aria-label="Discovered devices" className="divide-y divide-line overflow-hidden rounded-lg border border-line">
          {result.devices.map(/** 展示设备摘要和预览状态。 */ device => {
            const preview = previews[device.id]
            return <li key={device.id}>
              <button ref={device.id === selectedId ? selectedButton : undefined} type="button" aria-pressed={device.id === selectedId}
                className={`${rowClass} ${interactiveRowClass} flex-col items-stretch gap-2 disabled:opacity-60`} disabled={saving}
                onClick={/** 选择当前设备并清理旧编辑状态。 */ () => {
                  if (selectedId !== device.id) selectDevice(device.id)
                }}>
                <span className="flex items-center gap-2">
                  <DeviceSummary device={device} autoStatus={autoStates[device.id]} />
                  <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />
                </span>
                {preview && <img src={`data:image/jpeg;base64,${preview.previewJpeg}`} alt=""
                  className="aspect-video w-full rounded border border-line bg-black object-contain" />}
              </button>
              {preview && <div className="grid gap-1.5 border-t border-line px-3 py-2">
                <span className="font-mono text-xs text-muted break-all">{preview.rtspAddress}</span>
                <Button size="sm" variant="outline" disabled={saving} className="w-fit"
                  aria-label={`Add ${device.name || device.host}`} onClick={() => selectDevice(device.id)}>Add</Button>
              </div>}
            </li>
          })}
        </ul>
      ) : result.status !== 'running' && (
        <p className="rounded-lg border border-line py-5 text-center text-sm text-muted">No devices found</p>
      )}
    </aside>
  )
}

/** 切换设备或预览时重置滚动位置，小屏幕上将焦点移到配置标题。 */
function DeviceSection({ selected, hasDevices }: { selected?: SelectedDevice; hasDevices: boolean }) {
  const selectedId = selected?.device.id
  const heading = useRef<HTMLHeadingElement>(null)
  const panel = useRef<HTMLElement>(null)

  useEffect(/** 移动端切换焦点时避免浏览器自动滚动两次。 */ () => {
    if (!selectedId) return
    if (panel.current) panel.current.scrollTop = 0
    if (!window.matchMedia('(min-width: 48rem)').matches) {
      heading.current?.focus({ preventScroll: true })
      heading.current?.scrollIntoView({ block: 'start' })
    }
  }, [selectedId, selected?.retained?.verificationId])

  return (
    <section ref={panel} aria-label="Device configuration" className="min-h-0 min-w-0 border-t border-line p-3 sm:p-4 lg:p-5 md:overflow-y-auto md:overscroll-contain md:border-t-0">
      {selected ? (
        <div className="grid gap-4">
          <div className="min-w-0">
            <h2 ref={heading} tabIndex={-1} className="scroll-mt-3 text-base font-semibold break-words outline-none">
              {selected.device.name || selected.device.host}
            </h2>
            {selected.device.name && <p className="font-mono text-xs text-muted">{selected.device.host}</p>}
          </div>
          <DeviceSetup {...selected} />
        </div>
      ) : hasDevices && (
        <p className="py-5 text-center text-sm text-muted">Select a device to configure it.</p>
      )}
    </section>
  )
}

/** 优先使用用户保留的预览，其次使用自动预览，未取到画面时提供手动配置。 */
function DeviceSetup({ retained, preview, status, onReselect, saving, onDeviceError, ...props }: SelectedDevice) {
  if (retained) return (
    <>
      <Button variant="outline" size="sm" className="w-fit" disabled={saving} onClick={onReselect}>Choose another stream</Button>
      <ProfileSetup key={retained.verificationId} {...props} retained={retained} />
    </>
  )
  if (status === 'pending') return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted"><BusyIcon />Trying the default credentials and previewing the main stream…</p>
  )
  if (status === 'ready' && preview) {
    return <ProfileSetup key={preview.verificationId} {...props} retained={preview} />
  }
  return (
    <DevicePanel key={props.scanId + ':' + props.device.id} {...props} saving={saving} initialRequiresAuth={status === 'auth-required'}
      autoError={status === 'error'} onDeviceError={onDeviceError} />
  )
}

/** 显示设备地址和识别结果。 */
function DeviceSummary({ device, autoStatus }: { device: Device; autoStatus?: PreviewState }) {
  const verified = device.verifiedRtspPorts
  const scanned = device.rtspPorts.filter(port => !verified.includes(port))
  return (
    <span className="grid min-w-0 flex-1 gap-1.5">
      <span className="grid gap-1">
        {device.name && <strong className="text-sm font-medium break-words">{device.name}</strong>}
        <span className="font-mono text-xs text-muted">{device.host}</span>
      </span>
      <span className="flex flex-wrap gap-1">
        <StatusMark tone={device.status === 'confirmed' ? 'active' : 'neutral'}>
          {device.status === 'confirmed' ? 'Web service detected' : device.status === 'auth-required' ? 'ONVIF requires credentials' : 'ONVIF not detected'}
          {device.port !== null && <span className="font-mono">{device.port}</span>}
        </StatusMark>
        {verified.length > 0 && <StatusMark tone="active">RTSP preview verified <span className="font-mono">{verified.join(' / ')}</span></StatusMark>}
        {scanned.length > 0 && <StatusMark tone="active">RTSP service <span className="font-mono">{scanned.join(' / ')}</span></StatusMark>}
        {autoStatus === 'pending' && <StatusMark tone="neutral">Trying default credentials…</StatusMark>}
        {autoStatus === 'error' && <StatusMark tone="neutral">Automatic preview failed</StatusMark>}
        {!verified.length && !scanned.length && <StatusMark tone="neutral">RTSP not verified</StatusMark>}
      </span>
    </span>
  )
}
