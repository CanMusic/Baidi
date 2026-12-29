import { useEffect, useRef, useState } from 'react'
import { Maximize, Pause, Play } from 'lucide-react'
import { api } from '../api'
import { Input, Select } from '../ui/forms'
import { IconButton } from '../ui/icon-button'

/** 播放录像文件，提供倍速、进度和全屏操作。 */
export function RecordingPlayer({ source, attempt, offset = 0, onEnded, onTime, fileId }: {
  source: string; attempt?: number; fileId?: string; offset?: number; onEnded?: () => void; onTime?: (seconds: number) => void
}) {
  const screen = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [speed, setSpeed] = useState('1')
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState(0)
  const [position, setPosition] = useState(0)
  const [error, setError] = useState('')
  useEffect(/** 回放期间定期续用文件，关闭时释放。 */ () => {
    if (!fileId) return
    let released = false
    let owner: string | undefined
    let timer: number | undefined
    /** 保存租用状态并续期。 */
    async function refresh() {
      if (!fileId) return
      try {
        const result = await api.holdRecording(fileId, owner)
        owner = result.owner
        if (released) void api.releaseRecording(owner).catch(() => {})
        else timer = window.setTimeout(refresh, 30_000)
      } catch {
        if (!released) timer = window.setTimeout(refresh, 5000)
      }
    }
    void refresh()
    return /** 退出播放时停止续期并释放占用。 */ () => {
      released = true
      clearTimeout(timer)
      if (owner) void api.releaseRecording(owner).catch(() => {})
    }
  }, [fileId])
  /** 在视频元数据就绪后应用时间轴偏移。 */
  function ready() {
    if (!video.current) return
    const { duration } = video.current
    setDuration(Number.isFinite(duration) ? duration : 0)
    video.current.currentTime = Math.min(offset, Number.isFinite(duration) ? duration : offset)
    video.current.playbackRate = Number(speed)
    setError('')
    void video.current.play().catch(() => {})
  }
  /** 使用浏览器的全屏能力。 */
  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (screen.current?.requestFullscreen) await screen.current.requestFullscreen()
      else (video.current as HTMLVideoElement & { webkitEnterFullscreen?: () => void })?.webkitEnterFullscreen?.()
    } catch {
      setError('Full screen is unavailable.')
    }
  }

  return <div ref={screen} className="overflow-hidden bg-black text-white">
    <video key={attempt ?? source} ref={video} playsInline preload="metadata" className="aspect-video max-h-[75dvh] w-full bg-black" src={source}
      onLoadedMetadata={ready} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={onEnded}
      onError={() => setError('The recording could not be played.')}
      onTimeUpdate={/** 同步文件进度和时间轴位置。 */ event => { setPosition(event.currentTarget.currentTime); onTime?.(event.currentTarget.currentTime) }} />
    <div className="flex flex-wrap items-center gap-2 border-t border-white/15 bg-slate-950 p-2">
      <IconButton label={playing ? 'Pause' : 'Play'} onClick={/** 切换播放状态并显示播放错误。 */ () => {
        if (video.current?.paused) void video.current.play().catch(() => setError('The recording could not be played.'))
        else video.current?.pause()
      }}>{playing ? <Pause /> : <Play />}</IconButton>
      <Input type="range" aria-label="Playback position" className="min-w-20 flex-1 cursor-pointer accent-cyan-400" min={0}
        max={duration || 1} step="any" value={position} disabled={!duration}
        onChange={/** 拖动文件进度时跳转至指定秒数。 */ event => { if (video.current) video.current.currentTime = Number(event.target.value) }} />
      <Select label="Playback speed" value={speed} options={['0.5', '1', '1.5', '2', '4'].map(value => ({ value, label: value + '×' }))}
        onValueChange={/** 同步播放速度选项和视频速率。 */ value => { setSpeed(value); if (video.current) video.current.playbackRate = Number(value) }} />
      <IconButton label="Full screen" onClick={() => void fullscreen()}><Maximize /></IconButton>
    </div>
    {error && <p role="alert" className="px-3 py-2 text-sm text-rose-300">{error}</p>}
  </div>
}
