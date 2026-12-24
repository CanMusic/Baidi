import type { PushSettings, PushStatus } from '../api'

/** 将推流配置转换为可编辑字段。 */
export function pushFields({ enabled, url, nodeId, ignoreCertificateErrors }: PushStatus): PushSettings {
  return { enabled, url, nodeId, ignoreCertificateErrors }
}

/** 整理节点参数，仅在输入新密钥时提交密钥。 */
export function pushPayload(draft: PushSettings, token: string) {
  const url = draft.url.trim()
  return {
    enabled: draft.enabled,
    url,
    nodeId: draft.nodeId.trim(),
    ignoreCertificateErrors: /^https:\/\//i.test(url) && draft.ignoreCertificateErrors,
    ...(token.trim() && { token: token.trim() }),
  }
}
