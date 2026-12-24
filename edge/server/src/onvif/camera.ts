import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { ApiError } from '../core/http.js';
import { validateAddress } from '../streams/store.js';
import { type Credentials, httpAuthorization, type SoapTransport, soapEnvelope } from './transport.js';
import { authFault, child, type Element, escapeXml, SCHEMA, soapBody, value } from './xml.js';

const DEVICE = 'http://www.onvif.org/ver10/device/wsdl';
const MEDIA = 'http://www.onvif.org/ver10/media/wsdl';
const MEDIA2 = 'http://www.onvif.org/ver20/media/wsdl';

interface Endpoint {
  url: URL;
  fingerprint?: string;
}

export interface Profile {
  token: string;
  name: string | null;
  encoding: string | null;
  width: number | null;
  height: number | null;
}

interface DeviceInfo {
  name: string | null;
  identity: string;
}

export interface Candidate {
  endpoint: Endpoint;
  name: string | null;
  status: 'confirmed' | 'auth-required';
}

export interface CameraProfiles extends DeviceInfo {
  media: Endpoint;
  namespace: typeof MEDIA | typeof MEDIA2;
  clockOffset: number;
  credentials?: Credentials;
  profiles: Profile[];
}

type OnvifResponse =
  | { state: 'ok'; node: Element }
  | { state: 'auth'; confirmed: boolean }
  | { state: 'unsupported' };

export class CameraClient {
  /** 配置设备请求方式和超时。 */
  constructor(private readonly request: SoapTransport) {}

  /** 检查候选设备的服务能力并识别认证需求。 */
  async discover(url: URL, signal: AbortSignal): Promise<Candidate | undefined> {
    const endpoint: Endpoint = { url };
    const answer = await this.call(endpoint, DEVICE, 'GetDeviceInformation', '', signal);
    if (answer.state === 'ok') {
      return { endpoint, name: deviceInfo(answer.node, url).name, status: 'confirmed' };
    }
    if (answer.state !== 'auth') return;
    if (answer.confirmed) return { endpoint, name: null, status: 'auth-required' };

    // 普通 HTTP 认证挑战不足以确认设备类型，还需要核对 ONVIF 操作结果。
    const time = await this.call(endpoint, DEVICE, 'GetSystemDateAndTime', '', signal);
    if (time.state === 'ok') return { endpoint, name: null, status: 'confirmed' };
    if (time.state === 'auth' && time.confirmed) return { endpoint, name: null, status: 'auth-required' };
  }

