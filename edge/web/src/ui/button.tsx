import type { ComponentProps } from 'react'
import { Slot } from 'radix-ui'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from './cn'

const variants = cva('button cursor-pointer [&_svg]:size-4 [&_svg]:shrink-0', {
  variants: {
    variant: {
      default: 'bg-primary text-primary-foreground hover:bg-primary/90',
      outline: 'border border-line bg-background hover:bg-accent',
      ghost: 'hover:bg-accent',
      destructive: 'bg-danger-solid text-white shadow-xs hover:bg-danger-solid/90',
    },
    size: {
      default: 'h-9 px-3',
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
