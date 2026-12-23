import type { ComponentProps } from 'react'
import { Select as SelectPrimitive } from 'radix-ui'
import { Check, ChevronDown } from 'lucide-react'
import { cn } from './cn'

/** 渲染带统一焦点样式的输入框。 */
export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn('field-control h-10 w-full px-3 text-sm', className)} {...props} />
}

/** 渲染可选项并通知调用方更新选中值。 */
export function Select({ id, label, value, options, onValueChange, className }: {
  id?: string
  label?: string
  value: string
  options: Array<{ value: string; label: string }>
  onValueChange: (value: string) => void
  className?: string
}) {
  return (
    <SelectPrimitive.Root value={value} onValueChange={onValueChange}>
      <SelectPrimitive.Trigger id={id} aria-label={label} className={cn('field-control inline-flex h-9 cursor-pointer items-center justify-between gap-3 px-3 text-sm', className)}>
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon asChild><ChevronDown aria-hidden className="size-3.5 text-muted" /></SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content position="popper" sideOffset={5} className="z-[80] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md border border-line bg-surface text-sm shadow-md">
          <SelectPrimitive.Viewport className="p-1">
            {options.map(/** 渲染单个可选值。 */ option => (
              <SelectPrimitive.Item key={option.value} value={option.value} className="relative flex cursor-pointer items-center rounded py-2 pr-7 pl-2.5 outline-none data-[highlighted]:bg-subtle">
                <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                <SelectPrimitive.ItemIndicator className="absolute right-2 text-ink"><Check className="size-4" /></SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  )
}
