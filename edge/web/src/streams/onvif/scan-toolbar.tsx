import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type MouseEvent } from 'react'
import { ArrowUp, Info, Radar } from 'lucide-react'
import { messageOf } from '../../api'
import { Button } from '../../ui/button'
import { Input } from '../../ui/forms'
import { IconButton } from '../../ui/icon-button'
import { BusyIcon } from './fields'
import { parseScanInput, type Scan } from './model'
import type { useScan } from './use-scan'

interface ToolbarProps {
  scan: ReturnType<typeof useScan>
  saving: boolean
  savedToken: string
  onReset: () => void
  onBack?: () => void
}

const emptyRange = { startIp: '', endIp: '', port: '', rtspPort: '' }

/** 仅在输入有效时清除上一轮结果，轮询失败时允许重新扫描。 */
export function ScanToolbar({ scan, saving, savedToken, onReset, onBack }: ToolbarProps) {
  const [range, setRange] = useState(emptyRange)
  const [inputError, setInputError] = useState('')
  const savedStatus = useRef<HTMLParagraphElement>(null)
  const result = scan.view.scan
  const running = scan.view.phase === 'starting' || result?.status === 'running'
  const canStart = !saving && (!running || !!scan.pollError)
  const error = inputError || scan.error

  useEffect(/** 保存成功后通知辅助技术。 */ () => { if (savedToken) savedStatus.current?.focus() }, [savedToken])

  /** 校验网段和端口后启动扫描。 */
  function start(event: FormEvent) {
    event.preventDefault()
    if (!canStart) return
    setInputError('')
    try {
      const input = parseScanInput(range.startIp, range.endIp, range.port, range.rtspPort)
      onReset()
      void scan.start(input)
    } catch (cause) {
      setInputError(messageOf(cause))
    }
  }

  /** 取消操作会提前渲染提交按钮，阻止当前点击触发意外提交。 */
  function cancel(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault()
    onReset()
    scan.cancel()
  }

  return (
    <div className="grid shrink-0 gap-2 border-b border-line p-3 sm:px-5">
      <form onSubmit={start} noValidate className="grid grid-cols-2 items-end gap-2 md:grid-cols-[minmax(0,1fr)_8rem_8rem_auto] md:gap-3">
        <ScanFields range={range} disabled={!canStart} onChange={/** 更新输入后清除校验错误。 */ next => {
          setRange(next)
          setInputError('')
        }} />
        <div className="col-span-2 flex flex-wrap items-center gap-2 md:col-span-1">
          {running && !scan.pollError
            ? <Button variant="outline" className="h-10" onClick={cancel} disabled={saving}>Cancel scan</Button>
            : <Button type="submit" className="h-10" disabled={!canStart}><Radar />{result ? 'Scan again' : 'Scan'}</Button>}
          {onBack && <Button variant="ghost" size="sm" className="ml-auto md:hidden" disabled={saving} onClick={onBack}>
            <ArrowUp />Devices
          </Button>}
        </div>
      </form>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {savedToken && <p ref={savedStatus} tabIndex={-1} role="status" className="text-sm text-success outline-none break-all">Added stream {savedToken}</p>}
      {scan.view.phase === 'starting' && <p role="status" className="flex items-center gap-2 text-sm text-muted"><BusyIcon />Starting scan…</p>}
      {scan.view.phase === 'cancelled' && <p role="status" className="text-sm text-muted">Scan canceled</p>}
      {result && <ScanProgress result={result} pollError={scan.pollError} saving={saving} cancel={cancel} retryPoll={scan.retryPoll} />}
    </div>
  )
}

/** 编辑地址范围和可选服务端口。 */
function ScanFields({ range, disabled, onChange }: {
  range: typeof emptyRange
  disabled: boolean
  onChange: (next: typeof emptyRange) => void
}) {
  const rtspPortId = useId()

  /** 将对应的原始输入交给提交时统一校验。 */
  function field(name: keyof typeof range) {
    return {
      value: range[name],
      /** 只替换当前输入项。 */
      onChange: (event: ChangeEvent<HTMLInputElement>) => onChange({ ...range, [name]: event.target.value }),
    }
  }

  return (
    <>
      <fieldset disabled={disabled} className="col-span-2 min-w-0 text-sm font-medium md:col-span-1">
        <legend className="mb-2">IPv4 subnet</legend>
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
          <Input aria-label="Start IPv4 address" {...field('startIp')}
            placeholder="172.16.10.0" inputMode="decimal" spellCheck={false} autoCapitalize="none" autoComplete="off" required />
          <span aria-hidden className="text-muted">–</span>
          <Input aria-label="End IPv4 address" {...field('endIp')}
            placeholder="172.16.254.254" inputMode="decimal" spellCheck={false} autoCapitalize="none" autoComplete="off" required />
        </div>
      </fieldset>
      <label className="grid min-w-0 gap-2 text-sm font-medium">
        Web port
        <Input {...field('port')} placeholder="80 / 443"
          inputMode="numeric" autoComplete="off" disabled={disabled} />
      </label>
      <div className="grid min-w-0 gap-1 text-sm font-medium">
        <div className="flex items-center gap-1">
          <label htmlFor={rtspPortId}>RTSP port</label>
          <IconButton label="Leave blank to scan ports 554 and 8554, or enter a custom port." className="size-6"><Info /></IconButton>
        </div>
        <Input id={rtspPortId} {...field('rtspPort')}
          placeholder="554 / 8554" inputMode="numeric" autoComplete="off" disabled={disabled} />
      </div>
    </>
  )
}

/** 显示设备计数和扫描进度，查询失败时保留取消和重试入口。 */
function ScanProgress({ result, pollError, saving, cancel, retryPoll }: {
  result: Scan
  pollError: string
  saving: boolean
  cancel: (event: MouseEvent<HTMLButtonElement>) => void
  retryPoll: () => void
}) {
  const scanningLabel = result.currentHost ? `Scanning ${result.currentHost}` : 'Scanning…'
  return (
    <div className="grid gap-2">
      <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="flex items-center gap-2 font-medium">
          {result.status === 'running' && !pollError && <BusyIcon />}
          {result.status === 'completed' ? 'Scan complete' : pollError ? 'Scan status unavailable' : scanningLabel}
        </span>
        <span className="text-muted">Devices found: <strong className="font-mono font-medium text-ink">{result.devices.length}</strong></span>
      </div>
      {result.status === 'running' && (
        <div className="flex items-center gap-3">
          <div role="progressbar" aria-label="Scan progress" aria-valuemax={result.total} aria-valuenow={result.completed}
            className="h-1.5 flex-1 overflow-hidden rounded-full bg-subtle">
            <div aria-hidden className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${Math.min(100, 100 * result.completed / Math.max(1, result.total))}%` }} />
          </div>
          <span aria-hidden className="font-mono text-xs tabular-nums text-muted">{result.completed} / {result.total}</span>
        </div>
      )}
      {pollError && <div className="flex flex-wrap items-center gap-2">
        <span role="alert" className="mr-auto text-sm text-danger">{pollError}</span>
        <Button variant="outline" size="sm" onClick={cancel} disabled={saving}>Cancel scan</Button>
        <Button variant="outline" size="sm" onClick={retryPoll}>Resume checking</Button>
      </div>}
    </div>
  )
}
