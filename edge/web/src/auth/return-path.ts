import { basePath } from '../lib/base-path.ts'

/** 校验登录后的站内返回地址，避免跳转到外部站点。 */
export function loginReturnPath(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/'
  const origin = 'https://webrtsp.invalid'
  try {
    const url = new URL(value, origin)
    if (url.origin !== origin || url.pathname.startsWith('//')) return '/'
    const pathname = url.pathname.startsWith(basePath + '/') || url.pathname === basePath
      ? url.pathname.slice(basePath.length) || '/'
      : url.pathname
    return pathname + url.search + url.hash
  } catch {
    return '/'
  }
}
