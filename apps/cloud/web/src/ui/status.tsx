import type { ReactNode } from 'react'
import { cn } from './cn'

const tones = {
  neutral: { badge: 'border-line text-muted', dot: 'bg-zinc-400' },
  active: { badge: 'border-success-line bg-success-surface text-success', dot: 'bg-success' },
  bad: { badge: 'border-danger-line bg-danger-surface text-danger', dot: 'bg-danger' },
}

/** 按状态展示标记和文本。 */
export function StatusMark({ children, tone = 'neutral' }: { children: ReactNode; tone?: keyof typeof tones }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap', tones[tone].badge)}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', tones[tone].dot)} />
      {children}
    </span>
  )
}
