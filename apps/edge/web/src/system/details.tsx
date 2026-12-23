import { HardDrive, Info, Package } from 'lucide-react'
import type { RecordingDiskStatus, SystemStatus } from '../api'
import { Button } from '../ui/button'
import { StatusMark } from '../ui/status'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

export const panelClass = 'min-w-0 rounded-xl border border-line bg-surface p-4 shadow-xs sm:p-5'

/** 通过提示按钮解释指标含义。 */
export function MetricHelp({ label, children }: { label: string; children: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} className="size-6"><Info aria-hidden /></Button>
      </TooltipTrigger>
      <TooltipContent>{children}</TooltipContent>
    </Tooltip>
  )
}

/** 将字节数转换为便于阅读的容量。 */
export function bytes(value: number) {
  if (value >= 1024 ** 4) return (value / 1024 ** 4).toFixed(2) + ' TiB'
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(2) + ' GiB'
  return (value / 1024 ** 2).toFixed(1) + ' MiB'
}

/** 展示录像磁盘占用和可用空间。 */
export function RecordingDisk({ disk, missing }: { disk?: RecordingDiskStatus | null; missing: string }) {
  const usableBytes = disk ? disk.usedBytes + disk.availableBytes : 0
  const usedPercent = disk && usableBytes > 0 ? disk.usedBytes * 100 / usableBytes : 0
  return (
    <section aria-labelledby="dashboard-disk" className={panelClass}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="dashboard-disk" className="flex items-center gap-2 text-sm font-semibold"><HardDrive aria-hidden className="size-4 text-muted" />录像硬盘</h2>
        {disk?.lowSpace && (
          <span className="flex items-center gap-1.5">
            <StatusMark tone="bad">录像空间不足</StatusMark>
            <MetricHelp label="录像最低可用空间">{'当前设置要求录像盘可用空间大于 ' + bytes(disk.minimumFreeBytes) + '。'}</MetricHelp>
          </span>
        )}
      </div>
      <div className="mt-5 flex items-end justify-between gap-2">
        <span className="text-xs font-medium text-muted">空间使用率</span>
        <span className="text-lg font-semibold tabular-nums">{disk ? usedPercent.toFixed(1) + '%' : missing}</span>
      </div>
      <div
        role={disk ? 'progressbar' : undefined} aria-label={disk ? '录像硬盘空间使用率' : undefined}
        aria-valuenow={disk ? Math.round(usedPercent) : undefined}
        className="mt-2 h-2 overflow-hidden rounded-full bg-subtle"
      >
        <div className={'h-full rounded-full ' + (disk?.lowSpace ? 'bg-danger-solid' : 'bg-accent')} style={{ width: usedPercent + '%' }} />
      </div>
      <dl className="mt-6 grid grid-cols-3 gap-2 border-t border-line pt-4 text-sm tabular-nums sm:gap-4">
        <div><dt className="mb-1 text-xs text-muted">总容量</dt><dd className="font-medium">{disk ? bytes(disk.totalBytes) : missing}</dd></div>
        <div><dt className="mb-1 text-xs text-muted">已用</dt><dd className="font-medium">{disk ? bytes(disk.usedBytes) : missing}</dd></div>
        <div><dt className="mb-1 text-xs text-muted">可用</dt><dd className="font-medium">{disk ? bytes(disk.availableBytes) : missing}</dd></div>
      </dl>
    </section>
  )
}

/** 显示应用和媒体引擎版本。 */
export function SoftwareDetails({ software, missing }: { software?: SystemStatus['software']; missing: string }) {
  return (
    <section aria-labelledby="dashboard-software" className={panelClass + ' lg:odd:col-span-2'}>
      <h2 id="dashboard-software" className="flex items-center gap-2 text-sm font-semibold"><Package aria-hidden className="size-4 text-muted" />软件信息</h2>
      <dl className="mt-3 divide-y divide-line text-sm">
        <div className="flex justify-between gap-3 py-2">
          <dt className="shrink-0 text-muted">WebRTSP 版本</dt>
          <dd className="min-w-0 text-right font-medium wrap-anywhere">{software?.appVersion ?? missing}</dd>
        </div>
        <div className="flex justify-between gap-3 pt-2">
          <dt className="shrink-0 text-muted">go2rtc 版本</dt>
          <dd className="min-w-0 text-right font-medium wrap-anywhere">{software?.engineVersion ?? missing}</dd>
        </div>
      </dl>
    </section>
  )
}
