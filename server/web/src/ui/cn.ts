import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/** 合并条件样式并消除冲突的工具类。 */
export function cn(...values: ClassValue[]) {
  return twMerge(clsx(values))
}
