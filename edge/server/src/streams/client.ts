import { DiagnosticFailure, transportFailure } from '../core/diagnostics.js';

/** 构造引擎响应格式错误，避免暴露原始内容。 */
export function invalidResponse() {
  return new DiagnosticFailure('invalid_response', 'ENGINE_INVALID_RESPONSE');
}

export class EngineClient {
  readonly address: URL;
  version: string | null = null;
  private nextVersionCheck = 0;
  private versionRequest?: Promise<string | null>;

  /** 校验媒体引擎地址，拒绝不支持的传输协议。 */
  constructor(address: string) {
    this.address = new URL(address);
    if (!['http:', 'https:'].includes(this.address.protocol)) throw new Error('GO2RTC_URL must use HTTP or HTTPS.');
  }

  /** 断线后立即丢弃版本缓存，使旧请求的响应失效。 */
  resetVersion() {
    this.version = null;
    this.versionRequest = undefined;
    this.nextVersionCheck = 0;
  }

  /** 限制版本查询频率并复用进行中的查询。 */
  refreshVersion() {
    if (this.versionRequest || Date.now() < this.nextVersionCheck) return;
    this.nextVersionCheck = Date.now() + 60_000;
    const request = this.readVersion();
    this.versionRequest = request;
    void request.then(/** 只接受当前连接发起的版本查询结果。 */ version => {
      // 断线前发出的版本请求不能覆盖当前连接的版本。
      if (this.versionRequest !== request) return;
      this.version = version;
      this.versionRequest = undefined;
    });
  }

  /** 读取引擎版本，服务不可用时返回空值。 */
  private async readVersion() {
    try {
      const info = await this.call('GET', undefined, 2500, '/api') as { version?: unknown } | null;
      return typeof info?.version === 'string' ? info.version.trim() || null : null;
    } catch {
      return null;
    }
  }

  /** 在截止时间内请求媒体引擎并转换传输异常。 */
  async call(method: string, query?: Record<string, string>, timeout = 2500, path = '/api/streams', signal?: AbortSignal): Promise<unknown> {
    const url = new URL(path, this.address);
    if (query) url.search = new URLSearchParams(query).toString();
    const deadline = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(url, { method, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new DiagnosticFailure('http', 'ENGINE_HTTP_ERROR', response.status);
      }
      if (method === 'GET') return await response.json();
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof DiagnosticFailure) throw error;
      if (error instanceof SyntaxError) throw invalidResponse();
      throw transportFailure(error, deadline.aborted);
    }
  }
}
