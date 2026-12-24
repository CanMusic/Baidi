import { registeredHosts, scanHosts } from './scanner.js';
import { directAddress, previewAddress, primaryProfile, scanMissing, scanView, sortedPorts, withCredentials,
  type Device, type Scan, type Verification } from './results.js';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { failureDetails } from '../core/diagnostics.js';
import { ApiError } from '../core/http.js';
import { type OnvifSource, type Stream, type StreamStore, validateAddress } from '../streams/store.js';
import { CameraClient } from './camera.js';
import { scanRange } from './range.js';
import { probeRtsp, type RtspProbe } from './rtsp.js';
import { requestSoap, type Credentials, type SoapTransport } from './transport.js';
import { credentials, id, invalid, object, transport } from './validation.js';

const MAX_RUNNING_SCANS = 2;
const MAX_SCANS = 8;
const MAX_OPERATIONS = 8;
const SCAN_IDLE_MS = 30_000;
const SCAN_RESULTS_TTL_MS = 600_000;
const DEFAULT_CREDENTIALS: Credentials[] = ['admin', 'shgbit1234', 'password', 'Admin123']
  .map(password => ({ username: 'admin', password }));

export interface OnvifOptions {
  request?: SoapTransport;
  probeRtsp?: RtspProbe;
  requestTimeoutMs?: number;
  operationTimeoutMs?: number;
  scanIdleMs?: number;
  ttlMs?: number;
  allowedNetworks?: string[];
}

type Range = ReturnType<typeof scanRange>;
type VerifyVideo = (source: Pick<Stream, 'transport' | 'rtspUrl'>, signal: AbortSignal) => Promise<Buffer>;
type OperationStage = 'profiles' | 'auto-preview' | 'verify';

export class OnvifService {
  private readonly client: CameraClient;
  private readonly probeRtsp: RtspProbe;
  private readonly scans = new Map<string, Scan>();
  private readonly tasks = new Set<Promise<unknown>>();
  private operations = 0;
  private closed = false;

  /** 设置摄像机访问方式和探测参数。 */
  constructor(private readonly store: StreamStore, private readonly verifyVideo: VerifyVideo,
    private readonly logger: FastifyBaseLogger, private readonly options: OnvifOptions = {}) {
    this.client = new CameraClient(options.request ?? requestSoap);
    this.probeRtsp = options.probeRtsp ?? probeRtsp;
  }

  /** 创建扫描任务并启动后台检查。 */
  start(input: unknown) {
    const range = scanRange(input, this.options.allowedNetworks);
    if (this.closed || this.scans.size >= MAX_SCANS ||
      [...this.scans.values()].filter(scan => scan.status === 'running').length >= MAX_RUNNING_SCANS) {
      throw new ApiError(409, 'ONVIF_BUSY', 'Too many scans are running. Cancel an existing scan or try again shortly.');
    }
    const scan: Scan = {
      id: randomUUID(), status: 'running', total: range.size, completed: 0,
      activeHosts: new Set(), devices: new Map(), verifications: new Map(), controller: new AbortController(),
    };
    this.scans.set(scan.id, scan);
    this.expireAfter(scan, this.options.scanIdleMs ?? SCAN_IDLE_MS);
    this.track(this.scan(scan, range));
    return scanView(scan);
  }

  /** 返回当前扫描进度并延长任务保留时间。 */
  get(scanId: string) {
    const scan = this.requireScan(scanId);
    if (scan.status === 'running') this.expireAfter(scan, this.options.scanIdleMs ?? SCAN_IDLE_MS);
    return scanView(scan, registeredHosts(this.store));
  }

  /** 取消扫描并释放任务资源。 */
  cancel(scanId: string) {
    const scan = this.requireScan(scanId);
    this.clear(scan);
    this.logger.info({ event: 'onvif.cancelled', scanId }, 'Device scan canceled');
  }

