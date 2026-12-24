import type { FastifyRequest } from 'fastify';

type FailureKind = 'timeout' | 'http' | 'invalid_response' | 'transport' | 'missing_media' | 'internal' | 'configuration';

export class DiagnosticFailure extends Error {
  /** 保留允许记录的故障类型和状态码。 */
  constructor(readonly kind: FailureKind, readonly code: string, readonly httpStatus?: number) {
    super(code);
  }
}

const safeErrorCodes = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EISDIR',
  'ENETUNREACH', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTFOUND', 'EPERM', 'EPIPE', 'EROFS', 'ETIMEDOUT',
  'ERR_INVALID_URL', 'ERR_OSSL_PEM_NO_START_LINE', 'ERR_OSSL_X509_KEY_VALUES_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_PEM_LIB', 'ERR_SQLITE_ERROR', 'FST_ERR_PLUGIN_TIMEOUT', 'FST_ERR_DUPLICATED_ROUTE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** 只保留已知错误码，必要时检查底层异常。 */
function knownErrorCode(error: unknown) {
  const direct = error instanceof Error && 'code' in error ? error.code : undefined;
  if (typeof direct === 'string' && safeErrorCodes.has(direct)) return direct;
  const cause = error instanceof Error && error.cause;
  const nested = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  if (typeof nested === 'string' && safeErrorCodes.has(nested)) return nested;
  return undefined;
}

/** 提取允许写入日志的错误类别和状态码。 */
export function failureDetails(error: unknown) {
  if (error instanceof DiagnosticFailure) {
    return { kind: error.kind, code: error.code, httpStatus: error.httpStatus };
  }
  return { kind: 'internal', code: knownErrorCode(error) ?? 'INTERNAL_ERROR' };
}

/** 区分请求超时和其他传输故障。 */
export function transportFailure(error: unknown, timedOut: boolean) {
  const code = knownErrorCode(error);
  if (timedOut || code?.endsWith('TIMEOUT') || code === 'ETIMEDOUT') {
    return new DiagnosticFailure('timeout', code ?? 'ENGINE_TIMEOUT');
  }
  return new DiagnosticFailure('transport', code ?? 'ENGINE_TRANSPORT_FAILED');
}

/** 提取请求关联标识、方法和路由模板。 */
export function requestContext(request: FastifyRequest) {
  return { requestId: request.id, method: request.method, route: request.routeOptions.url ?? 'unknown' };
}
