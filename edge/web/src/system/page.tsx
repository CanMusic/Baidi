import { useEffect, useState, type ReactNode } from 'react'
import { Activity, CircleAlert, Clock3, Film, Radio, Users, Video } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '../ui/button'
import { api } from '../api'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query.ts'

import { NetworkTrend, ResourceTrends } from './charts'
import { RecordingDisk, SoftwareDetails } from './details'
import { appendRuntimeSample, type Sample } from './trends'

/** 将运行秒数转换为持续时间。 */
function uptime(seconds: number) {
  const minute = Math.floor(seconds / 60)
  if (minute < 1) return `${Math.floor(seconds)} sec`
  const hours = Math.floor(minute / 60)
  const days = Math.floor(hours / 24)
  return days ? `${days}d ${hours % 24}h`
    : hours ? `${hours}h ${minute % 60}m` : `${minute} min`
}
/** 显示单项系统指标和提示。 */
function Metric({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface p-4 shadow-xs sm:p-5">
      <div className="flex items-center justify-between gap-2 text-sm font-medium">{label}<span className="shrink-0 text-muted [&>svg]:size-4">{icon}</span></div>
      <div className="mt-3 text-xl font-semibold tracking-tight tabular-nums sm:text-2xl">{children}</div>
    </div>
  )
}

/** 定期获取状态并展示系统负载与录像容量。 */
export function SystemPage() {
  const { data: latest, error } = usePolledQuery(api.system)
  const [samples, setSamples] = useState<Sample[]>([])

  useEffect(/** 将最新采样写入趋势窗口。 */ () => {
    if (latest) setSamples(history => appendRuntimeSample(history, latest.runtime))
  }, [latest])

  const missing = latest ? 'Unavailable' : '—'
  const runtime = latest?.runtime

  return (
    <>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 sm:mb-6">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Dashboard</h1>
        <div className="flex flex-wrap items-center gap-2"><Button asChild><Link to="/recordings"><Film />Recordings</Link></Button><div className="flex items-center gap-2 rounded-md border border-line bg-surface px-3 py-1.5 text-sm">
          <Activity className="size-4 text-muted" />
          <span className="mr-2 text-muted">Streaming engine</span>
          <StatusMark tone={!latest ? 'neutral' : latest.engineOnline ? 'active' : 'bad'}>
            {!latest ? '—' : latest.engineOnline ? 'Running' : 'Offline'}
          </StatusMark>
        </div></div>
      </div>
      {error && <p role="alert" className="mb-4 flex items-center gap-2 rounded-md border border-danger-line bg-danger-surface px-4 py-3 text-sm text-danger"><CircleAlert className="size-4" />{error}</p>}
      <div className="mb-4 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
        <Metric label="Management uptime" icon={<Clock3 />}>{latest ? uptime(latest.uptimeSeconds) : missing}</Metric>
        <Metric label="Total streams" icon={<Video />}>{latest?.totalStreams ?? '—'}</Metric>
        <Metric label="Active streams" icon={<Radio />}>{latest?.activeStreams ?? '—'}</Metric>
        <Metric label="Playback clients" icon={<Users />}>{latest?.clients ?? '—'}</Metric>
        <Metric label="Recording streams" icon={<Film />}><Link to="/recordings" className="hover:text-accent">{latest?.recordingCount ?? '—'}</Link></Metric>
      </div>
      <div className="grid gap-4 sm:gap-5 lg:grid-cols-2">
        <ResourceTrends runtime={runtime} samples={samples} missing={missing} />
        {(!latest || runtime?.network) && <NetworkTrend network={runtime?.network} samples={samples} missing={missing} />}
        <RecordingDisk disk={latest?.recordingDisk} missing={missing} />
        <SoftwareDetails software={latest?.software} missing={missing} />
      </div>
    </>
  )
}
