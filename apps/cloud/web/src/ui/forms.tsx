import type { ComponentProps } from 'react'
import { cn } from './cn'

/** 渲染带统一焦点样式的输入框。 */
export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn('field-control h-10 w-full px-3 text-sm', className)} {...props} />
}
