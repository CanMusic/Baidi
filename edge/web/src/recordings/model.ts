type RecordingView = 'sessions' | 'files' | 'plans'
export type RecordingKind = 'manual' | 'scheduled'

export interface RecordingPlanInput {
  token: string
  name: string
  enabled: boolean
  days: number[]
  startTime: string
  endTime: string
}
export type RecordingPlan = RecordingPlanInput & { id: string }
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
  name: string
  durationSeconds: number
  sizeBytes: number
  gapBefore?: { startedAt: string; endedAt: string }
}

export interface RecordingFileFilters {
  kind?: RecordingKind
  from?: string
  to?: string
}

export const recordingKindLabels: Record<RecordingKind, string> = {
  manual: 'Manual recording ', scheduled: 'Scheduled recording',
}

export const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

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
  return value === 'files' || value === 'plans' ? value : 'sessions'
}

/** 生成保留筛选条件的录像页地址。 */
export function recordingsPath(view: RecordingView, token?: string) {
  return '/recordings?tab=' + view + (token ? '&token=' + encodeURIComponent(token) : '')
}

/** 从编辑表单生成录像计划参数。 */
export function planPayload(plan: RecordingPlanInput): RecordingPlanInput {
  const { token, name, enabled, days, startTime, endTime } = plan
  if (!token) throw new Error('Select at least one stream.')
  if (!name.trim()) throw new Error('Enter a schedule name.')
  if (!days.length || days.some(day => !Number.isInteger(day) || day < 1 || day > 7)) throw new Error('Select at least one day.')
  const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/
  if (!validTime.test(startTime) || !validTime.test(endTime)) throw new Error('Enter a valid time.')
  if (startTime === endTime) throw new Error('The start and end times must differ.')
  return { token, name: name.trim(), enabled, days: [...new Set(days)].sort(), startTime, endTime }
}

/** 将执行日转换为星期文本。 */
export function daysLabel(days: number[]) {
  const unique = [...new Set(days)].sort()
  return unique.length === 7 ? 'Daily' : unique.map(day => weekdays[day - 1]).join(', ')
}

/** 将录像时长转换为可读时间。 */
export function formatDuration(value: number | null) {
  if (value === null || !Number.isFinite(value) || value < 0) return '—'
  const seconds = Math.floor(value)
  const hours = Math.floor(seconds / 3600)
  const mins = String(Math.floor(seconds / 60) % 60).padStart(2, '0')
  return (hours ? hours + ':' : '') + mins + ':' + String(seconds % 60).padStart(2, '0')
}
