import { useCallback, useDeferredValue, useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { api, messageOf } from '../api'
import { sessionLabels } from '../recordings/model'
import { usePendingRows } from '../ui/use-pending-rows'
import { copyRtspAddress } from './actions'
import { withManualRecording, withUpdatedStream, type StreamPage, type StreamRow } from './model'
import type { RowAction } from './row-actions'
import { useListStore } from './store'

export type StreamDialog = { action: 'create' | 'discover' }
  | { action: 'preview' | 'edit' | 'probe' | 'copy' | 'delete' | 'distribution' | 'history'; stream: StreamRow }

type UpdatePage = Dispatch<SetStateAction<StreamPage | undefined>>

/** 查询当前页。删除最后一条记录导致页码越界时，保留原列表直到新页返回。 */
export function useStreamList() {
  const { query, page, pageSize, filters, setPage } = useListStore()
  const deferredQuery = useDeferredValue(query)
  const [data, setData] = useState<StreamPage>()
  const [pending, setPending] = useState(true)
  const [error, setError] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const refresh = useCallback(/** 触发列表重新加载。 */ () => setRefreshKey(key => key + 1), [])
  useEffect(/** 随查询条件重新建立轮询，清理旧请求。 */ () => {
    const controller = new AbortController()
    let timer: number
    /** 按当前查询条件加载视频源列表。 */
    async function load() {
      try {
        const response = await api.list(deferredQuery.trim(), page, pageSize, controller.signal, filters)
        if (controller.signal.aborted) return
        const lastPage = Math.max(1, Math.ceil(response.total / pageSize))
        if (page > lastPage) setPage(lastPage)
        else setData(response)
        setError('')
      } catch (cause) {
        if (!controller.signal.aborted) setError(messageOf(cause))
      } finally {
        if (!controller.signal.aborted) {
          setPending(false)
          timer = window.setTimeout(load, 3000)
        }
      }
    }
    setPending(true)
    void load()
    return /** 取消请求和自动刷新。 */ () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [filters, deferredQuery, page, pageSize, refreshKey, setPage])

  const filtering = Boolean(query.trim() || filters.enabled || filters.state || filters.recordingState || filters.favorite || filters.cameraState)
  return { data, setData, error, pending, refresh, filtering, page, pageSize }
}

/** 提交启停或录像操作，立即把服务端结果合并到当前页。 */
async function updateStream(action: 'toggle' | 'record' | 'stop-recording', stream: StreamRow, setData: UpdatePage) {
  if (action === 'toggle') {
    const result = await api.update(stream.token, { enabled: !stream.enabled })
    setData(/** 使用最近一次轮询的连接状态。 */ current => withUpdatedStream(current, result))
    return result.enabled ? 'Stream enabled.' : 'Stream disabled.'
  }
  if (action === 'stop-recording') {
    if (!stream.manualRecordingId) return
    await api.stopRecording(stream.manualRecordingId)
    return 'Manual recording stopped.'
  }

  const session = await api.startRecording(stream.token)
  setData(/** 保留同时进行的滚动录像。 */ current => withManualRecording(current, stream.token, session))
  const status = session.status === 'recording' ? 'started'
    : session.status === 'starting' ? 'starting' : sessionLabels[session.status]
  return ['Manual recording ' + status, session.reason].filter(Boolean).join(' · ')
}

/** 控制弹窗和行操作，只有写操作需要锁定当前行。 */
export function useStreamActions(setData: UpdatePage, refresh: () => void, notify: (message: string) => void) {
  const [dialog, setDialog] = useState<StreamDialog>()
  const { pendingRows, runForRow } = usePendingRows()
  const setPage = useListStore(state => state.setPage)

  const onAction = useCallback(/** 区分复制、弹窗和需要刷新的写操作。 */ async (action: RowAction, stream: StreamRow) => {
    if (action === 'preview' && !stream.playable && !(stream.enabled && stream.cameraState === 'offline')) return
    if (action === 'copy-rtsp') {
      try {
        await copyRtspAddress(stream.rtspUrl)
        notify('RTSP URL copied.')
      } catch {
        notify('Could not copy the RTSP URL.')
      }
      return
    }
    if (action !== 'toggle' && action !== 'record' && action !== 'stop-recording') {
      setDialog({ action, stream })
      return
    }
    await runForRow(stream.token, /** 操作完成后重新查询录像和连接状态。 */ async () => {
      try {
        const message = await updateStream(action, stream, setData)
        if (message) notify(message)
        refresh()
      } catch (cause) {
        notify(messageOf(cause))
      }
    })
  }, [notify, refresh, runForRow, setData])

  const onFavorite = useCallback(/** 对当前行的收藏操作加锁。 */ async (stream: StreamRow) => {
    await runForRow(stream.token, /** 提交收藏状态并刷新排序。 */ async () => {
      try {
        await api.setFavorite(stream.token, !stream.favorite)
        setPage(1)
        notify(stream.favorite ? 'Removed from favorites.' : 'Added to favorites and pinned to the top.')
        refresh()
      } catch (cause) {
        notify(messageOf(cause))
      }
    })
  }, [notify, refresh, runForRow, setPage])

  return { dialog, setDialog, pendingRows, onAction, onFavorite }
}
