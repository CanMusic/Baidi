type RecordingView = 'sessions' | 'files' | 'rolling' | 'history' | 'timeline'
export type RecordingKind = 'manual' | 'scheduled' | 'rolling'

export interface RecordingSession {
  id: string
  token: string
  sourceName: string
  createdAt: string
  kind: RecordingKind
  status: 'starting' | 'recording' | 'waiting' | 'retrying' | 'paused'
  reason?: string
}
export interface RecordingFile {
  id: string
  token: string
  sourceName: string
  kind: RecordingKind | null
  createdAt: string
  endedAt: string
  linked?: boolean
  name: string
  durationSeconds: number
  sizeBytes: number
  gapBefore?: { startedAt: string; endedAt: string }
}

export interface RecordingFileFilters {
  kind?: RecordingKind
  from?: string
  to?: string
  date?: string
  history?: boolean
}

export const recordingKindLabels: Record<RecordingKind, string> = {
  manual: 'Manual recording', scheduled: 'Legacy scheduled recording', rolling: 'Rolling recording',
}

export const sessionLabels = {
  starting: 'Connecting…', recording: 'Recording', waiting: 'Waiting for capacity', retrying: 'Waiting to retry', paused: 'Paused',
}

/** 检查记录是否符合关键词筛选条件。 */
export function matchesKeyword(keyword: string, ...fields: string[]) {
  const search = keyword.trim().toLowerCase()
  return !search || fields.some(value => value.toLowerCase().includes(search))
}

/** 解析当前录像视图。 */
export function recordingsView(value: string | null): RecordingView {
  return value === 'files' || value === 'rolling' || value === 'history' || value === 'timeline' ? value : 'sessions'
}

/** 生成保留筛选条件的录像页地址。 */
export function recordingsPath(view: RecordingView, token?: string) {
  return '/recordings?tab=' + view + (token ? '&token=' + encodeURIComponent(token) : '')
}

/** 将录像时长转换为可读时间。 */
export function formatDuration(value: number | null) {
  if (value === null || !Number.isFinite(value) || value < 0) return '—'
  const seconds = Math.floor(value)
  const hours = Math.floor(seconds / 3600)
  const mins = String(Math.floor(seconds / 60) % 60).padStart(2, '0')
  return (hours ? hours + ':' : '') + mins + ':' + String(seconds % 60).padStart(2, '0')
}
