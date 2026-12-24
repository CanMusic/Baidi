import type { LucideIcon } from 'lucide-react'

/** 显示空列表的标题及下一步操作提示。 */
export function EmptyState({ icon: Icon, title, description }: { icon: LucideIcon; title: string; description?: string }) {
  return (
    <div role="status" className="grid justify-items-center gap-2 px-4 py-12 text-center">
      <span className="grid size-10 place-items-center rounded-lg border bg-soft text-muted"><Icon aria-hidden className="size-5" /></span>
      <span className="font-medium">{title}</span>
      {description && <span className="max-w-sm text-sm text-muted">{description}</span>}
    </div>
  )
}
