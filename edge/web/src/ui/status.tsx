import type { ReactNode } from 'react'
import { cn } from './cn'

const tones = {
  neutral: { badge: 'bg-soft text-muted-foreground', dot: 'bg-gray-400' },
  active: { badge: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300', dot: 'bg-emerald-500' },
  warning: { badge: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300', dot: 'bg-amber-500' },
  bad: { badge: 'border-red-500/25 bg-red-500/10 text-red-700 dark:text-red-300', dot: 'bg-red-500' },
}

/** 按状态展示标记和文本。 */
export function StatusMark({ children, tone = 'neutral' }: { children: ReactNode; tone?: keyof typeof tones }) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap', tones[tone].badge)}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', tones[tone].dot)} />
      {children}
    </span>
  )
}
