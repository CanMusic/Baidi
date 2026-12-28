import { basePath } from '../lib/base-path.ts'
import type { RecordingSession } from '../recordings/model'

export type Transport = 'tcp' | 'udp'
export type PullMode = 'on-demand' | 'always'
export type PlaybackMode = 'rtc' | 'mse'
type PullState = 'disabled' | 'idle' | 'pulling' | 'unavailable'
type RecordingState = 'idle' | 'pending' | 'recording'
export type CameraState = 'unknown' | 'online' | 'offline' | 'disabled'
export interface StreamFilters {
  cameraState?: CameraState
  enabled?: 'true' | 'false'
  state?: 'pulling' | 'not-pulling'
  recordingState?: 'recording' | 'not-recording'
  favorite?: 'true'
}

export interface MediaInfo {
  videoCodec: string | null
  audioCodec: string | null
  width: number | null
  height: number | null
}

interface StreamStatus extends MediaInfo {
  state: PullState
  clients: number
}

export interface Stream {
  sourceType?: 'rtsp' | 'mp4'
  cameraState?: CameraState
  rtspClients?: number
  deleting?: boolean
  recordingCount: number
  recordingState: RecordingState
  manualRecordingId: string | null
  token: string
  name: string
  rtspUrl: string
  enabled: boolean
  transport: Transport
  pullMode: PullMode
  rollingEnabled?: boolean
  createdAt: string
  updatedAt: string
  status: StreamStatus
}

export type StreamRow = Stream & { kind: 'local'; connected: boolean; playable: boolean; favorite: boolean }

export interface StreamPage {
  items: StreamRow[]
  total: number
  page: number
  pageSize: number
}

export interface StreamDraft {
  token: string
  name: string
  rtspUrl: string
  enabled: boolean
  transport: Transport
  pullMode: PullMode
  rollingEnabled?: boolean
}

export interface ProbeResult extends MediaInfo {
  ok: boolean
  message: string
}

/** 从表单构造提交数据，编辑时省略未变更的字段。 */
export function streamPayload(draft: StreamDraft, original?: Omit<StreamDraft, 'token'>): Partial<StreamDraft> {
  const name = draft.name.trim()
  const rtspUrl = draft.rtspUrl.trim()
  const rollingChange = original
    ? (draft.rollingEnabled !== original.rollingEnabled ? { rollingEnabled: draft.rollingEnabled ?? false } : {})
    : (draft.rollingEnabled ? { rollingEnabled: true } : {})
  return {
    ...(!original ? { token: draft.token.trim() } : {}),
    ...(!original || name !== original.name ? { name } : {}),
    ...(!original || rtspUrl !== original.rtspUrl ? { rtspUrl } : {}),
    ...(!original || draft.transport !== original.transport ? { transport: draft.transport } : {}),
    ...(!original || draft.pullMode !== original.pullMode ? { pullMode: draft.pullMode } : {}),
    ...(!original || draft.enabled !== original.enabled ? { enabled: draft.enabled } : {}),
    ...rollingChange,
  }
}

/** 根据公开地址和播放模式拼接播放链接。 */
export function playbackUrl(token: string, mode: PlaybackMode, publicUrl: string | null, origin: string) {
  const url = new URL(`${(publicUrl ?? origin).replace(/\/+$/, '')}${basePath}/${mode}.html`)
  url.searchParams.set('token', token)
  url.searchParams.set('autoplay', 'true')
  return url.href
}

export type PublicUrlState =
  | { status: 'loading' }
  | { status: 'failed'; error: string }
  | { status: 'ready'; publicUrl: string | null }

/** 按当前地址配置生成可复制的播放链接。 */
export function playbackLinks(token: string, state: PublicUrlState, origin: string) {
  if (state.status !== 'ready') return []
  return (['rtc', 'mse'] as const).map(mode => ({ mode, url: playbackUrl(token, mode, state.publicUrl, origin) }))
}

export const pullLabels: Record<NonNullable<StreamFilters['state']>, string> = {
  pulling: 'Pulling',
  'not-pulling': 'Idle',
}

export const recordingLabels: Record<NonNullable<StreamFilters['recordingState']>, string> = {
  recording: 'Recording',
  'not-recording': 'Not recording',
}

export const recordingStatusLabels: Record<RecordingState, string> = {
  idle: 'Not recording',
  pending: 'Pending recording',
  recording: 'Recording',
}

/** 合并启停响应时，保留列表中的连接与收藏状态，并重新判断能否预览。 */
export function withUpdatedStream(page: StreamPage | undefined, result: Stream): StreamPage | undefined {
  if (!page) return page
  return {
    ...page,
    items: page.items.map(/** 只替换本次操作的视频源。 */ item => item.token === result.token
      ? { ...item, ...result, playable: Boolean(item.connected && result.enabled && !result.deleting) }
      : item),
  }
}

/** 更新单个视频源的手动录像状态。 */
export function withManualRecording(
  page: StreamPage | undefined,
  token: string,
  session: Pick<RecordingSession, 'id' | 'status'>,
): StreamPage | undefined {
  if (!page) return page
  const stream = page.items.find(item => item.token === token)
  if (!stream) return page
  const recordingState = stream.recordingState === 'recording' || session.status === 'recording' ? 'recording' : 'pending'
  if (stream.manualRecordingId === session.id && stream.recordingState === recordingState) return page
  return {
    ...page,
    items: page.items.map(/** 只更新当前视频源的录像信息。 */ item => item.token !== token ? item : {
      ...item,
      recordingCount: item.recordingCount + (item.manualRecordingId ? 0 : 1),
      recordingState,
      manualRecordingId: session.id,
    }),
  }
}
