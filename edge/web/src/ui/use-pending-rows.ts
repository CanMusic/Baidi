import { useCallback, useRef, useState } from 'react'

/** 按行锁定执行中的操作，防止重复提交。 */
export function usePendingRows() {
  const active = useRef(new Set<string>())
  const [pendingRows, setPendingRows] = useState<ReadonlySet<string>>(/** 初始化正在操作的行集合。 */ () => new Set())

  const runForRow = useCallback(/** 提交前锁定当前行，操作结束后释放。 */ async (id: string, operation: () => Promise<void>) => {
    // 在 React 禁用行操作之前先加锁，防止重复提交。
    if (active.current.has(id)) return
    active.current.add(id)
    setPendingRows(new Set(active.current))
    try {
      await operation()
    } finally {
      active.current.delete(id)
      setPendingRows(new Set(active.current))
    }
  }, [])

  return { pendingRows, runForRow }
}