  /** 读取选中摄像机的可用媒体配置。 */
  async profiles(scanId: string, input: unknown) {
    const fields = object(input, ['deviceId', 'credentials']);
    const usernamePassword = credentials(fields.credentials);
    return this.operation('profiles', scanId, id(fields.deviceId), /** 检查设备认证和媒体配置。 */ async (scan, device, signal) => {
      const candidate = device.onvif;
      if (!candidate) throw new ApiError(404, 'ONVIF_DEVICE_NOT_FOUND', 'No ONVIF service was found on the selected device.');
      device.camera = undefined;
      device.profiles.clear();
      this.invalidateVerification(scan, device.id, verification => !!verification.source);
      const camera = await this.client.profiles(candidate, usernamePassword, signal);
      if (!camera) return { requiresAuth: true, profiles: [] };
      const view = [];
      const hasManualSources = this.store.hasManualSources();
      const legacyDeadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      for (const profile of camera.profiles) {
        const profileId = randomUUID();
        device.profiles.set(profileId, profile);
        const source = { identity: camera.identity, profile: profile.token };
        let addedToken = this.store.existingOnvif(source);
        if (!addedToken && hasManualSources && !legacyDeadline.aborted) {
          try {
            const address = await this.client.streamUri(camera, profile, legacyDeadline);
            addedToken = this.store.existingOnvif(source, address.href);
          } catch {
            signal.throwIfAborted();
            // 查询失败时，后续验证仍会再次检查所选地址。
          }
        }
        const { name, encoding, width, height } = profile;
        view.push({ id: profileId, name, encoding, width, height, addedToken: addedToken ?? null });
      }
      signal.throwIfAborted();
      device.camera = camera;
      candidate.status = 'confirmed';
      candidate.name = camera.name;
      return { requiresAuth: false, profiles: view };
    });
  }

