import { request } from '../lib/request'
import type { TimelineFile } from './timeline-player'

export interface Source { id: string; name: string; nodeName: string; connected: boolean }
export interface File extends TimelineFile { kind: 'manual' | 'rolling'; sizeBytes: number; durationSeconds: number }
export interface FilePage { items: File[]; total: number; page: number; from?: string; to?: string; timeZone: string }
type Session = { id: string; expiresAt: number; url: string }

const root = '/playback'
/** 编码当前录像会话的标识。 */
const sessionPath = (id: string) => root + '/sessions/' + encodeURIComponent(id)

export const recordings = {
  sources: /** 获取具有录像权限的来源。 */ (signal?: AbortSignal) => request<{ items: Source[] }>(root + '/sources', { signal }),
  files: /** 分页查询指定来源当日的录像。 */ (sourceId: string, date: string, page: number, signal?: AbortSignal) =>
    request<FilePage>(root + '/files?' + new URLSearchParams({ sourceId, date, page: String(page) }), { signal }),
  create: /** 创建回放会话。 */ (sourceId: string) => request<Session>(root + '/sessions', { method: 'POST', body: { sourceId } }),
  keep: /** 延长当前回放会话。 */ (id: string) => request(sessionPath(id) + '/keepalive', { method: 'POST' }),
  close: /** 离开页面时结束会话。 */ (id: string) => request(sessionPath(id), { method: 'DELETE', keepalive: true }),
  access: /** 申请指定用途的文件凭据。 */ (id: string, file: string, download = false) => request<{ url: string }>(
    sessionPath(id) + '/files/' + encodeURIComponent(file) + '/access', { method: 'POST', body: { download } }),
}
