import type { RecordingFile, RecordingFileFilters, RecordingSession } from './recordings/model'
import type { ProbeResult, Stream, StreamDraft, StreamFilters, StreamPage } from './streams/model'
import type { StreamJsonFile } from './streams/json'
import type { AutoPreview, ProfileInput, Profiles, SaveInput, Scan, ScanInput, Verification, VerifyInput } from './streams/onvif/model'
import type { SettingsSnapshot, SystemSettings } from './settings/model'
import { appPath } from './lib/base-path.ts'
import { request } from './lib/request.ts'
export { ApiError, messageOf } from './lib/request.ts'

export interface RuntimeStatus {
  sampledAt: number | null
  cpuPercent: number | null
  memoryBytes: number
  network: { uploadMbps: number | null; downloadMbps: number | null } | null
}

export interface RecordingDiskStatus {
  totalBytes: number
  usedBytes: number
  availableBytes: number
  minimumFreeBytes: number
  lowSpace: boolean
}

export interface SystemStatus {
  uptimeSeconds: number
  totalStreams: number
  activeStreams: number
  clients: number
  recordingCount: number
  cpuPercent: number
  memoryBytes: number
  engineOnline: boolean
  publicUrl: string | null
  runtime: RuntimeStatus
  recordingDisk: RecordingDiskStatus | null
  software: { appVersion: string | null; engineVersion: string | null }
}

/** 编码视频源标识并生成管理路径。 */
const streamPath = (token: string) => `/streams/${encodeURIComponent(token)}`
const scans = '/onvif/scans'
/** 生成指定扫描任务的路径。 */
const scanPath = (id: string) => scans + '/' + encodeURIComponent(id)

const recordings = '/recordings'
/** 生成录像文件的资源路径。 */
const filePath = (id: string) => recordings + '/files/' + encodeURIComponent(id)

export interface PushSettings {
  enabled: boolean
  url: string
  nodeId: string
  ignoreCertificateErrors: boolean
}

export interface PushStatus extends PushSettings {
  hasToken: boolean
  connected: boolean
  active: string[]
  error?: string
}

interface PushExport {
  token: string
  name: string
  enabled: boolean
  exported: boolean
  unsupported?: boolean
  playback?: boolean
}

export interface PushTarget extends PushStatus { id: string; name: string }
export interface PushGrant { token: string; live: boolean; playback: boolean }
export interface DistributionSettings { host: string; username: string; authenticated: boolean; ready: boolean }
export interface RtspClient { id: number; ip: string; startedAt: string; durationSeconds: number }
export interface CameraOutage { startedAt: string; endedAt: string | null; durationSeconds: number }

export interface PushExports {
  items: PushExport[]
  version: string
}

