import { ArrowDown, ArrowUp, Cpu, MemoryStick, Network } from 'lucide-react'
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts'
import type { RuntimeStatus } from '../api'
import { bytes, MetricHelp, panelClass } from './details'
import type { Sample } from './trends'

type Series = { key: Exclude<keyof Sample, 'at'>; label: string; color: string; dashed?: boolean }
const cpu: Series = { key: 'cpu', label: 'CPU', color: 'var(--color-trend)' }
const memory: Series = { key: 'memory', label: 'Memory', color: 'var(--color-primary)' }
const upload: Series = { key: 'upload', label: 'Upload', color: 'var(--color-network-up)' }
const download: Series = { key: 'download', label: 'Download', color: 'var(--color-network-down)', dashed: true }

/** 将采样时间转成图表时间标签。 */
function clock(value: number) {
  return new Date(value).toLocaleTimeString('en-US', { hour12: false })
}

/** 格式化网络速率数值。 */
function rateNumber(value: number) {
  return value.toLocaleString('en-US', { maximumFractionDigits: value < 1 ? 3 : 2 })
}

/** 显示网络速率及单位。 */
function rate(value: number) {
  return rateNumber(value) + ' Mbps'
}

const chartUnits = {
  cpu: { width: 45, minimum: 10, /** 格式化坐标轴刻度。 */ tick: (value: number) => value + '%', /** 格式化指标值，处理缺失样本。 */ value: (value: number) => value.toFixed(1) + '%' },
  memory: { width: 80, minimum: 1024 ** 2, tick: bytes, value: bytes },
  network: { width: 60, minimum: 1, tick: rateNumber, value: rate },
}

/** 绘制指定运行指标的时间序列。 */
function TrendChart({ samples, series, unit }: { samples: Sample[]; series: Series[]; unit: keyof typeof chartUnits }) {
  const hasSamples = series.some(({ key }) => samples.some(sample => sample[key] !== null))
  if (!hasSamples) return <div className="mt-4 flex h-44 items-center justify-center rounded-lg border border-dashed border-line text-sm text-muted">No trend data yet</div>
  return (
    <div className="mt-4 h-44 min-w-0 xl:h-48">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <LineChart data={samples} margin={{ top: 5, right: 14, bottom: 0, left: -8 }}>
          <CartesianGrid vertical={false} stroke="var(--color-line)" strokeDasharray="4 4" />
          <XAxis type="number" dataKey="at" domain={['dataMin', 'dataMax']} ticks={samples.map(sample => sample.at)} tickFormatter={clock} tick={{ fill: 'var(--color-muted)', fontSize: 11 }} tickLine={false} axisLine={false} minTickGap={28} />
          <YAxis width={chartUnits[unit].width} domain={[0, (maximum: number) => Math.max(maximum, chartUnits[unit].minimum)]}
            tick={{ fill: 'var(--color-muted)', fontSize: 11 }} tickFormatter={chartUnits[unit].tick}
            axisLine={false} tickLine={false} />
          <ChartTooltip labelFormatter={label => clock(Number(label))} formatter={(value, name) => [chartUnits[unit].value(Number(value)), name]}
            contentStyle={{ borderColor: 'var(--color-line)', backgroundColor: 'var(--color-surface)', color: 'var(--color-ink)', borderRadius: 8, fontSize: 12 }} />
          {series.map(/** 绘制一条指标曲线。 */ ({ key, label, color, dashed }) => (
            <Line key={key} dataKey={key} name={label} stroke={color} strokeWidth={2} strokeDasharray={dashed ? '5 4' : undefined}
              dot={samples.filter(sample => sample[key] !== null).length === 1 ? { r: 3 } : false} isAnimationActive={false} />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

/** 显示处理器与内存使用趋势。 */
export function ResourceTrends({ runtime, samples, missing }: { runtime?: RuntimeStatus; samples: Sample[]; missing: string }) {
  const cpuPercent = runtime?.cpuPercent
  const memoryBytes = runtime?.memoryBytes
  return (
    <>
      <section aria-labelledby="dashboard-cpu" className={panelClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <h2 id="dashboard-cpu" className="flex items-center gap-2 text-sm font-semibold"><Cpu aria-hidden className="size-4 text-muted" />Management CPU</h2>
            <MetricHelp label="About CPU usage">100% represents one fully utilized logical core. Usage can exceed 100% across multiple cores.</MetricHelp>
          </div>
          <span className="text-lg font-semibold tabular-nums">{cpuPercent != null ? chartUnits.cpu.value(cpuPercent) : missing}</span>
        </div>
        <TrendChart samples={samples} series={[cpu]} unit="cpu" />
      </section>
      <section aria-labelledby="dashboard-memory" className={panelClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <h2 id="dashboard-memory" className="flex items-center gap-2 text-sm font-semibold"><MemoryStick aria-hidden className="size-4 text-accent" />Management memory</h2>
            <MetricHelp label="About memory usage">Shows the resident memory (RSS) of the Baidi management process.</MetricHelp>
          </div>
          <span className="text-lg font-semibold tabular-nums">{memoryBytes != null ? bytes(memoryBytes) : missing}</span>
        </div>
        <TrendChart samples={samples} series={[memory]} unit="memory" />
      </section>
    </>
  )
}

/** 显示上传和下载速率变化。 */
export function NetworkTrend({ network, samples, missing }: { network?: RuntimeStatus['network']; samples: Sample[]; missing: string }) {
  return (
    <section aria-labelledby="dashboard-network" className={panelClass}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <h2 id="dashboard-network" className="flex items-center gap-2 text-sm font-semibold"><Network aria-hidden className="size-4 text-muted" />Container network traffic</h2>
          <MetricHelp label="About network traffic">Shows traffic across all non-loopback interfaces in the container.</MetricHelp>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums">
          <span className="inline-flex items-center gap-1 text-muted"><ArrowUp aria-hidden className="size-3.5 text-network-up" />Upload <strong className="text-ink">{network?.uploadMbps != null ? rate(network.uploadMbps) : missing}</strong></span>
          <span className="inline-flex items-center gap-1 text-muted"><ArrowDown aria-hidden className="size-3.5 text-network-down" />Download <strong className="text-ink">{network?.downloadMbps != null ? rate(network.downloadMbps) : missing}</strong></span>
        </div>
      </div>
      <TrendChart samples={samples} series={[upload, download]} unit="network" />
    </section>
  )
}
