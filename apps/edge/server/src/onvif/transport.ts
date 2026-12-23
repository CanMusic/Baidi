import { createHash, randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { connect } from 'node:tls';
import { escapeXml, MAX_XML_BYTES, SOAP } from './xml.js';

export interface Credentials {
  username: string;
  password: string;
}

interface SoapResponse {
  status: number;
  challenge: string | null;
  body: string;
  fingerprint?: string;
}

interface SoapRequest {
  url: URL;
  action: string;
  body: string;
  signal: AbortSignal;
  authorization?: string;
  fingerprint?: string;
}

export type SoapTransport = (request: SoapRequest) => SoapResponse | Promise<SoapResponse>;

/** 摄像机可能使用自签名证书。复用发现阶段的证书指纹，在发送请求前拒绝证书变化。 */
function deviceConnection(url: URL, signal: AbortSignal, fingerprint: string | undefined,
  onVerified: (certificate: string) => void): NonNullable<RequestOptions['createConnection']> {
  return /** 连接成功或失败后均移除取消监听，交由 HTTP 请求接管套接字。 */ (_options, callback) => {
    const socket = connect({ host: url.hostname, port: Number(url.port || 443), rejectUnauthorized: false });
    const cancel = addAbortListener(signal, () => socket.destroy(signal.reason));
    /** 清除取消监听并通知连接失败。 */
    const failed = (error: Error) => {
      cancel[Symbol.dispose]();
      callback?.(error, socket);
    };
    socket.once('error', failed);
    socket.once('secureConnect', /** 检查设备证书信息。 */ () => {
      const certificate = socket.getPeerCertificate().fingerprint256;
      if (!certificate || (fingerprint && fingerprint !== certificate)) {
        socket.destroy(new Error('ONVIF device certificate changed'));
        return;
      }
      onVerified(certificate);
      socket.removeListener('error', failed);
      cancel[Symbol.dispose]();
      callback?.(null, socket);
    });
    return undefined;
  };
}

/** 在超时和响应大小限制内发送设备请求。 */
export function requestSoap({ url, action, body, signal, authorization, fingerprint }: SoapRequest): Promise<SoapResponse> {
  return new Promise(/** 发送设备请求并限制响应体积。 */ (resolve, reject) => {
    signal.throwIfAborted();
    const headers: Record<string, string> = {
      'Content-Type': 'application/soap+xml; charset=utf-8; action="' + action + '"',
      'Content-Length': String(Buffer.byteLength(body)),
      'SOAPAction': '"' + action + '"',
      'Connection': 'close',
    };
    if (authorization) headers.Authorization = authorization;
    const options: RequestOptions = { method: 'POST', headers, signal };
    const secure = url.protocol === 'https:';
    let peer: string | undefined;
    if (secure) {
      options.createConnection = deviceConnection(url, signal, fingerprint, certificate => { peer = certificate; });
    } else options.agent = false;
    const send = secure ? httpsRequest : httpRequest;
    const req = send(url, options, /** 接收设备响应并转交解析。 */ response => {
      response.once('error', reject);
      const status = response.statusCode ?? 0;
      const challenge = response.headers['www-authenticate'] ?? null;
      if (status >= 300 && status < 400) {
        response.destroy();
        resolve({ status, challenge, body: '', fingerprint: peer });
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on('data', /** 累计响应字节数并执行大小限制。 */ (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_XML_BYTES) response.destroy(new Error('ONVIF SOAP response exceeds limit'));
        else chunks.push(chunk);
      });
      response.once('end', () => resolve({ status, challenge, body: Buffer.concat(chunks).toString('utf8'), fingerprint: peer }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

/** 封装设备协议报文及必要的认证头。 */
export function soapEnvelope(namespace: string, operation: string, contents: string, credentials?: Credentials, clockOffset = 0) {
  const security = credentials ? '<s:Header>' + usernameToken(credentials, clockOffset) + '</s:Header>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="${SOAP}" xmlns:m="${namespace}">${security}<s:Body><m:${operation}>${contents}</m:${operation}></s:Body></s:Envelope>`;
}

/** 构造设备请求使用的用户名认证字段。 */
function usernameToken(credentials: Credentials, clockOffset: number) {
  const nonce = randomBytes(16);
  const created = new Date(Date.now() + clockOffset).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const digest = createHash('sha1').update(nonce).update(created).update(credentials.password).digest('base64');
  const security = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-';
  return `<wsse:Security xmlns:wsse="${security}wssecurity-secext-1.0.xsd" xmlns:wsu="${security}wssecurity-utility-1.0.xsd" s:mustUnderstand="true"><wsse:UsernameToken><wsse:Username>${escapeXml(credentials.username)}</wsse:Username><wsse:Password Type="${security}username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password><wsse:Nonce EncodingType="${security}soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</wsse:Nonce><wsu:Created>${created}</wsu:Created></wsse:UsernameToken></wsse:Security>`;
}

const digestAlgorithms: Record<string, string> = { MD5: 'md5', 'SHA-256': 'sha256', 'SHA-512-256': 'sha512-256' };

/** 生成设备要求的 HTTP 认证头。 */
export function httpAuthorization(challenge: string | null, url: URL, credentials: Credentials, body: string) {
  if (!challenge || /[\x00-\x1f\x7f]/.test(challenge)) return;
  const section = /(?:^|,\s*)Digest\s+/i.exec(challenge);
  if (!section) {
    if (url.protocol === 'https:' && /(?:^|,\s*)Basic\s+/i.test(challenge)) {
      return 'Basic ' + Buffer.from(credentials.username + ':' + credentials.password).toString('base64');
    }
    return;
  }

  const fields = new Map<string, string>();
  const pairs = /\s*([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))\s*(?:,|$)/gy;
  pairs.lastIndex = section.index + section[0].length;
  for (let field = pairs.exec(challenge); field; field = pairs.exec(challenge)) {
    fields.set(field[1]!.toLowerCase(), field[2]?.replace(/\\(.)/g, '$1') ?? field[3]!);
  }
  const realm = fields.get('realm');
  const nonce = fields.get('nonce');
  const algorithm = fields.get('algorithm')?.toUpperCase() ?? 'MD5';
  const hashName = Object.hasOwn(digestAlgorithms, algorithm.replace(/-SESS$/, '')) ? digestAlgorithms[algorithm.replace(/-SESS$/, '')] : undefined;
  const qops = fields.get('qop')?.toLowerCase().split(',').map(qop => qop.trim());
  const qop = qops?.includes('auth') ? 'auth' : qops?.includes('auth-int') ? 'auth-int' : undefined;
  if (realm === undefined || !nonce || !hashName || (qops && !qop)) return;

  /** 按协议要求计算摘要。 */
  const hash = (value: string) => createHash(hashName).update(value).digest('hex');
  const cnonce = randomBytes(12).toString('hex');
  const nc = '00000001';
  const uri = url.pathname + url.search;
  const initial = hash([credentials.username, realm, credentials.password].join(':'));
  const ha1 = algorithm.endsWith('-SESS') ? hash([initial, nonce, cnonce].join(':')) : initial;
  const ha2 = hash(qop === 'auth-int' ? 'POST:' + uri + ':' + hash(body) : 'POST:' + uri);
  const digest = hash((qop ? [ha1, nonce, nc, cnonce, qop, ha2] : [ha1, nonce, ha2]).join(':'));
  /** 转义认证字段中的引号和反斜杠。 */
  const quote = (value: string) => '"' + value.replace(/["\\]/g, '\\$&') + '"';
  const username = /^[\x20-\x7e]+$/.test(credentials.username) ? 'username=' + quote(credentials.username) :
    "username*=UTF-8''" + encodeURIComponent(credentials.username).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  const args = [
    username, 'realm=' + quote(realm), 'nonce=' + quote(nonce),
    'uri=' + quote(uri), 'algorithm=' + algorithm.replace(/-SESS$/, '-sess'), 'response=' + quote(digest),
  ];
  const opaque = fields.get('opaque');
  if (opaque !== undefined) args.push('opaque=' + quote(opaque));
  if (qop) args.push('qop=' + qop, 'nc=' + nc);
  if (qop || algorithm.endsWith('-SESS')) args.push('cnonce=' + quote(cnonce));
  return 'Digest ' + args.join(', ');
}
