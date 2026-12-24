import { useEffect, useState } from 'react'
import { ApiError, messageOf } from '../lib/request.ts'
import { api, type PlaySession } from '../api'
import { Player } from './Player'

/** 申请临时Play会话并展示视频预览。 */
export default function Preview({ sourceId, onStop }: { sourceId: string; onStop: () => void }) {
  const [session, setSession] = useState<PlaySession>()
  const [error, setError] = useState('')
  useEffect(/** 申请预览会话并管理续期间隔。 */ () => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setInterval>
    api.play(sourceId, controller.signal).then(/** 忽略已Cancel的预览申请。 */ result => {
      if (controller.signal.aborted) return
      setSession(result)
      timer = setInterval(/** 定期延长当前预览会话。 */ () => {
        void api.keepalive(result.id).catch(/** 仅处理仍有效的续期失败。 */ cause => {
          if (controller.signal.aborted || !(cause instanceof ApiError) || cause.status >= 500) return
          clearInterval(timer)
          setError(messageOf(cause))
        })
      }, 30_000)
    }).catch(/** 忽略已Cancel的账号列表请求。 */ cause => { if (!controller.signal.aborted) setError(messageOf(cause)) })
    return /** 关闭预览时Cancel请求和续期。 */ () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [sourceId])

  if (error) return <p role="alert" className="text-sm text-danger">{error}</p>
  if (!session) return <p role="status" className="text-sm text-muted">Creating playback session…</p>
  return <Player playbackToken={session.playbackToken} hlsUrl={session.hlsUrl} onStop={onStop} />
}
