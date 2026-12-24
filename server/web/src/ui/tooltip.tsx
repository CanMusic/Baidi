import { Tooltip as TooltipPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from './cn'

export const TooltipProvider = TooltipPrimitive.Provider
export const Tooltip = TooltipPrimitive.Root
export const TooltipTrigger = TooltipPrimitive.Trigger

/** 定位提示内容并统一外观。 */
export function TooltipContent({ className, sideOffset = 7, ...props }: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        sideOffset={sideOffset}
        className={cn('z-[100] max-w-67 rounded-md bg-ink px-2.5 py-1.5 text-xs leading-relaxed text-surface shadow-lg', className)}
        {...props}
      />
    </TooltipPrimitive.Portal>
  )
}
