import { getSystemErrorMap } from 'node:util';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';

export const service = 'edge';
const safeCodes = new Set([...Array.from(getSystemErrorMap().values(), pair => pair[0]),
  'ERR_LOG_LEVEL', 'ERR_SQLITE_ERROR', 'ERR_INVALID_URL', 'FST_ERR_DUPLICATED_ROUTE', 'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
const levels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];

/** 仅保留可验证的错误码和调用位置。异常首行可能含完整 URL、SQL 或用户输入。 */
export function diagnostic(error: unknown) {
  const cause = error instanceof Error ? error : undefined;
  const code = cause && 'code' in cause ? String(cause.code) : '';
  // 使用系统错误码白名单，避免把设备返回的任意字符串当作错误码输出。
  const stack = cause?.stack?.split('\n').slice(1).flatMap(/** 仅提取调用位置，丢弃异常正文。 */ line => {
    const frame = /^\s+at .*[/]([\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?$/.exec(line);
    return frame ? [frame[1]] : [];
  }).slice(0, 8);
  return {
    name: cause instanceof TypeError ? 'TypeError' : cause instanceof SyntaxError ? 'SyntaxError' : 'Error',
    code: safeCodes.has(code) ? code : 'INTERNAL_ERROR',
    stack,
  };
}

/** 统一框架和应用的输出格式，禁止序列化请求对象和凭据。 */
export function loggerOptions(level = process.env.LOG_LEVEL ?? 'info'): FastifyServerOptions['logger'] {
  if (!levels.includes(level)) throw Object.assign(new Error('Invalid LOG_LEVEL.'), { code: 'ERR_LOG_LEVEL' });
  return {
    level, base: { service }, messageKey: 'message',
    redact: { paths: ['req', 'res', 'headers', 'password', 'token', 'secret', 'authorization', 'session', 'rtspUrl',
      '*.password', '*.token', '*.secret', '*.authorization', '*.session', '*.rtspUrl'], remove: true },
    serializers: {
      /** 将框架异常转换为不含原始正文的安全摘要。 */
      err: error => {
        const info = diagnostic(error);
        return { type: info.name, message: info.code, stack: info.stack?.join('\n') ?? '' };
      },
      error: diagnostic,
    },
    formatters: {
      /** 将日志等级写为可检索的英文名称。 */
      level: label => ({ level: label }),
      /** 从事件标识确定模块，兼容已有的操作标识。 */
      log(fields) {
        const event = String(fields.event ?? fields.operation ?? 'http.framework');
        return { module: event.split('.')[0], event, ...fields };
      },
    },
  };
}

type Fault = { reason: string; since: number; last: number; retries: number };

/** 按故障来源保存首报时间。持续失败时只在跨过汇总窗口后输出累计重试次数。 */
export class Faults {
  private readonly active = new Map<string, Fault>();
  /** 使用可替换的时钟统计故障时长。 */
  constructor(private readonly now = Date.now) {}

  /** 首次失败或原因改变时立即上报，相同原因每五分钟汇总一次。 */
  fail(key: string, reason: string) {
    const now = this.now();
    const previous = this.active.get(key);
    if (!previous || previous.reason !== reason) {
      this.active.set(key, { reason, since: previous?.since ?? now, last: now, retries: 0 });
      return { retries: 0 };
    }
    previous.retries++;
    if (now - previous.last < 300_000) return;
    previous.last = now;
    return { retries: previous.retries, durationMs: now - previous.since };
  }

  /** 返回故障持续时间及重试次数，并清除该资源的计数。 */
  recover(key: string) {
    const fault = this.active.get(key);
    if (!fault) return;
    this.active.delete(key);
    return { retries: fault.retries, durationMs: this.now() - fault.since };
  }
}

/** 判断是否属于需要单独观测的第三方直播接口。 */
function integrationRoute(route: string) {
  return route === '/api/live/token' || route === '/api/live/sources' ||
    route === '/api/live/sessions' || route.startsWith('/api/live/sessions/');
}

/** 记录第三方接口失败和恢复，按方法与路由模板合并重复故障。 */
function monitorIntegration(
  app: FastifyInstance, faults: Faults,
  context: { requestId: string; method: string; route: string; status: number },
) {
  // 计数键只包含固定路由模板和方法，避免保存凭据或为每个会话分配计数器。
  const { method, route, status } = context;
  const key = method + ' ' + route;
  if (status >= 200 && status < 300) {
    const restored = faults.recover(key);
    if (restored) app.log.info({ event: 'integrations.recovered', ...context, ...restored }, 'Third-party live API recovered');
    return;
  }
  // 服务端异常由统一错误处理器记录，避免同一请求重复告警。
  if (status < 400 || status >= 500) return;
  const report = faults.fail(key, String(status));
  if (!report) return;
  const denied = status === 401 || status === 403 || (route === '/api/live/token' && status === 400);
  const event = denied ? 'integrations.denied' : 'integrations.failed';
  app.log.warn({ event, ...context, ...report }, denied ? 'Third-party authorization failed' : 'Third-party live API request failed');
}

/** 只使用路由模板，避免记录实际路径、查询参数或请求体。 */
export function monitorRequests(app: FastifyInstance, now = Date.now) {
  const integrationFaults = new Faults(now);
  app.addHook('onResponse', /** 排除正常高频请求，按路由和状态记录异常。 */ async (request, reply) => {
    const route = request.routeOptions.url;
    if (!route) return;
    const context = { requestId: request.id, method: request.method, route, status: reply.statusCode };
    if (reply.statusCode === 403 && route.startsWith('/api/auth/')) {
      app.log.warn({ event: 'auth.denied', ...context }, 'Account action denied');
      return;
    }
    if (route.startsWith('/api/integrations/') && request.method !== 'GET' && reply.statusCode < 400) {
      app.log.info({ event: 'integrations.change', ...context }, 'Application configuration updated');
    } else if (integrationRoute(route)) {
      monitorIntegration(app, integrationFaults, context);
    } else if (reply.elapsedTime >= 5000 && !route.startsWith('/api/live/')) {
      app.log.warn({ event: 'http.slow', ...context, durationMs: Math.round(reply.elapsedTime) }, 'Request took more than five seconds');
    }
  });
}
