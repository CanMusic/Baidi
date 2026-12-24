import { isIPv4 } from 'node:net';
import { invalid, object } from './validation.js';

/** 校验扫描边界和设备网络限制。 */
export function scanRange(input: unknown, allowedNetworks: string[] = []) {
  const { cidr, startIp, endIp, port, rtspPort } = object(input, ['cidr', 'startIp', 'endIp', 'port', 'rtspPort']);
  if (cidr !== undefined && (startIp !== undefined || endIp !== undefined)) {
    throw invalid('Specify a CIDR subnet or a start and end IPv4 address.');
  }
  const { first, last } = cidr === undefined ? addressBounds(startIp, endIp) : cidrBounds(cidr);
  const onvifPort = optionalPort(port);
  const requestedRtspPort = optionalPort(rtspPort);
  const privateBlocks = [[0x0a000000, 0x0affffff], [0xac100000, 0xac1fffff], [0xc0a80000, 0xc0a8ffff]];
  if (!privateBlocks.some(([floor, ceiling]) => first >= floor! && last <= ceiling!)) {
    throw invalid('The scan range must be within a private RFC 1918 IPv4 subnet.');
  }
  if (allowedNetworks.length && !allowedNetworks.some(network => rangeMatchesNetwork(first, last, network))) {
    throw invalid('The scan range is outside the allowed device networks.');
  }
  return { first, size: last - first + 1, port: onvifPort, rtspPorts: requestedRtspPort === undefined ? [554, 8554] : [requestedRtspPort] };
}

/** 确认整个地址范围都位于允许的网络内。 */
function rangeMatchesNetwork(first: number, last: number, network: string) {
  const [address, prefixText] = network.trim().split('/');
  if (!address || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return false;
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  /** 格式化指标值，处理缺失样本。 */
  const value = (host: string) => host.split('.').reduce((result, octet) => result * 256 + Number(octet), 0) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const base = value(address) & mask;
  return (first & mask) === base && (last & mask) === base;
}

/** 计算指定网络前缀对应的地址边界。 */
function cidrBounds(cidr: unknown) {
  if (typeof cidr !== 'string' || cidr.length > 18) throw invalid('Enter a private IPv4 subnet in CIDR notation.');
  const [address, prefix, ...extra] = cidr.trim().split('/');
  if (!address || !isIPv4(address) || !prefix || !/^\d{1,2}$/.test(prefix) || extra.length) {
    throw invalid('Enter a private IPv4 subnet in CIDR notation.');
  }
  const bits = Number(prefix);
  if (bits > 32) throw invalid('The IPv4 CIDR prefix length must be between 0 and 32.');
  const size = 2 ** (32 - bits);
  const first = Math.floor(ipv4Number(address) / size) * size;
  return { first, last: first + size - 1 };
}

/** 将起止地址转换为可迭代的范围。 */
function addressBounds(startIp: unknown, endIp: unknown) {
  const start = typeof startIp === 'string' ? startIp.trim() : '';
  const end = typeof endIp === 'string' ? endIp.trim() : '';
  if (!isIPv4(start)) throw invalid('Enter a valid start IPv4 address.');
  if (!isIPv4(end)) throw invalid('Enter a valid end IPv4 address.');
  const first = ipv4Number(start);
  const last = ipv4Number(end);
  if (first > last) throw invalid('The start IPv4 address must come before or match the end address.');
  return { first, last };
}

/** 将 IPv4 地址转为可比较的数值。 */
function ipv4Number(address: string) {
  return address.split('.').reduce((ip, octet) => ip * 256 + Number(octet), 0);
}

/** 校验可选的端口号。 */
function optionalPort(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw invalid('The port must be an integer between 1 and 65535.');
  }
  return value;
}

/** 根据偏移量生成扫描目标地址。 */
export function hostAt(first: number, offset: number) {
  const ip = first + offset;
  return [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.');
}

/** 列出当前主机需要检查的设备服务地址。 */
export function endpoints(host: string, port?: number) {
  const path = '/onvif/device_service';
  return [new URL('http://' + host + ':' + (port ?? 80) + path), new URL('https://' + host + ':' + (port ?? 443) + path)];
}
