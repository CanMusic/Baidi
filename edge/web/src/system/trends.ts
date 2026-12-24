import type { RuntimeStatus } from '../api.ts'

export interface Sample {
  at: number
  cpu: number | null
  memory: number | null
  upload: number | null
  download: number | null
}

/** 将新采样追加到有限长度的趋势窗口。 */
export function appendRuntimeSample(samples: Sample[], runtime: RuntimeStatus | null): Sample[] {
  if (!runtime || runtime.sampledAt === null) return samples
  const at = runtime.sampledAt
  const previous = samples.at(-1)
  if (previous?.at === at) return samples
  const history = previous && previous.at > at ? [] : [...samples]
  if (previous && at - previous.at > 6000) {
    history.push({ at: previous.at + 3000, cpu: null, memory: null, upload: null, download: null })
  }
  return [
    ...history.filter(point => point.at >= at - 90_000).slice(-29),
    {
      at,
      cpu: runtime.cpuPercent,
      memory: runtime.memoryBytes,
      upload: runtime.network?.uploadMbps ?? null,
      download: runtime.network?.downloadMbps ?? null,
    },
  ]
}
