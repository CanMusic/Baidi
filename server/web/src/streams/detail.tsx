import { useEffect, useState } from 'react'
import { useParams } from 'react-router'
import { Maximize, Play, Square } from 'lucide-react'
import { api, type PlaySession, type Stream } from '../api'
import { Button } from '../ui/button'
import { PageHeader } from '../ui/data-table'
import { StatusMark } from '../ui/status'
import { Player } from '../player/Player'

/** 展示单个 Stream 的实时Play和录像入口。 */
export function MediaDetailPage() {
  const { id = '' } = useParams()
  const [stream, setStream] = useState<Stream>()
  const [session, setSession] = useState<PlaySession>()
  const [error, setError] = useState('')
  useEffect(/** 进入详情页时加载视频源。 */ () => { let active = true; void api.streams().then(/** 只在组件仍挂载时应用匹配结果。 */ result => { if (active) setStream(result.items.find(item => item.id === id)) }).catch(() => setError('Unable to load Stream')); return () => { active = false } }, [id])
  /** 创建当前视频源的直播会话。 */
  async function start() { setError(''); try { setSession(await api.play(id)) } catch { setError('Unable to start live playback') } }
  /** 清空播放器会话。 */
  function stop() { setSession(undefined) }
  return <>
    <PageHeader title={stream?.name ?? 'Stream Detail'} back={{ to: '/', label: 'Streams' }} />
    <div className="page-gutter pb-10">
      {error && <p role="alert" className="mb-4 text-sm text-danger">{error}</p>}
      <section className="grid gap-6 rounded-2xl border bg-card p-4 shadow-sm sm:p-6">
        <div className="flex flex-wrap items-center gap-3"><StatusMark tone={stream?.connected ? 'active' : 'neutral'}>{stream?.connected ? 'Online' : 'Offline'}</StatusMark><span className="text-sm text-muted">{stream?.nodeName}</span><span className="ml-auto font-mono text-xs text-muted">{stream?.id}</span></div>
        <div className="grid aspect-video place-items-center overflow-hidden rounded-xl bg-black">
          {session ? <Player playbackToken={session.playbackToken} hlsUrl={session.hlsUrl} onStop={stop} /> : <div className="grid justify-items-center gap-3 text-white"><p>No live connection</p><Button onClick={() => void start()} disabled={!stream?.available}><Play />Play live</Button></div>}
        </div>
        <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={session ? stop : () => void start()}>{session ? <><Square />Stop</> : <><Play />Play</>}</Button><Button variant="outline" disabled={!session} onClick={() => document.querySelector('video')?.requestFullscreen()}><Maximize />Fullscreen</Button></div>
      </section>
      <section className="mt-6 rounded-2xl border bg-card p-6 shadow-sm"><h2 className="text-lg font-semibold">Playback</h2><p className="mt-2 text-sm text-muted">Recording playback will use the Edge recording API.</p><div className="mt-8 grid place-items-center rounded-xl border border-dashed py-16 text-sm text-muted">No recordings</div></section>
    </div>
  </>
}