  /** 为发现的设备选择主码流并获取预览。 */
  async autoPreview(scanId: string, input: unknown) {
    const fields = object(input, ['deviceId']);
    return this.operation('auto-preview', scanId, id(fields.deviceId), /** 为主码流请求预览并保存验证结果。 */ async (scan, device, signal) => {
      const candidate = device.onvif;
      if (!candidate) throw new ApiError(404, 'ONVIF_DEVICE_NOT_FOUND', 'No ONVIF service was found on the selected device.');
      let camera = await this.client.profiles(candidate, undefined, signal);
      if (!camera) {
        for (const usernamePassword of DEFAULT_CREDENTIALS) {
          try {
            camera = await this.client.profiles(candidate, usernamePassword, signal);
            if (camera) break;
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'ONVIF_AUTH_FAILED') throw error;
          }
        }
      }
      if (!camera) return { requiresAuth: true, preview: null };

      device.camera = camera;
      device.profiles.clear();
      for (const profile of camera.profiles) device.profiles.set(randomUUID(), profile);
      candidate.status = 'confirmed';
      candidate.name = camera.name;
      const profile = primaryProfile(camera.profiles);
      if (!profile) return { requiresAuth: false, preview: null };

      const source = { identity: camera.identity, profile: profile.token };
      const address = await this.client.streamUri(camera, profile, signal);
      if (this.options.allowedNetworks?.length) validateAddress(address.href, this.options.allowedNetworks);
      this.store.ensureNewOnvif(source, address.href);
      const rtspAddress = previewAddress(address);
      const rtspUrl = withCredentials(address, camera.credentials);
      const result = await this.captureVerification(scan, device, address,
        { source, address: rtspAddress, rtspUrl, transport: 'tcp' }, signal);
      const key = source.identity + ':' + source.profile;
      const suffix = createHash('sha256').update(key).digest('hex').slice(0, 10);
      return {
        requiresAuth: false,
        preview: {
          ...result,
          name: [camera.name ?? device.host, profile.name].filter(Boolean).join(' ').slice(0, 100),
          token: ['onvif', device.host.replaceAll('.', '-'), suffix].join('-'),
          rtspAddress,
        },
      };
    });
  }

  /** 验证设备的实际取流能力。 */
  async verify(scanId: string, input: unknown) {
    const fields = object(input, ['deviceId', 'profileId', 'rtspUrl', 'transport', 'rtspCredentials']);
    if ((fields.profileId === undefined) === (fields.rtspUrl === undefined)) {
      throw invalid('Select an ONVIF stream or enter an RTSP URL.');
    }
    const selected = fields.profileId === undefined ? undefined : id(fields.profileId);
    const protocol = transport(fields.transport);
    const rtspCredentials = credentials(fields.rtspCredentials, true);
    return this.operation('verify', scanId, id(fields.deviceId), /** 根据连接模式生成待验证地址。 */ async (scan, device, signal) => {
      let source: OnvifSource | undefined;
      let address: URL;
      let name: string;
      let usernamePassword = rtspCredentials;
      if (selected) {
        const profile = device.profiles.get(selected);
        const camera = device.camera;
        if (!profile || !camera) throw new ApiError(404, 'ONVIF_PROFILE_NOT_FOUND', 'This stream profile was not found. Load the media profiles again.');
        source = { identity: camera.identity, profile: profile.token };
        this.invalidateVerification(scan, device.id, verification => verification.source?.profile === profile.token);
        address = await this.client.streamUri(camera, profile, signal);
        if (this.options.allowedNetworks?.length) validateAddress(address.href, this.options.allowedNetworks);
        usernamePassword ??= camera.credentials;
        name = [camera.name ?? device.host, profile.name].filter(Boolean).join(' ').slice(0, 100);
      } else {
        address = directAddress(fields.rtspUrl, device, this.options.allowedNetworks);
        this.invalidateVerification(scan, device.id, verification => !verification.source && verification.address === address.href);
        name = device.onvif?.name ?? device.host;
      }
      const rtspAddress = previewAddress(address);
      const rtspUrl = withCredentials(address, usernamePassword);
      if (source) this.store.ensureNewOnvif(source, rtspUrl);
      else this.store.ensureNewRtsp(rtspUrl);
      const result = await this.captureVerification(scan, device, address,
        { source, address: rtspAddress, rtspUrl, transport: protocol }, signal);
      const key = source ? source.identity + ':' + source.profile : rtspAddress;
      const suffix = createHash('sha256').update(key).digest('hex').slice(0, 10);
      const token = [source ? 'onvif' : 'rtsp', device.host.replaceAll('.', '-'), suffix].join('-');
      return { ...result, name, token, rtspAddress };
    });
  }

  /** 校验验证结果与设备的绑定关系后保存视频源。 */
  save(scanId: string, input: unknown) {
    const { verificationId, ...change } = object(input, ['verificationId', 'token', 'name', 'enabled', 'pullMode']);
    const scan = this.requireScan(scanId);
    const verification = scan.verifications.get(id(verificationId));
    if (verification?.savedToken) {
      throw new ApiError(409, 'ONVIF_DUPLICATE', 'This profile was already added to stream ' + verification.savedToken);
    }
    if (!verification?.rtspUrl) {
      throw new ApiError(409, 'ONVIF_VERIFICATION_REQUIRED', 'Video verification expired. Verify the stream again.');
    }
    const { source, rtspUrl, transport } = verification;
    if (!source) this.store.ensureNewRtsp(rtspUrl);
    const stream = source ? this.store.createOnvif(change, source, rtspUrl, transport) :
      this.store.create({ ...change, rtspUrl, transport });
    verification.savedToken = stream.token;
    verification.rtspUrl = undefined;
    this.logger.info({ event: 'onvif.added', sourceId: stream.token }, 'Discovered stream added');
    return stream;
  }

  /** 取消扫描并等待所有设备操作结束。 */
  async close() {
    this.closed = true;
    for (const scan of this.scans.values()) this.clear(scan);
    await Promise.allSettled(this.tasks);
  }

  /** 所有探测完成后切换到结果保留期限，取消的任务不再发布结果。 */
  private async scan(scan: Scan, range: Range) {
    const signal = scan.controller.signal;
    await scanHosts(scan, range, registeredHosts(this.store), this.client, this.probeRtsp, this.options.requestTimeoutMs);
    if (signal.aborted) return;
    scan.status = 'completed';
    this.expireAfter(scan, this.options.ttlMs ?? SCAN_RESULTS_TTL_MS);
    this.logger.info({ event: 'onvif.completed', scanId: scan.id, status: scan.status, completed: scan.completed, total: scan.total, devices: scan.devices.size }, 'Device scan finished');
  }

  /** 保存与当前设备和连接参数绑定的验证结果。 */
  private async captureVerification(scan: Scan, device: Device, endpoint: URL,
    verification: Omit<Verification, 'deviceId' | 'savedToken'> & { rtspUrl: string }, signal: AbortSignal) {
    const { rtspUrl, transport } = verification;
    const preview = await this.verifyVideo({ rtspUrl, transport }, signal);
    signal.throwIfAborted();
    device.verifiedRtspPorts.add(Number(endpoint.port || (endpoint.protocol === 'rtsps:' ? 322 : 554)));
    const verificationId = randomUUID();
    scan.verifications.set(verificationId, { deviceId: device.id, ...verification });
    return { verificationId, previewJpeg: preview.toString('base64'), verifiedRtspPorts: sortedPorts(device.verifiedRtspPorts) };
  }

  /** 限制并发操作并统一处理取消和超时。 */
  private operation<T>(stage: OperationStage, scanId: string, deviceId: string,
    work: (scan: Scan, device: Device, signal: AbortSignal) => Promise<T>) {
    const scan = this.requireScan(scanId);
    const device = scan.devices.get(deviceId);
    if (!device) throw new ApiError(404, 'ONVIF_DEVICE_NOT_FOUND', 'The device is not in these scan results.');
    if (device.busy || this.operations >= MAX_OPERATIONS) {
      throw new ApiError(409, 'ONVIF_BUSY', 'A device operation is already in progress. Try again shortly.');
    }
    const deadline = AbortSignal.timeout(this.options.operationTimeoutMs ?? 26000);
    const signal = AbortSignal.any([scan.controller.signal, deadline]);
    this.operations++;
    device.busy = true;
    const result = work(scan, device, signal).catch(/** 区分扫描取消与设备访问故障。 */ error => {
      if (scan.controller.signal.aborted) throw scanMissing();
      if (deadline.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        this.logger.info({ event: 'onvif.timeout', stage, scanId, deviceId, failure: { kind: 'timeout', code: 'ONVIF_TIMEOUT' } }, 'Device connection timed out');
        throw new ApiError(504, 'ONVIF_TIMEOUT', 'Timed out connecting to the camera or receiving video.');
      }
      if (error instanceof ApiError) throw error;
      this.logger.info({ event: 'onvif.failed', stage, scanId, deviceId, failure: failureDetails(error) }, 'Device connection failed');
      throw new ApiError(502, 'ONVIF_UNREACHABLE', 'Could not connect to the camera. Check the network and camera status.');
    }).finally(/** 释放设备和任务并发名额。 */ () => { device.busy = false; this.operations--; });
    this.track(result);
    return result;
  }

  /** 登记异步任务以便关闭时等待完成。 */
  private track(task: Promise<unknown>) {
    this.tasks.add(task);
    /** 解除已结束任务的跟踪。 */
    const remove = () => this.tasks.delete(task);
    void task.then(remove, remove);
  }

  /** 检查扫描任务是否存在且未失效。 */
  private requireScan(scanId: string) {
    const scan = this.scans.get(scanId);
    if (!scan) throw scanMissing();
    return scan;
  }

  /** 安排回收空闲或已经完成的扫描任务。 */
  private expireAfter(scan: Scan, milliseconds: number) {
    clearTimeout(scan.expiry);
    scan.expiry = setTimeout(/** 回收过期扫描任务并记录取消原因。 */ () => {
      this.clear(scan);
      if (scan.status === 'running') this.logger.info({ event: 'onvif.expired', scanId: scan.id }, 'Device scan expired while waiting for a status request');
    }, milliseconds);
    scan.expiry.unref();
  }

  /** 取消任务并清理计时器和临时状态。 */
  private clear(scan: Scan) {
    clearTimeout(scan.expiry);
    scan.controller.abort();
    scan.verifications.clear();
    scan.devices.clear();
    this.scans.delete(scan.id);
  }

  /** 清除与已变更参数关联的验证结果。 */
  private invalidateVerification(scan: Scan, deviceId: string, match: (verification: Verification) => boolean) {
    for (const [key, verification] of scan.verifications) {
      if (verification.deviceId === deviceId && match(verification)) scan.verifications.delete(key);
    }
  }
}
