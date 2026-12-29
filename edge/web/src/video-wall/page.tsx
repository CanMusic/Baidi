import { useCallback, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Maximize, PanelLeftClose, PanelLeftOpen, Search, Square, Video, Volume2, VolumeX } from 'lucide-react'
import { api } from '../api'
import { usePolledQuery } from '../hooks/use-polled-query'
import { Player } from '../player/Player'
import type { StreamRow } from '../streams/model'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { Input } from '../ui/forms'
import { cn } from '../ui/cn'

type Layout = 1 | 4 | 9
type Source = Pick<StreamRow, 'token' | 'name' | 'cameraState'>

/** 临时视频墙。未显示的窗口不持有播放器。 */
export function VideoWallPage() {
  const [layout, setLayout] = useState<Layout>(9)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [collapsed, setCollapsed] = useState(false)
  const [slots, setSlots] = useState<(Source | undefined)[]>(() => Array(9).fill(undefined))
  const [audio, setAudio] = useState<number>()
  const [zoom, setZoom] = useState<number>()
  const [screenError, setScreenError] = useState(false)
  const wall = useRef<HTMLDivElement>(null)
  const load = useCallback((signal: AbortSignal) => api.list(query.trim(), page, 20, signal, { enabled: 'true' }), [page, query])
  const { data, error } = usePolledQuery(load)
  const items = data?.items ?? []
  const indices = zoom === undefined ? Array.from({ length: layout }, (_, index) => index) : [zoom]
  const columns = indices.length === 1 ? 'grid-cols-1' : indices.length === 4 ? 'grid-cols-2' : 'grid-cols-3'

  /** 将来源放入指定窗口，切换来源时恢复静音。 */
  function assign(source: Source | undefined, index: number) {
    setSlots(current => current.map((value, position) => position === index ? source : value))
    setAudio(current => current === index ? undefined : current)
  }

  /** 将双击的来源放入首个空闲窗口。 */
  function add(source: Source) {
    const index = indices.find(index => !slots[index])
    if (index !== undefined) assign(source, index)
  }

  /** 互换窗口，发声窗口保留在显示位置。 */
  function swap(from: number, to: number) {
    if (!Number.isInteger(from) || from < 0 || from >= layout) return
    setSlots(current => current.map((item, index) => index === from ? current[to] : index === to ? current[from] : item))
    setAudio(undefined)
  }

  /** 切换分屏并清除已隐藏窗口的声音。 */
  function changeLayout(next: Layout) {
    setLayout(next)
    setZoom(undefined)
    setAudio(current => current !== undefined && current < next ? current : undefined)
  }

  /** 切换整面视频墙的全屏状态。 */
  async function fullscreen() {
    try {
      setScreenError(false)
      if (document.fullscreenElement) await document.exitFullscreen()
      else await wall.current?.requestFullscreen()
    } catch { setScreenError(true) }
  }

  return <>
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Video wall</h1>
      <div className="flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-1">
        <IconButton label={collapsed ? 'Show streams' : 'Hide streams'} onClick={() => setCollapsed(value => !value)}>
          {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </IconButton>
        {([1, 4, 9] as const).map(/** 生成三种分屏切换按钮。 */ value => <Button key={value} size="sm" variant="ghost" aria-pressed={layout === value}
          className={cn(layout === value && 'bg-selection')} onClick={() => changeLayout(value)}>{Math.sqrt(value)} × {Math.sqrt(value)}</Button>)}
        <IconButton label="Stop all" onClick={/** 清空所有窗口和发声状态。 */ () => { setSlots(Array(9).fill(undefined)); setAudio(undefined); setZoom(undefined) }}><Square /></IconButton>
        <IconButton label="Full screen" onClick={() => void fullscreen()}><Maximize /></IconButton>
      </div>
    </div>
    {screenError && <p role="alert" className="mb-2 text-sm text-danger">Full screen is unavailable.</p>}
    <div className={cn('grid gap-4', !collapsed && 'lg:grid-cols-[16rem_minmax(0,1fr)]')}>
      {!collapsed && <aside className="rounded-xl border border-line bg-surface p-3">
        <label className="relative block"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted" />
          <Input aria-label="Search streams" className="pl-8" value={query} onChange={/** 更改搜索条件时返回第一页。 */ event => { setQuery(event.target.value); setPage(1) }} />
        </label>
        {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
        <div className="mt-3 max-h-[65vh] space-y-1 overflow-auto">
          {items.map(/** 将可用视频源列为拖放项。 */ source => <button key={source.token} type="button" draggable
            onDragStart={event => event.dataTransfer.setData('application/x-baidi-source', source.token)} onDoubleClick={() => add(source)}
            onKeyDown={/** 允许键盘添加视频源。 */ event => { if (event.key === 'Enter') add(source) }}
            className={cn('flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm outline-ring hover:bg-soft',
              source.cameraState === 'offline' && 'text-muted')}>
            <Video className="size-4 shrink-0" /><span className="min-w-0 truncate">{source.name}</span>
          </button>)}
          {data && !items.length && <p className="px-2 py-3 text-sm text-muted">No matching streams</p>}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-muted">
          <IconButton label="Previous stream page" disabled={page === 1} onClick={() => setPage(value => value - 1)}><ChevronLeft /></IconButton>
          <span>{page} / {Math.max(1, Math.ceil((data?.total ?? 0) / 20))}</span>
          <IconButton label="Next stream page" disabled={!data || page * 20 >= data.total} onClick={() => setPage(value => value + 1)}><ChevronRight /></IconButton>
        </div>
      </aside>}
      <div ref={wall} aria-label="Video wall" className={cn('grid min-w-0 gap-1 rounded-xl bg-black p-1 fullscreen:h-full', columns)}>
        {indices.map(/** 仅挂载当前可见的播放窗口。 */ index => <WallSlot key={index} source={slots[index]} index={index} audio={audio === index}
          onZoom={/** 切换放大状态并关闭隐藏窗口的声音。 */ () => { setZoom(value => value === index ? undefined : index); setAudio(value => value === index ? value : undefined) }}
          onDrop={/** 将列表中的源放入指定窗口。 */ token => { const source = items.find(item => item.token === token); if (source) assign(source, index) }}
          onSwap={swap} onAudio={() => setAudioSlot(index)} onClear={() => assign(undefined, index)} />)}
      </div>
    </div>
  </>

  /** 同一时刻只允许一个可见窗口发声。 */
  function setAudioSlot(index: number) { setAudio(current => current === index ? undefined : index) }
}

/** 显示一个独立的媒体窗口，拖放可更换来源或交换位置。 */
function WallSlot({ source, index, audio, onDrop, onSwap, onAudio, onClear, onZoom }: {
  source?: Source; index: number; audio: boolean; onDrop: (token: string) => void; onSwap: (from: number, to: number) => void
  onAudio: () => void; onClear: () => void; onZoom: () => void
}) {
  return <div aria-label={'Window ' + (index + 1)} draggable={Boolean(source)}
    onDragStart={event => event.dataTransfer.setData('application/x-wall-slot', String(index))}
    onDragOver={event => event.preventDefault()} onDoubleClick={source ? onZoom : undefined} onDrop={/** 区分窗口互换和从列表拖入。 */ event => {
      event.preventDefault()
      const slot = event.dataTransfer.getData('application/x-wall-slot')
      if (slot !== '') onSwap(Number(slot), index)
      else {
        const token = event.dataTransfer.getData('application/x-baidi-source')
        if (token) onDrop(token)
      }
    }} className="relative aspect-video min-w-0 overflow-hidden rounded-md bg-slate-950">
    {source ? <Player key={source.token} token={source.token} autoplay muted={!audio} compact />
      : <div className="grid h-full place-items-center text-slate-600"><Video className="size-6" /></div>}
    {source && <div className="absolute inset-x-1 bottom-1 z-10 flex items-center justify-between rounded-md bg-black/70 px-1">
      <span className="truncate px-1 text-xs text-white">{source.name}</span>
      <span className="flex items-center"><IconButton label={audio ? 'Mute window' : 'Unmute window'} className="size-7 text-white" onClick={onAudio}>
        {audio ? <Volume2 /> : <VolumeX />}</IconButton>
        <IconButton label="Stop window" className="size-7 text-white" onClick={onClear}><Square /></IconButton></span>
    </div>}
  </div>
}
