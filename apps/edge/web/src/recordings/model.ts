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
  manual: '手动录像', scheduled: '计划录像',
}

export const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

export const sessionLabels = {
  starting: '正在连接', recording: '正在录像', waiting: '等待容量', retrying: '等待重试', paused: '已暂停',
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
  if (!token) throw new Error('请选择视频源')
  if (!name.trim()) throw new Error('请输入计划名称')
  if (!days.length || days.some(day => !Number.isInteger(day) || day < 1 || day > 7)) throw new Error('请选择星期')
  const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/
  if (!validTime.test(startTime) || !validTime.test(endTime)) throw new Error('请输入有效时间')
  if (startTime === endTime) throw new Error('开始时间和结束时间不能相同')
  return { token, name: name.trim(), enabled, days: [...new Set(days)].sort(), startTime, endTime }
}

/** 将执行日转换为星期文本。 */
export function daysLabel(days: number[]) {
  const unique = [...new Set(days)].sort()
  return unique.length === 7 ? '每日' : unique.map(day => weekdays[day - 1]).join('、')
}

/** 将录像时长转换为可读时间。 */
export function formatDuration(value: number | null) {
  if (value === null || !Number.isFinite(value) || value < 0) return '—'
  const seconds = Math.floor(value)
  const hours = Math.floor(seconds / 3600)
  const mins = String(Math.floor(seconds / 60) % 60).padStart(2, '0')
  return (hours ? hours + ':' : '') + mins + ':' + String(seconds % 60).padStart(2, '0')
}
