import { randomUUID } from 'node:crypto';
import type { StreamStore } from '../streams/store.js';
import type { CameraClient, Candidate } from './camera.js';
import { endpoints, hostAt, type scanRange } from './range.js';
import type { Device, Scan } from './results.js';
import type { RtspProbe } from './rtsp.js';

type Range = ReturnType<typeof scanRange>;
const SCAN_PARALLELISM = 48;

/** 收集已登记的主机，避免重复显示。 */
export function registeredHosts(store: StreamStore) {
  const hosts = new Set<string>();
  for (const { rtspUrl } of store.all()) {
    const hostname = URL.parse(rtspUrl)?.hostname;
    if (hostname) hosts.add(hostname);
  }
  return hosts;
}

/** 按并发上限处理扫描范围内的主机。 */
export async function scanHosts(scan: Scan, range: Range, registeredHosts: ReadonlySet<string>,
  client: CameraClient, probe: RtspProbe, timeout = 850) {
  const signal = scan.controller.signal;
  let next = 0;
  /** 在并发限制内依次处理待检查的主机。 */
  const worker = async () => {
    while (!signal.aborted && next < range.size) {
      const host = hostAt(range.first, next++);
      if (!registeredHosts.has(host)) {
        scan.activeHosts.add(host);
        try {
          const device = await scanHost(host, range, signal, client, probe, timeout);
          if (signal.aborted) return;
          if (device) scan.devices.set(device.id, device);
        } finally {
          scan.activeHosts.delete(host);
        }
      }
      scan.completed++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCAN_PARALLELISM, range.size) }, worker));
}

/** 收集单台设备的服务信息和媒体端口。 */
async function scanHost(host: string, range: Range, signal: AbortSignal,
  client: CameraClient, probe: RtspProbe, timeout: number): Promise<Device | undefined> {
  /** 为操作设置超时及取消条件。 */
  const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let onvif: Candidate | undefined;
  for (const url of endpoints(host, range.port)) {
    if (signal.aborted) return;
    const candidate = await client.discover(url, deadline()).catch(() => undefined);
    if (candidate?.status === 'confirmed') {
      onvif = candidate;
      break;
    }
    onvif ??= candidate;
  }
  const rtspPorts: number[] = [];
  for (const port of range.rtspPorts) {
    if (signal.aborted) return;
    if (await probe(host, port, deadline()).catch(() => false)) rtspPorts.push(port);
  }
  if (!onvif && !rtspPorts.length) return;
  return { id: randomUUID(), host, onvif, rtspPorts, verifiedRtspPorts: new Set(), busy: false, profiles: new Map() };
}
