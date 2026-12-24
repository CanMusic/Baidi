import type { PullMode, Transport } from '../model'

export interface ScanInput {
  startIp: string
  endIp: string
  port?: number
  rtspPort?: number
}

export interface Device {
  id: string
  host: string
  port: number | null
  name: string | null
  status: 'confirmed' | 'auth-required' | 'not-detected'
  rtspPorts: number[]
  verifiedRtspPorts: number[]
}

export interface Scan {
  id: string
  status: 'running' | 'completed'
  completed: number
  total: number
  currentHost: string | null
  devices: Device[]
}

export interface Credentials {
  username: string
  password: string
}

export interface Profile {
  id: string
  name: string | null
  encoding: string | null
  width: number | null
  height: number | null
  addedToken: string | null
}

/** 优先选择名称标记的主码流，再按分辨率选择。 */
export function primaryProfile(profiles: Profile[]): Profile | undefined {
  const named = profiles.find(({ name }) => /主码流|主串流|(?:^|[^a-z])(?:main|primary)(?:[\s_-]*stream|$)/i.test(name ?? ''))
  if (named) return named
  /** 计算媒体配置对应的像素数。 */
  const area = ({ width, height }: Profile) => (width ?? 0) * (height ?? 0)
  return profiles.reduce<Profile | undefined>((best, profile) => !best || area(profile) > area(best) ? profile : best, undefined)
}

export interface Profiles {
  requiresAuth: boolean
  profiles: Profile[]
}

export interface AutoPreview {
  requiresAuth: boolean
  preview: Verification | null
}

export interface ProfileInput {
  deviceId: string
  credentials?: Credentials
}

export type VerifyInput = {
  deviceId: string
  transport: Transport
  rtspCredentials?: Credentials
} & ({ profileId: string; rtspUrl?: never } | { rtspUrl: string; profileId?: never })

export interface Verification {
  verificationId: string
  name: string
  token: string
  previewJpeg: string
  rtspAddress: string
  verifiedRtspPorts: number[]
}

export interface SaveInput {
  verificationId: string
  name: string
  token: string
  enabled: boolean
  pullMode: PullMode
}

interface Connection extends Credentials {
  transport: Transport
  useSeparateCredentials: boolean
  rtspUrl: string
}

export interface ConnectionDraft {
  connection: Connection
  name?: string
  token?: string
  enabled: boolean
  pullMode: PullMode
  verification?: Verification
}

/** 检查端口是否为有效整数。 */
function parsePort(raw: string, service: 'Web' | 'RTSP') {
  const text = raw.trim()
  if (!text) return undefined
  const port = Number(text)
  if (!/^\d{1,5}$/.test(text) || port < 1 || port > 65535) {
    throw new Error(`Enter a ${service} port between 1 and 65535.`)
  }
  return port
}

/** 将 IPv4 地址转为可比较的数值。 */
function ipv4Number(address: string, field: 'start' | 'end') {
  const octets = address.split('.')
  if (octets.length !== 4 || octets.some(octet => !/^(0|[1-9]\d{0,2})$/.test(octet) || Number(octet) > 255)) {
    throw new Error(`Enter a valid ${field} IPv4 address.`)
  }
  return octets.reduce((ip, octet) => ip * 256 + Number(octet), 0)
}

/** 校验扫描范围和端口并整理请求参数。 */
export function parseScanInput(rawStartIp: string, rawEndIp: string, port: string, rtspPort = ''): ScanInput {
  const startIp = rawStartIp.trim()
  const endIp = rawEndIp.trim()
  if (ipv4Number(startIp, 'start') > ipv4Number(endIp, 'end')) {
    throw new Error('The start IPv4 address must come before or match the end address.')
  }
  const web = parsePort(port, 'Web')
  const rtsp = parsePort(rtspPort, 'RTSP')
  return { startIp, endIp, ...(web && { port: web }), ...(rtsp && { rtspPort: rtsp }) }
}

/** 合并已经验证的 RTSP 端口。 */
export function withVerifiedPorts(scan: Scan, evidence: ReadonlyMap<string, number[]>): Scan {
  if (!evidence.size) return scan
  return {
    ...scan,
    devices: scan.devices.map(/** 合并本轮验证发现的可用端口。 */ device => {
      const ports = evidence.get(device.id)
      if (!ports) return device
      const verifiedRtspPorts = [...new Set([...device.verifiedRtspPorts, ...ports])].sort((a, b) => a - b)
      return { ...device, verifiedRtspPorts }
    }),
  }
}

/** 根据设备信息生成连接参数初稿。 */
export function connectionDraft(rtspUrl = ''): ConnectionDraft {
  return {
    connection: { transport: 'tcp', useSeparateCredentials: false, username: '', password: '', rtspUrl },
    enabled: true,
    pullMode: 'on-demand',
  }
}

/** 更新连接参数并清除过期的验证结果。 */
export function updateConnection(draft: ConnectionDraft, change: Partial<Connection>): ConnectionDraft {
  const connection = { ...draft.connection, ...change }
  if (!connection.useSeparateCredentials) {
    connection.username = ''
    connection.password = ''
  }
  return { ...draft, connection, verification: undefined }
}

/** 组合手工填写的 RTSP 地址。 */
function explicitRtspUrl(device: Device, input: string) {
  const value = input.trim()
  const url = URL.canParse(value) ? new URL(value) : undefined
  if (!url || url.protocol !== 'rtsp:' || url.hostname !== device.host || url.hash ||
    !device.rtspPorts.includes(Number(url.port || 554))) {
    throw new Error('Enter an RTSP URL on a detected port for this device.')
  }
  if (url.username || url.password || /^rtsp:\/\/[^/]*@/i.test(value.split(/[?#]/, 1)[0])) {
    throw new Error('Enter the username and password in the RTSP credentials fields.')
  }
  return value
}

/** 根据连接方式生成验证参数。 */
export function verifyInput(device: Device, profileId: string | undefined, connection: Connection): VerifyInput {
  const username = connection.username.trim()
  if (connection.useSeparateCredentials && !username) throw new Error('Enter the RTSP username.')
  return {
    deviceId: device.id,
    ...(profileId === undefined ? { rtspUrl: explicitRtspUrl(device, connection.rtspUrl) } : { profileId }),
    transport: connection.transport,
    ...(connection.useSeparateCredentials
      ? { rtspCredentials: { username, password: connection.password } }
      : {}),
  }
}

/** 使用验证结果更新当前草稿。 */
export function verifiedDraft(draft: ConnectionDraft, result: Verification): ConnectionDraft {
  return {
    ...draft,
    verification: result,
    name: draft.name ?? result.name,
    token: draft.token ?? result.token,
  }
}

/** 提取已验证的视频源保存参数。 */
export function saveInput(draft: ConnectionDraft): SaveInput | undefined {
  const name = draft.name?.trim()
  const token = draft.token?.trim()
  if (!draft.verification || !name || !token) return undefined
  return { verificationId: draft.verification.verificationId, name, token, enabled: draft.enabled, pullMode: draft.pullMode }
}
