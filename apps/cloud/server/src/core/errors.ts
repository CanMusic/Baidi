import type { FastifyInstance } from 'fastify';
import { ApiError } from './http.js';
import { diagnostic } from './logger.js';

/** 将业务错误、请求格式错误和未预期异常分别转换为安全响应。 */
export function registerErrors(app: FastifyInstance) {
  app.setErrorHandler(/** 隔离内部异常并保留请求标识。 */ (error, request, reply) => {
    if (error instanceof ApiError) {
      // 分片轮询会反复遇到同一故障。推流模块已按来源记录离线、缓存和恢复事件。
      const hlsPolling = request.routeOptions.url?.startsWith('/api/live/hls/') &&
        ['STREAM_PENDING', 'SOURCE_OFFLINE', 'SOURCE_UNAVAILABLE', 'CACHE_FULL', 'UNSUPPORTED_VIDEO'].includes(error.code);
      if (error.status >= 500 && !hlsPolling) {
        app.log.warn({ event: 'http.unavailable', route: request.routeOptions.url, requestId: request.id,
          code: error.code, status: error.status }, '服务暂时无法完成请求');
      }
      if (error.status === 503) reply.header('Retry-After', '2');
      return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'INVALID_REQUEST', message: '请求格式或大小无效' } });
    }
    request.log.error({
      event: 'http.failed', exception: diagnostic(error), route: request.routeOptions.url, requestId: request.id,
    }, 'Cloud 请求处理失败');
    return reply.code(500).header('X-Request-Id', request.id)
      .send({ error: { code: 'INTERNAL_ERROR', message: '请求处理失败' } });
  });
}
