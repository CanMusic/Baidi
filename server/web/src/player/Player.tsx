import { useEffect, useRef, useState } from 'react'
import { Maximize, Play, Square, Volume2, VolumeX } from 'lucide-react'
import Hls from 'hls.js'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { cn } from '../ui/cn'
import { playHls } from './playback'
import { playerId } from './session'

interface Props {
  hlsUrl: string
  playbackToken: string
  autoplay?: boolean
  onStop?: () => void
}

/** 渲染视频画面、Play状态和控制栏。 */
export function Player({ hlsUrl, playbackToken, autoplay = true, onStop }: Props) {
  const [player] = useState(playerId)
  const [muted, setMuted] = useState(true)
  const [active, setActive] = useState(autoplay)
  const [status, setStatus] = useState('Stopped')
  const container = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)

  useEffect(/** 根据Play开关建立或释放媒体连接。 */ () => {
    if (active && video.current) return playHls(Hls, video.current, { hlsUrl, playbackToken, player }, setStatus)
  }, [active, hlsUrl, playbackToken, player])

  /** 切换Play器的Fullscreen状态。 */
  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await container.current?.requestFullscreen()
    } catch {
      setStatus('Fullscreen is unavailable on this page')
    }
  }

  /** 停止当前Play任务并释放占用。 */
  function stop() {
    setActive(false)
    setStatus('Stopped')
    onStop?.()
  }

  return <div ref={container} className={cn('flex w-full flex-col overflow-hidden bg-slate-950 text-white', onStop ? 'aspect-video rounded-lg' : 'h-dvh')}>
    <div className="relative flex min-h-0 flex-1 items-center justify-center bg-black">
      <video ref={video} muted={muted} playsInline disableRemotePlayback className="absolute inset-0 size-full object-contain" aria-label="视频画面" />
      {(!active || status === 'Click to play') && <Button aria-label="Play" size="icon" className="z-10 size-12 rounded-full"
        onClick={() => active ? void video.current?.play() : setActive(true)}><Play /></Button>}
    </div>
    <div className="flex items-center gap-1 p-2">
      <IconButton className="text-white" label="停止" disabled={!active} onClick={stop}><Square /></IconButton>
      <IconButton className="text-white" label={muted ? 'CancelMute' : 'Mute'} onClick={() => setMuted(!muted)}>
        {muted ? <VolumeX /> : <Volume2 />}
      </IconButton>
      <span role="status" className="mr-auto ml-2 text-xs text-slate-200">{status}</span>
      <IconButton className="text-white" label="Fullscreen" onClick={() => void fullscreen()}><Maximize /></IconButton>
    </div>
  </div>
}
