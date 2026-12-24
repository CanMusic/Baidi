import type { FastifyInstance } from 'fastify';
import { diagnostic } from './logger.js';
import { ApiError } from './http.js';
import { requestContext, failureDetails } from './diagnostics.js';

/** 只向调用者返回业务错误和请求标识，在服务端保留脱敏后的诊断信息。 */
export function registerErrors(app: FastifyInstance) {
  app.setErrorHandler(/** 将业务错误和未预期异常转换为安全的响应。 */ (error, request, reply) => {
    if (error instanceof ApiError) {
      if (error.status >= 501) {
        app.log.warn({ event: 'http.unavailable', route: request.routeOptions.url, requestId: request.id,
          code: error.code, status: error.status }, 'The server could not complete the request.');
      }
      if (error.status === 500) {
        app.log.error({ event: 'http.failed', ...requestContext(request), ...failureDetails(error), exception: diagnostic(error) }, 'Management request failed');
        void reply.header('X-Request-Id', request.id);
      }
      void reply.code(error.status).send({ error: { code: error.code, message: error.message } });
      return;
    }
    const statusCode = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      void reply.code(statusCode).send({ error: { code: 'INVALID_REQUEST', message: 'Invalid request format.' } });
      return;
    }
    app.log.error({ event: 'http.failed', ...requestContext(request), ...failureDetails(error), exception: diagnostic(error) }, 'Management request failed');
    void reply.header('X-Request-Id', request.id).code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'The server could not process the request.' } });
  });
}
