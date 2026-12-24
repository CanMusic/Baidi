import type { FastifyInstance } from 'fastify';
import { diagnostic } from '../core/logger.js';
import { readSessionCookie } from './routes.js';
import type { AuthStore } from './store.js';

/** 记录管理端写操作。认证及直播模块自行记录的操作不重复写入。 */
export function registerAudit(app: FastifyInstance, auth: AuthStore) {
  app.addHook('onResponse', /** 按管理操作记录审计，排除已单独审计的路由。 */ async (request, reply) => {
    if (!request.url.startsWith('/api/') || request.url.startsWith('/api/health')) return;
    const method = request.method;
    const statusCode = reply.statusCode;
    const route = request.routeOptions.url ?? '/api/unknown';
    if (route === '/api/auth/bootstrap' && statusCode === 201) return; // 初始化流程已使用新管理员身份记录审计。
    if (['/api/auth/login', '/api/auth/logout', '/api/auth/users', '/api/auth/users/:id', '/api/auth/users/:id/reset'].includes(route)) return;
    if (['GET', 'HEAD', 'OPTIONS'].includes(method) || route.startsWith('/api/live/')) return;
    const action = route.startsWith('/api/auth/')
      ? 'auth.' + route.split('/').filter(Boolean).slice(2).join('.')
      : method.toLowerCase() + ':' + route;
    try {
      const sessionToken = readSessionCookie(request);
      const user = sessionToken ? auth.findSession(sessionToken) : undefined;
      auth.audit({
        actorId: user?.id,
        action,
        target: route,
        source: request.ip,
        outcome: statusCode < 400 ? 'success' : 'failure',
      });
    } catch (error) {
      app.log.error({ event: 'audit.write.failed', exception: diagnostic(error) }, 'Could not write the security audit entry');
    }
  });
}
