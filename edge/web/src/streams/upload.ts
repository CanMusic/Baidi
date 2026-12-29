import { currentCsrfToken } from '../auth/csrf'
import { appPath } from '../lib/base-path'
import type { Stream, StreamDraft } from './model'

/** 上传 MP4 原始字节，报告浏览器已发送的进度。 */
export function uploadMp4(file: File, draft: StreamDraft, existing: boolean, progress: (value: number) => void, signal: AbortSignal) {
  const query = new URLSearchParams({ token: draft.token.trim(), name: draft.name.trim(), pullMode: draft.pullMode,
    enabled: String(draft.enabled), rollingEnabled: String(Boolean(draft.rollingEnabled)) })
  const path = existing ? '/api/streams/' + encodeURIComponent(draft.token) + '/mp4' : '/api/streams/mp4?' + query
  return new Promise<Stream>(/** 通过浏览器上传事件跟踪请求进度。 */ (resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(existing ? 'PUT' : 'POST', appPath(path))
    xhr.responseType = 'json'
    xhr.setRequestHeader('Content-Type', 'video/mp4')
    const csrf = currentCsrfToken()
    if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf)
    /** 将取消操作传给上传请求。 */
    const abort = () => xhr.abort()
    signal.addEventListener('abort', abort, { once: true })
    xhr.upload.onprogress = event => progress(Math.min(100, Math.round(event.loaded / file.size * 100)))
    xhr.onload = /** 区分上传成功和服务端拒绝。 */ () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response as Stream)
      else reject(new Error(xhr.response?.error?.message ?? 'Could not upload the MP4 file.'))
    }
    xhr.onerror = () => reject(new Error('The MP4 upload connection was interrupted.'))
    xhr.onabort = () => reject(new Error('MP4 upload canceled.'))
    xhr.onloadend = () => signal.removeEventListener('abort', abort)
    xhr.send(file)
  })
}