  /** 读取选中摄像机的可用媒体配置。 */
  async profiles(candidate: Candidate, credentials: Credentials | undefined, signal: AbortSignal): Promise<CameraProfiles | undefined> {
    const endpoint = candidate.endpoint;
    let clockOffset = 0;
    if (credentials) {
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(900)]);
        const time = await this.call(endpoint, DEVICE, 'GetSystemDateAndTime', '', deadline);
        if (time.state === 'ok') clockOffset = cameraClockOffset(time.node);
      } catch {
        signal.throwIfAborted();
      }
    }
    const auth = { credentials, clockOffset };
    const info = await this.call(endpoint, DEVICE, 'GetDeviceInformation', '', signal, auth);
    if (info.state === 'auth') return authNeeded(credentials);

    const services = await this.call(endpoint, DEVICE, 'GetServices', '<m:IncludeCapability>false</m:IncludeCapability>', signal, auth);
    let media: ReturnType<typeof findMedia>;
    if (services.state === 'ok') media = findMedia(services.node, endpoint);
    if (!media) {
      const capabilities = await this.call(endpoint, DEVICE, 'GetCapabilities', '<m:Category>Media</m:Category>', signal, auth);
      if (capabilities.state === 'ok') {
        const address = value(child(child(capabilities.node, 'Capabilities'), 'Media'), 'XAddr');
        const target = mediaEndpoint(address, endpoint);
        if (target) media = { media: target, namespace: MEDIA };
      } else if (capabilities.state === 'auth') return authNeeded(credentials);
      if (!media && services.state === 'auth') return authNeeded(credentials);
    }

    if (!media) throw unsupported();
    const configs = await this.call(media.media, media.namespace, 'GetProfiles',
      media.namespace === MEDIA2 ? '<m:Type>VideoEncoder</m:Type>' : '', signal, auth);
    if (configs.state === 'auth') return authNeeded(credentials);
    if (configs.state !== 'ok') throw unsupported();

    const profiles = readProfiles(configs.node, media.namespace);
    return {
      ...deviceInfo(info.state === 'ok' ? info.node : undefined, endpoint.url),
      ...media, ...auth, profiles,
    };
  }

  /** 获取指定媒体配置的 RTSP 地址。 */
  async streamUri(camera: CameraProfiles, profile: Profile, signal: AbortSignal) {
    const token = '<m:ProfileToken>' + escapeXml(profile.token) + '</m:ProfileToken>';
    const setup = camera.namespace === MEDIA2 ? '<m:Protocol>RTSP</m:Protocol>' :
      `<m:StreamSetup xmlns:tt="${SCHEMA}"><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></m:StreamSetup>`;
    const answer = await this.call(camera.media, camera.namespace, 'GetStreamUri', setup + token, signal, camera);
    if (answer.state === 'auth') throw authFailed();
    if (answer.state !== 'ok') throw unsupported();
    const uri = value(camera.namespace === MEDIA2 ? answer.node : child(answer.node, 'MediaUri'), 'Uri');
    const address = uri && URL.parse(uri);
    const host = camera.media.url.hostname;
    if (!address || !['rtsp:', 'rtsps:'].includes(address.protocol) ||
      (address.hostname !== host && address.hostname !== '0.0.0.0') ||
      /[#\\\s]/.test(uri!) || address.username || address.password) {
      throw new ApiError(422, 'ONVIF_UNSAFE_URI', 'The camera returned an invalid RTSP URL or a URL for another device.');
    }
    address.hostname = host;
    try {
      return new URL(validateAddress(address.href));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(422, 'ONVIF_UNSAFE_URI', 'The camera returned an invalid RTSP URL or a URL for another device.');
    }
  }

  /** 按操作命名空间构造摄像机请求并解析响应。 */
  private async call(endpoint: Endpoint, namespace: string, operation: string, contents: string, signal: AbortSignal,
    auth?: { credentials?: Credentials; clockOffset: number }): Promise<OnvifResponse> {
    const action = namespace + '/' + operation;
    const credentials = auth?.credentials;
    /** 将数据发送到当前有效连接。 */
    const send = async (body: string, authorization?: string) => {
      signal.throwIfAborted();
      const response = await this.request({ url: endpoint.url, action, body, signal, authorization, fingerprint: endpoint.fingerprint });
      signal.throwIfAborted();
      endpoint.fingerprint ??= response.fingerprint;
      return { ...response, xml: soapBody(response.body) };
    };
    const plain = soapEnvelope(namespace, operation, contents);
    /** 使用设备支持的认证方式发送请求。 */
    const authorized = () => soapEnvelope(namespace, operation, contents, credentials, auth?.clockOffset);
    let response = await send(plain);
    let challenge: string | null = null;
    if (credentials && (response.status === 401 || response.status === 403)) {
      challenge = response.challenge;
      const http = httpAuthorization(challenge, endpoint.url, credentials, plain);
      if (http) response = await send(plain, http);
    }
    if (credentials && authFault(response.xml)) {
      const body = authorized();
      const http = httpAuthorization(response.challenge ?? challenge, endpoint.url, credentials, body);
      response = await send(body, http);
    }
    if (response.status === 401 || response.status === 403 || authFault(response.xml)) {
      return { state: 'auth', confirmed: authFault(response.xml, true) };
    }
    const node = child(response.xml, operation + 'Response', namespace);
    if (node && response.status >= 200 && response.status < 300) return { state: 'ok', node };
    return { state: 'unsupported' };
  }
}

