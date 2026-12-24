import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import type { Scan, Verification } from './model'

export type PreviewState = 'pending' | 'ready' | 'auth-required' | 'none' | 'error'
type Verified = (scanId: string, deviceId: string, proof: Verification) => void
type Unsupported = (scanId: string, deviceId: string, cause: unknown) => boolean

interface Queue {
  scanId: string
  controller: AbortController
  seen: Set<string>
  waiting: string[]
  active: number
}

/** 同时预览至多两台设备，取消后丢弃迟到的结果。 */
function runPreviews(queue: Queue, onVerified: Verified, onUnsupported: Unsupported,
  record: (deviceId: string, state: PreviewState) => void) {
  const { scanId } = queue
  const signal = queue.controller.signal

  /** 区分预览成功、需认证、设备不支持和一般故障。 */
  async function preview(deviceId: string) {
    try {
      const { preview, requiresAuth } = await api.onvif.autoPreview(scanId, { deviceId }, signal)
      if (signal.aborted) return
      if (preview) {
        onVerified(scanId, deviceId, preview)
        record(deviceId, 'ready')
      } else {
        record(deviceId, requiresAuth ? 'auth-required' : 'none')
      }
    } catch (cause) {
      if (!signal.aborted && !onUnsupported(scanId, deviceId, cause)) record(deviceId, 'error')
    }
  }

  /** 补满两个并发名额。扫描取消后停止分配任务。 */
  function advance() {
    while (!signal.aborted && queue.active < 2) {
      const id = queue.waiting.shift()
      if (id === undefined) return
      queue.active++
      void preview(id).finally(/** 释放名额后继续处理等待中的设备。 */ () => {
        queue.active--
        advance()
      })
    }
  }
  advance()
}

/** 管理自动预览队列并在扫描变化时取消旧请求。 */
export function useAutoPreview(scan: Scan | undefined, onVerified: Verified, onUnsupported: Unsupported) {
  const queue = useRef<Queue | undefined>(undefined)
  const [states, setStates] = useState<Record<string, PreviewState>>({})
  const reset = useCallback(/** 取消旧队列并重置预览状态。 */ () => {
    queue.current?.controller.abort()
    queue.current = undefined
    setStates({})
  }, [])

  useEffect(/** 卸载时终止未完成的预览。 */ () => /** 清理队列并释放请求。 */ () => {
    queue.current?.controller.abort()
    queue.current = undefined
  }, [])

  useEffect(/** 按扫描进度补充待预览设备。 */ () => {
    if (!scan) {
      if (queue.current) reset()
      return
    }
    if (queue.current?.scanId !== scan.id) {
      reset()
      queue.current = { scanId: scan.id, controller: new AbortController(), seen: new Set(), waiting: [], active: 0 }
    }
    const session = queue.current
    const pending: Record<string, PreviewState> = {}
    for (const device of scan.devices) {
      if (device.status === 'not-detected' || session.seen.has(device.id)) continue
      session.seen.add(device.id)
      session.waiting.push(device.id)
      pending[device.id] = 'pending'
    }
    if (!Object.keys(pending).length) return
    setStates(previous => ({ ...previous, ...pending }))
    runPreviews(session, onVerified, onUnsupported, /** 记录设备的最终预览状态。 */ (id, state) => {
      setStates(previous => ({ ...previous, [id]: state }))
    })
  }, [scan, onUnsupported, onVerified, reset])

  return { states, reset }
}
