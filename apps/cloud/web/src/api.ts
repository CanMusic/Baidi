import { request } from './lib/request.ts'

export interface PushNode {
  id: string
  name: string
  enabled: boolean
  connected: boolean
  reconnecting?: boolean
}

export interface IssuedPushNode {
  node: PushNode
  token: string
}

export interface Stream {
  id: string
  name: string
  nodeId: string
  nodeName: string
  connected: boolean
  reconnecting: boolean
  available: boolean
  streaming: boolean
}

export interface PlaySession {
  id: string
  url: string
  hlsUrl: string
  playbackToken: string
  expiresAt: number
}

const nodes = '/push/nodes'
/** 编码节点标识并生成管理接口路径。 */
const nodePath = (id: string) => nodes + '/' + encodeURIComponent(id)

export const api = {
  nodes: {
    /** 查询推流节点列表。 */
    list: (signal?: AbortSignal) => request<{ items: PushNode[] }>(nodes, { signal }),
    /** 创建推流节点记录。 */
    create: (body: { name: string }) => request<IssuedPushNode>(nodes, { method: 'POST', body }),
    /** 更新指定推流节点的字段。 */
    update: (id: string, body: Partial<Pick<PushNode, 'name' | 'enabled'>>) =>
      request<PushNode>(nodePath(id), { method: 'PATCH', body }),
    /** 轮换凭据并返回本次签发的新密钥。 */
    rotate: (id: string) => request<IssuedPushNode>(nodePath(id) + '/rotate', { method: 'POST' }),
    /** 移除指定推流节点记录。 */
    remove: (id: string) => request<void>(nodePath(id), { method: 'DELETE' }),
  },
  /** 校验旧密码并提交新密码。 */
  password: (currentPassword: string, password: string) =>
    request<void>('/auth/password', { method: 'POST', body: { currentPassword, password } }),
  /** 获取各节点发布的视频源。 */
  streams: (signal?: AbortSignal) => request<{ items: Stream[] }>('/streams', { signal }),
  /** 为管理端预览申请播放会话。 */
  play: (sourceId: string, signal?: AbortSignal) =>
    request<PlaySession>('/play/sessions', { method: 'POST', body: { sourceId }, signal }),
  /** 为当前预览会话续期。 */
  keepalive: (id: string) =>
    request<void>('/play/sessions/' + encodeURIComponent(id) + '/keepalive', { method: 'POST' }),
}