/** 读取摄像机的厂商和型号信息。 */
function deviceInfo(node: Element | undefined, url: URL): DeviceInfo {
  const manufacturer = label(value(node, 'Manufacturer'));
  const model = label(value(node, 'Model'));
  const serial = label(value(node, 'SerialNumber'));
  const stable = serial && !/^(?:0+|1+|12345(?:6789(?:0)?)?|unknown|n\/?a|none|default)$/i.test(serial);
  const identity = stable ?
    ['serial', manufacturer?.toLowerCase() ?? '', model?.toLowerCase() ?? '', serial] : ['address', url.href];
  return {
    name: model ?? manufacturer,
    identity: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
  };
}

/** 从设备服务描述中定位媒体服务。 */
function findMedia(node: Element, endpoint: Endpoint) {
  for (const namespace of [MEDIA, MEDIA2] as const) {
    for (const service of node.children) {
      if (service.name !== 'Service' || value(service, 'Namespace') !== namespace) continue;
      const media = mediaEndpoint(value(service, 'XAddr'), endpoint);
      if (media) return { media, namespace };
    }
  }
}

/** 解析并校验媒体服务地址。 */
function mediaEndpoint(raw: string | undefined, device: Endpoint): Endpoint | undefined {
  if (!raw || raw.length > 2048 || /[#\\\s]/.test(raw)) return;
  const url = URL.parse(raw, device.url);
  if (!url || url.protocol !== device.url.protocol || url.username || url.password ||
    (url.hostname !== device.url.hostname && url.hostname !== '0.0.0.0') || !isIPv4(url.hostname)) return;
  url.hostname = device.url.hostname;
  return { url, fingerprint: device.fingerprint };
}

/** 提取设备返回的码流配置。 */
function readProfiles(node: Element, namespace: string) {
  const profiles: Profile[] = [];
  const tokens = new Set<string>();
  for (const config of node.children) {
    const token = config.token;
    if (config.name !== 'Profiles' || config.namespace !== namespace || !token || token.length > 256 || tokens.has(token)) continue;
    const encoder = child(config, 'VideoEncoderConfiguration') ?? child(child(config, 'Configurations'), 'VideoEncoder');
    const resolution = child(encoder, 'Resolution');
    profiles.push({
      token, name: label(value(config, 'Name')), encoding: label(value(encoder, 'Encoding')),
      width: dimension(value(resolution, 'Width')), height: dimension(value(resolution, 'Height')),
    });
    tokens.add(token);
    if (profiles.length === 128) break;
  }
  return profiles;
}

/** 整理设备或码流的显示名称。 */
function label(input: string | undefined) {
  return input?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100) || null;
}

/** 读取有效的图像宽度或高度。 */
function dimension(input: string | undefined) {
  const number = Number(input);
  return Number.isSafeInteger(number) && number > 0 && number <= 65535 ? number : null;
}

/** 计算设备时钟与本机时钟的偏差。 */
function cameraClockOffset(time: Element) {
  const utc = child(child(time, 'SystemDateAndTime'), 'UTCDateTime');
  if (!utc) return 0;
  const date = child(utc, 'Date');
  const clock = child(utc, 'Time');
  const year = Number(value(date, 'Year'));
  const month = Number(value(date, 'Month'));
  const day = Number(value(date, 'Day'));
  const hour = Number(value(clock, 'Hour'));
  const minute = Number(value(clock, 'Minute'));
  const second = Number(value(clock, 'Second'));
  const stamp = Date.UTC(year, month - 1, day, hour, minute, second);
  return Number.isFinite(stamp) && year >= 2000 && year <= 2100 ? stamp - Date.now() : 0;
}

/** 表示设备拒绝了已提供的凭据。 */
function authFailed() {
  return new ApiError(401, 'ONVIF_AUTH_FAILED', 'Camera authentication failed. Check the ONVIF username and password.');
}

/** 表示设备要求提供认证信息。 */
function authNeeded(credentials?: Credentials) {
  if (credentials) throw authFailed();
  return undefined;
}

/** 报告设备不支持所请求的媒体服务。 */
function unsupported() {
  return new ApiError(422, 'ONVIF_UNSUPPORTED', 'The camera returned no usable ONVIF media service.');
}
