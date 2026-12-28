import { Cable, Circle, CirclePause, CirclePlay, Ellipsis, Link2, Pencil, Play, Square, Trash2 } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { IconButton } from '../ui/icon-button'
import type { StreamRow } from './model'

export type RowAction = 'preview' | 'record' | 'stop-recording' | 'copy-rtsp' | 'edit' | 'toggle' | 'probe' | 'copy' | 'delete' | 'distribution' | 'history'

const itemClass = 'flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-subtle data-[disabled]:pointer-events-none data-[disabled]:opacity-45 [&>svg]:size-4 [&>svg]:shrink-0'

/** 按视频源状态提供可用的行操作。 */
export function StreamRowActions({ stream, busy, onAction }: {
  stream: StreamRow
  busy: boolean
  onAction: (action: RowAction, stream: StreamRow) => void
}) {
  const manualRecording = Boolean(stream.manualRecordingId)
  return (
    <div className="flex items-center justify-end">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <IconButton label="More actions"><Ellipsis /></IconButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={5} className="z-30 min-w-40 rounded-lg border border-line bg-surface p-1 shadow-md">
            <DropdownMenu.Item className={itemClass} disabled={!stream.playable}
              onSelect={() => onAction('preview', stream)}><Play />Preview</DropdownMenu.Item>
            {manualRecording
              ? <DropdownMenu.Item className={itemClass} disabled={busy}
                  onSelect={() => onAction('stop-recording', stream)}><Square />Stop recording</DropdownMenu.Item>
              : <DropdownMenu.Item className={itemClass} disabled={!stream.enabled || busy}
                  onSelect={() => onAction('record', stream)}><Circle />Start recording</DropdownMenu.Item>}
            <DropdownMenu.Item className={itemClass} disabled={busy} onSelect={() => onAction('edit', stream)}><Pencil />Edit</DropdownMenu.Item>
            <DropdownMenu.Item className={itemClass} disabled={busy} onSelect={() => onAction('toggle', stream)}>
              {stream.enabled ? <><CirclePause />Disable</> : <><CirclePlay />Enable</>}
            </DropdownMenu.Item>
            <DropdownMenu.Item className={itemClass} onSelect={() => onAction('probe', stream)}><Cable />Test connection</DropdownMenu.Item>
            <DropdownMenu.Item className={itemClass} onSelect={() => onAction('copy', stream)}><Link2 />Copy playback URL</DropdownMenu.Item>
            <DropdownMenu.Separator className="my-1 h-px bg-line" />
            <DropdownMenu.Item className={itemClass + ' text-danger data-[highlighted]:bg-danger-surface'} disabled={busy} onSelect={() => onAction('delete', stream)}><Trash2 />Delete</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  )
}
