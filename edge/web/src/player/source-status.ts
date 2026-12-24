import { appPath } from '../lib/base-path.ts';
import type { MediaLabels } from './protocol.ts';

const refreshIntervalMs = 4000;

type SourceDetails = { enabled?: boolean; status?: MediaLabels & { width?: number; height?: number } };

/** 读取当前视频源的状态。 */
export async function readSource(token: string, signal: AbortSignal): Promise<SourceDetails | 'authentication-required' | undefined> {
  try {
    const response = await fetch(appPath(`/api/streams/${encodeURIComponent(token)}`), {
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (response.status === 404) return { enabled: false };
    if (response.ok) return await response.json();
    if (response.status === 401) {
      const payload = await response.json();
      if (payload?.error?.code === 'AUTHENTICATION_REQUIRED') return 'authentication-required';
    }
  } catch {
    return undefined;
  }
}

/** 持续查询播放源状态并返回停止方法。 */
export function watchSource<T>(
  read: (signal: AbortSignal) => Promise<T | undefined>,
  update: (value: T) => void,
): () => void {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  /** 刷新当前视图的数据。 */
  async function refresh() {
    const value = await read(controller.signal);
    if (controller.signal.aborted) return;
    if (value !== undefined) update(value);
    // 独立采样引擎状态，刷新状态时保留当前播放连接。
    timeout = setTimeout(() => void refresh(), refreshIntervalMs);
  }

  void refresh();
  return /** 终止状态请求并清理轮询定时器。 */ () => {
    controller.abort();
    clearTimeout(timeout);
  };
}
