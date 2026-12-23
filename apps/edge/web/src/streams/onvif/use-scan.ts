import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { ApiError, api, messageOf } from '../../api'
import { withVerifiedPorts, type Scan, type ScanInput } from './model'

type ScanView =
  | { phase: 'idle' | 'starting' | 'cancelled'; scan?: undefined }
  | { phase: 'results'; scan: Scan }

interface Session {
  controller: AbortController
  verifiedPorts: Map<string, number[]>
  hiddenDevices: Set<string>
  id?: string
  timer?: number
}

/** 释放不再使用的资源。 */
function release(id: string) {
  return api.onvif.cancel(id).catch(() => {})
}

/** 过滤当前不应展示的扫描结果。 */
function visibleScan(session: Session, scan: Scan) {
  const devices = session.hiddenDevices.size
    ? scan.devices.filter(device => !session.hiddenDevices.has(device.id))
    : scan.devices
  return withVerifiedPorts({ ...scan, devices }, session.verifiedPorts)
}

/** 合并轮询结果并在运行期间安排下一次查询。 */
function useScanProgress(current: RefObject<Session | undefined>) {
  const [view, setView] = useState<ScanView>({ phase: 'idle' })
  const [pollError, setPollError] = useState('')
  const [error, setError] = useState('')
  const devices = useDeviceUpdates(current, setView)

  /** 切换到无扫描结果的阶段，清除上轮错误。 */
  function reset(phase: Exclude<ScanView['phase'], 'results'>, message = '') {
    setView({ phase })
    setPollError('')
    setError(message)
  }

  /** 更新当前扫描任务的状态。 */
  function update(session: Session, scan: Scan) {
    if (session.controller.signal.aborted) return
    setView({ phase: 'results', scan: visibleScan(session, scan) })
    if (scan.status === 'running') {
      session.timer = window.setTimeout(() => { void poll(session, scan.id) }, 500)
    }
  }

  /** 获取扫描进度并安排下一次查询。 */
  async function poll(session: Session, id: string) {
    const signal = session.controller.signal
    setPollError('')
    try {
      update(session, await api.onvif.status(id, signal))
    } catch (cause) {
      if (!signal.aborted) setPollError(messageOf(cause))
    }
  }

  /** 恢复中断的扫描进度查询。 */
  function retryPoll() {
    const session = current.current
    if (session?.id !== undefined) void poll(session, session.id)
  }

  return { view, error, pollError, retryPoll, reset, update, ...devices }
}

/** 记录本轮扫描中需要跨轮询保留的设备变更。 */
function useDeviceUpdates(current: RefObject<Session | undefined>, setView: Dispatch<SetStateAction<ScanView>>) {
  const markVerified = useCallback(/** 记录设备已经验证的端口。 */ (scanId: string, deviceId: string, ports: number[]) => {
    const session = current.current
    if (!session || session.id !== scanId) return
    // 预览之前发出的轮询请求仍可能返回旧的扫描状态。
    session.verifiedPorts.set(deviceId, ports)
    setView(/** 忽略其他扫描任务的迟到结果。 */ previous => previous.scan?.id === scanId
      ? { phase: 'results', scan: visibleScan(session, {
        ...previous.scan,
        devices: previous.scan.devices.map(device => device.id === deviceId ? { ...device, status: 'confirmed' } : device),
      }) }
      : previous)
  }, [current, setView])

  const hideDevice = useCallback(/** 从当前扫描结果隐藏设备。 */ (scanId: string, deviceId: string) => {
    const session = current.current
    if (!session || session.id !== scanId) return
    // 忽略迟到的扫描响应，避免已隐藏设备重新出现。
    session.hiddenDevices.add(deviceId)
    session.verifiedPorts.delete(deviceId)
    setView(/** 仅更新对应任务的可见设备。 */ previous => previous.scan?.id === scanId
      ? { phase: 'results', scan: visibleScan(session, previous.scan) }
      : previous)
  }, [current, setView])

  const hideUnsupportedDevice = useCallback(/** 识别并隐藏不受支持的设备。 */ (scanId: string, deviceId: string, cause: unknown) => {
    if (!(cause instanceof ApiError) || cause.code !== 'ONVIF_UNSUPPORTED') return false
    hideDevice(scanId, deviceId)
    return true
  }, [hideDevice])

  return { markVerified, hideDevice, hideUnsupportedDevice }
}

/** 管理扫描任务的创建、进度轮询和取消。 */
export function useScan() {
  const current = useRef<Session | undefined>(undefined)
  const { update, reset, ...progress } = useScanProgress(current)

  const dispose = useCallback(/** 终止当前扫描并释放远端任务。 */ () => {
    const session = current.current
    if (!session) return
    current.current = undefined
    session.controller.abort()
    window.clearTimeout(session.timer)
    if (session.id !== undefined) return release(session.id)
  }, [])

  useEffect(/** 离开页面时释放扫描资源。 */ () => () => { void dispose() }, [dispose])

  /** 回收旧扫描后创建新的设备扫描任务。 */
  async function start(input: ScanInput) {
    const previous = dispose()
    const session: Session = { controller: new AbortController(), verifiedPorts: new Map(), hiddenDevices: new Set() }
    current.current = session
    reset('starting')
    try {
      await previous
      if (session.controller.signal.aborted) return
      // 保留创建响应，确保请求期间关闭页面也能回收新会话。
      const scan = await api.onvif.start(input)
      if (session.controller.signal.aborted) {
        void release(scan.id)
        return
      }
      session.id = scan.id
      update(session, scan)
    } catch (cause) {
      if (session.controller.signal.aborted) return
      reset('idle', messageOf(cause))
    }
  }

  /** 取消扫描并释放任务资源。 */
  function cancel() {
    void dispose()
    reset('cancelled')
  }

  return { ...progress, start, cancel }
}
