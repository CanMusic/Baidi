import type { ComponentProps } from 'react'
import { Slot } from 'radix-ui'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from './cn'

const variants = cva('inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md text-sm font-medium leading-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 [&_svg]:size-4 [&_svg]:shrink-0', {
  variants: {
    variant: {
      default: 'bg-primary text-primary-ink shadow-xs hover:bg-primary/80',
      outline: 'border border-line bg-surface text-ink shadow-xs hover:bg-subtle',
      ghost: 'text-muted hover:bg-subtle hover:text-ink',
      destructive: 'bg-danger-solid text-white shadow-xs hover:bg-danger-solid/90',
    },
    size: {
      default: 'h-9 px-3.5',
      sm: 'h-8 px-2.5',
      icon: 'size-8',
    },
  },
  defaultVariants: { variant: 'default', size: 'default' },
})

/** 根据操作类型和尺寸渲染按钮。 */
export function Button({ className, variant, size, asChild, type = 'button', ...props }: ComponentProps<'button'> & VariantProps<typeof variants> & { asChild?: boolean }) {
  const Element = asChild ? Slot.Root : 'button'
  return <Element {...(!asChild ? { type } : {})} className={cn(variants({ variant, size }), className)} {...props} />
}