export const api = {
  push: {
    targets: /** 获取各 Cloud 的连接状态。 */ (signal?: AbortSignal) => request<{ items: PushTarget[] }>('/push/targets', { signal }),
    saveTarget: /** 创建或更新单个 Cloud 配置。 */ (id: string | undefined, body: PushSettings & { name: string; token?: string }) =>
      request<PushTarget>('/push/targets' + (id ? '/' + encodeURIComponent(id) : ''), { method: id ? 'PUT' : 'POST', body }),
    removeTarget: /** 删除目标并停止其任务。 */ (id: string) => request<void>('/push/targets/' + encodeURIComponent(id), { method: 'DELETE' }),
    targetExports: /** 读取指定目标的授权清单和版本。 */ (id: string, signal?: AbortSignal) => request<PushExports>('/push/targets/' + encodeURIComponent(id) + '/exports', { signal }),
    saveTargetExports: /** 提交该版本对应的直播和回放权限。 */ (id: string, sources: PushGrant[], version: string) =>
      request<PushExports>('/push/targets/' + encodeURIComponent(id) + '/exports', { method: 'PUT', body: { sources, version } }),
    /** 读取推流配置和当前连接状态。 */
    config: (signal?: AbortSignal) => request<PushStatus>('/push/config', { signal }),
    /** 保存节点连接参数，留空时沿用已保存的密钥。 */
    saveConfig: (body: PushSettings & { token?: string }) => request<PushStatus>('/push/config', { method: 'PUT', body }),
    /** 获取可发布的视频源和清单版本。 */
    exports: (signal?: AbortSignal) => request<PushExports>('/push/exports', { signal }),
    /** 提交选中的视频源及当前版本，防止覆盖并发修改。 */
    saveExports: (sources: string[], version: string) =>
      request<PushExports>('/push/exports', { method: 'PUT', body: { sources, version } }),
  },
  accounts: {
    /** 查询账号列表。 */
    list: (signal?: AbortSignal) => request<{ items: { id: number; username: string; enabled: boolean; createdAt: number }[] }>('/auth/users', { signal }),
    /** 创建账号记录。 */
    create: (username: string, password: string) => request('/auth/users', { method: 'POST', body: { username, password } }),
    /** 切换账号的启用状态。 */
    setEnabled: (id: number, enabled: boolean) => request(`/auth/users/${id}`, { method: 'PATCH', body: { enabled } }),
    /** 重置指定账号的密码。 */
    reset: (id: number, password: string) => request<{ reset: boolean }>(`/auth/users/${id}/reset`, { method: 'POST', body: { password } }),
  },
  onvif: {
    /** 启动设备扫描任务。 */
    start: (body: ScanInput) => request<Scan>(scans, { method: 'POST', body }),
    /** 读取设备扫描当前状态。 */
    status: (id: string, signal?: AbortSignal) => request<Scan>(scanPath(id), { signal }),
    /** 取消扫描并释放任务资源。 */
    cancel: (id: string) => request<void>(scanPath(id), { method: 'DELETE', keepalive: true }),
    /** 读取选中摄像机的可用媒体配置。 */
    profiles: (id: string, body: ProfileInput, signal?: AbortSignal) =>
      request<Profiles>(scanPath(id) + '/profiles', { method: 'POST', body, signal }),
    /** 为发现的设备选择主码流并获取预览。 */
    autoPreview: (id: string, body: ProfileInput, signal?: AbortSignal) =>
      request<AutoPreview>(scanPath(id) + '/auto-preview', { method: 'POST', body, signal }),
    /** 验证设备的实际取流能力。 */
    verify: (id: string, body: VerifyInput, signal?: AbortSignal) =>
      request<Verification>(scanPath(id) + '/verify', { method: 'POST', body, signal }),
    /** 校验并保存设备扫描数据。 */
    save: (id: string, body: SaveInput) => request<Stream>(scanPath(id) + '/streams', { method: 'POST', body }),
  },
  /** 查询视频源列表。 */
  list: (query: string, page: number, pageSize: number, signal?: AbortSignal, filters?: StreamFilters) => {
    const params = new URLSearchParams({ q: query, page: String(page), pageSize: String(pageSize) })
    for (const [key, value] of Object.entries(filters ?? {})) {
      if (value) params.set(key, value)
    }
    return request<StreamPage>(`/streams?${params}`, { signal })
  },
  /** 更新视频源的收藏状态。 */
  setFavorite: (token: string, favorite: boolean) => request<{ favorite: boolean }>(streamPath(token), { method: 'PUT', body: { favorite } }),
  /** 创建视频源记录。 */
  create: (body: Partial<StreamDraft>) => request<Stream>('/streams', { method: 'POST', body }),
  /** 导出视频源的可迁移配置。 */
  exportStreams: () => request<StreamJsonFile>('/streams/config/export'),
  /** 更新指定视频源的字段。 */
  update: (token: string, body: Partial<StreamDraft>) => request<Stream>(streamPath(token), { method: 'PUT', body }),
  /** 移除指定视频源记录。 */
  remove: (token: string, confirmation: string) => request<void>(streamPath(token), { method: 'DELETE', body: { confirmation } }),
  deletion: /** 读取本次删除的确认值和受影响文件。 */ (token: string, signal?: AbortSignal) =>
    request<{ confirmation: string; createdAt: string; count: number; sizeBytes: number }>(streamPath(token) + '/deletion', { signal }),
  distribution: /** 按需获取含凭据的分发地址。 */ (token: string, credentials = false, signal?: AbortSignal) =>
    request<{ url: string; clients: RtspClient[] }>(streamPath(token) + '/distribution' + (credentials ? '?credentials=true' : ''), { signal }),
  rtspSettings: /** 读取不含密码的分发设置。 */ (signal?: AbortSignal) => request<DistributionSettings>('/settings/rtsp', { signal }),
  saveRtspSettings: /** 更新外部主机和全局凭据。 */ (body: { host: string; username: string; password: string }) =>
    request<DistributionSettings>('/settings/rtsp', { method: 'PUT', body }),
  cameraHistory: /** 查询该源最近的离线时段。 */ (token: string, signal?: AbortSignal) =>
    request<{ items: CameraOutage[] }>(streamPath(token) + '/camera-history', { signal }),
  /** 使用编辑中的参数测试连接，保留已保存的配置。 */
  test: (token: string, body?: Partial<Pick<StreamDraft, 'rtspUrl' | 'transport'>>, signal?: AbortSignal) =>
    request<ProbeResult>(`${streamPath(token)}/test`, { method: 'POST', body, signal }),
  /** 查询指定源或全部视频源的录像会话。 */
  recordingSessions: (token?: string, signal?: AbortSignal) => request<{ items: RecordingSession[] }>(
    recordings + '/sessions' + (token ? '?token=' + encodeURIComponent(token) : ''), { signal }),
  /** 为指定视频源启动手动录像。 */
  startRecording: (token: string) => request<RecordingSession>(recordings + '/sessions', { method: 'POST', body: { token } }),
  /** 停止指定的录像会话。 */
  stopRecording: (id: string) => request<void>(recordings + '/sessions/' + encodeURIComponent(id) + '/stop', { method: 'POST' }),
  /** 按来源、时间和关键词分页查询录像文件。 */
  recordingFiles: (q: string, token: string | undefined, page: number, pageSize: number, signal?: AbortSignal, filters?: RecordingFileFilters) => {
    const params = new URLSearchParams({ q, page: String(page), pageSize: String(pageSize) })
    if (token) params.set('token', token)
    if (filters?.kind) params.set('kind', filters.kind)
    if (filters?.from) params.set('from', filters.from)
    if (filters?.to) params.set('to', filters.to)
    if (filters?.date) params.set('date', filters.date)
    if (filters?.history !== undefined) params.set('history', String(filters.history))
    return request<{ items: RecordingFile[]; total: number; page: number; pageSize: number; from?: string; to?: string; timeZone: string }>(recordings + '/files?' + params, { signal })
  },
  /** 生成录像回放或下载地址。 */
  recordingContent: (id: string, download = false) => appPath('/api' + filePath(id)) + '/content' + (download ? '?download=true' : ''),
  /** 保护播放器打开的文件，定期续用同一占用记录。 */
  holdRecording: (id: string, owner?: string) => request<{ owner: string }>(filePath(id) + '/hold', { method: 'POST', body: { owner } }),
  /** 释放播放器打开的文件。 */
  releaseRecording: (owner: string) => request<void>(recordings + '/holds/' + encodeURIComponent(owner), { method: 'DELETE', keepalive: true }),
  /** 修改录像文件的显示名称。 */
  renameRecording: (id: string, name: string) => request<RecordingFile>(filePath(id), { method: 'PATCH', body: { name } }),
  /** 删除指定的录像文件。 */
  removeRecordingFile: (id: string) => request<void>(filePath(id), { method: 'DELETE' }),
  /** 批量保存滚动录像开关。 */
  rolling: (tokens: string[], enabled: boolean) =>
    request<{ items: string[] }>(recordings + '/rolling', { method: 'PUT', body: { tokens, enabled } }),
  /** 获取运行指标、磁盘容量和软件版本。 */
  system: (signal?: AbortSignal) => request<SystemStatus>('/system/status', { signal }),
  /** 获取当前设置及默认值。 */
  settings: (signal?: AbortSignal) => request<SettingsSnapshot>('/settings', { signal }),
  /** 仅提交有变化的系统设置。 */
  saveSettings: (body: Partial<SystemSettings>) => request<SettingsSnapshot>('/settings', { method: 'PATCH', body }),
  /** 恢复系统默认值。 */
  resetSettings: () => request<SettingsSnapshot>('/settings/reset', { method: 'POST' }),
}
