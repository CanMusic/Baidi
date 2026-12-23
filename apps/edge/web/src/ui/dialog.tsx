import { Dialog } from 'radix-ui'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { cn } from './cn'
import { Button } from './button'

/** 管理弹窗内容、关闭事件和焦点。 */
export function Modal({ title, children, onClose, onCloseAutoFocus, wide = false, className }: {
  title: string; children: ReactNode; onClose: () => void; onCloseAutoFocus?: (event: Event) => void; wide?: boolean; className?: string
}) {
  return (
    <Dialog.Root open onOpenChange={/** 弹窗关闭时通知外层。 */ open => { if (!open) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay fixed inset-0 z-40 bg-black/55" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn('modal-content fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-xl border border-line bg-surface shadow-lg outline-none', wide ? 'max-w-4xl' : 'max-w-lg', className)}
        >
          <div className="flex min-h-16 items-center border-b border-line py-4 pr-14 pl-6">
            <Dialog.Title className="min-w-0 truncate text-lg font-semibold tracking-tight">{title}</Dialog.Title>
          </div>
          {children}
          <Dialog.Close asChild><Button aria-label="关闭" variant="ghost" size="icon" className="absolute top-4 right-4"><X /></Button></Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
