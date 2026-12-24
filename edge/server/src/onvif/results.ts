import { ApiError } from '../core/http.js';
import { validateAddress, type OnvifSource, type Transport } from '../streams/store.js';
import type { CameraProfiles, Candidate, Profile } from './camera.js';
import type { Credentials } from './transport.js';
import { invalid } from './validation.js';

export interface Verification {
  deviceId: string;
  source?: OnvifSource;
  address: string;
  rtspUrl?: string;
  transport: Transport;
  savedToken?: string;
}

export interface Device {
  id: string;
  host: string;
  onvif?: Candidate;
  rtspPorts: number[];
  verifiedRtspPorts: Set<number>;
  busy: boolean;
  camera?: CameraProfiles;
  profiles: Map<string, Profile>;
}

export interface Scan {
  id: string;
  status: 'running' | 'completed';
  total: number;
  completed: number;
  activeHosts: Set<string>;
  devices: Map<string, Device>;
  verifications: Map<string, Verification>;
  controller: AbortController;
  expiry?: NodeJS.Timeout;
}

/** 生成扫描已取消或失效的错误提示。 */
export function scanMissing() {
  return new ApiError(404, 'ONVIF_SCAN_NOT_FOUND', 'This scan was canceled or expired. Start a new scan.');
}

/** 将去重后的端口按数值升序排列。 */
export function sortedPorts(ports: Set<number>) {
  return [...ports].sort((a, b) => a - b);
}

/** 优先选择名称标记的主码流，再按分辨率选择。 */
export function primaryProfile(profiles: Profile[]) {
  const named = profiles.find(({ name }) => /主码流|主串流|(?:^|[^a-z])(?:main|primary)(?:[\s_-]*stream|$)/i.test(name ?? ''));
  if (named) return named;
  return profiles.reduce<Profile | undefined>((best, profile) =>
    !best || (profile.width ?? 0) * (profile.height ?? 0) > (best.width ?? 0) * (best.height ?? 0) ? profile : best,
  undefined);
}

/** 生成扫描进度快照，过滤已登记设备和凭据。 */
export function scanView(scan: Scan, registeredHosts?: ReadonlySet<string>) {
  const visible = [...scan.devices.values()].filter(device => !registeredHosts?.has(device.host));
  const devices = visible.map(/** 只返回设备列表允许显示的字段。 */ ({ id, host, onvif, rtspPorts, verifiedRtspPorts }) => {
    const url = onvif?.endpoint.url;
    const port = url ? Number(url.port || (url.protocol === 'https:' ? 443 : 80)) : null;
    return { id, host, port, name: onvif?.name ?? null, status: onvif?.status ?? 'not-detected',
      rtspPorts, verifiedRtspPorts: sortedPorts(verifiedRtspPorts) };
  });
  const currentHost = scan.activeHosts.values().next().value ?? null;
  return { id: scan.id, status: scan.status, completed: scan.completed, total: scan.total, currentHost, devices };
}

/** 校验手填地址是否指向所选设备的已发现端口。 */
export function directAddress(input: unknown, device: Device, allowedNetworks: string[] = []) {
  const address = new URL(validateAddress(input, allowedNetworks));
  const port = Number(address.port || '554');
  if (address.protocol !== 'rtsp:' || address.hostname !== device.host || !device.rtspPorts.includes(port)) {
    throw invalid('The RTSP URL must use the selected device’s IP and a detected RTSP port.');
  }
  if (address.username || address.password || /^rtsp:\/\/[^/?]*@/i.test(String(input).trim())) {
    throw invalid('Enter the RTSP credentials in the separate username and password fields.');
  }
  return address;
}

/** 移除连接凭据后生成可展示的预览地址。 */
export function previewAddress(address: URL) {
  const publicAddress = new URL(address);
  publicAddress.username = '';
  publicAddress.password = '';
  return publicAddress.href;
}

/** 在地址副本中设置取流凭据。 */
export function withCredentials(address: URL, usernamePassword?: Credentials) {
  if (!usernamePassword) return address.href;
  const authenticated = new URL(address);
  authenticated.username = encodeURIComponent(usernamePassword.username);
  authenticated.password = encodeURIComponent(usernamePassword.password);
  return authenticated.href;
}
