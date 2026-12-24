import { useCallback, useEffect, useState } from 'react'
import { messageOf } from '../lib/request'

/** 管理定时查询、取消和过期响应。 */
export function usePolledQuery<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(true)
  const [version, setVersion] = useState(0)
  const refresh = useCallback(/** 递增刷新标识以重新发起查询。 */ () => setVersion(value => value + 1), [])

  useEffect(/** 安排轮询并使过期响应失效。 */ () => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    /** 读取最新数据并安排下一次查询。 */
    async function poll() {
      try {
        const result = await load(controller.signal)
        if (controller.signal.aborted) return
        setData(result)
        setError('')
      } catch (cause) {
        if (!controller.signal.aborted) setError(messageOf(cause))
      } finally {
        if (!controller.signal.aborted) {
          setPending(false)
          timer = setTimeout(poll, 3000)
        }
      }
    }
    setPending(true)
    void poll()
    return /** 取消在途请求和下一次轮询。 */ () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [load, version])

  return { data, setData, error, pending, refresh }
}
