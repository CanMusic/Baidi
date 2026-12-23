import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, jsonObject } from '../core/http.js';
import { AuthStore } from './store.js';

const sessionCookie = 'webrtsp_cloud_session';

interface AuthRouteOptions {
  secureCookies: boolean;
  cookiePath?: string;
  onLogout?: (token: string) => void;
}

/** 注册账号初始化、登录和会话管理接口。 */
export function authRoutes(app: FastifyInstance, auth: AuthStore, options: AuthRouteOptions) {
  app.addHook('onRequest', /** 阻止缓存账号和会话信息。 */ async (request, reply) => {
    if (request.url.startsWith('/api/auth/')) void reply.header('Cache-Control', 'no-store');
  });

  /** 读取管理员初始化和会话状态。 */
  app.get('/api/auth/status', async request => {
    const token = readSessionCookie(request);
    const user = token ? auth.findSession(token) : undefined;
    return {
      initialized: auth.initialized,
      user,
      csrfToken: token && user ? auth.csrfToken(token) : undefined,
      bootstrapAvailable: !auth.initialized,
    };
  });

  /** 首次创建管理员并建立会话。 */
  app.post('/api/auth/bootstrap', async (request, reply) => {
    if (auth.initialized) throw new ApiError(409, 'BOOTSTRAP_CLOSED', '首次账号初始化不可用');
    const input = jsonObject(request.body);
    const username = stringField(input.username, '账号');
    const password = stringField(input.password, '密码');
    const account = await auth.bootstrap(username, password);
    const session = auth.createSession(account.id);
    auth.audit({ actorId: account.id, action: 'auth.bootstrap', target: account.username, source: request.ip, outcome: 'success' });
    setCookie(reply, sessionCookie, session.token, Math.floor((session.expiresAt - Date.now()) / 1000), options);
    void reply.header('Cache-Control', 'no-store').code(201);
    return { user: auth.findSession(session.token), csrfToken: session.csrfToken };
  });

  loginRoute(app, auth, options);
  accountRoutes(app, auth, options);
}

/** 注册登录接口，在同一次请求内完成冻结检查、审计和会话签发。 */
function loginRoute(app: FastifyInstance, auth: AuthStore, options: AuthRouteOptions) {
  /** 校验管理员凭据和冻结状态。 */
  app.post('/api/auth/login', async (request, reply) => {
    const input = jsonObject(request.body);
    const username = stringField(input.username, '账号');
    const source = request.ip;

    /** 检查账号和来源是否受到登录限制。 */
    function checkLocked() {
      if (!auth.isLocked(username, source)) return;
      auth.audit({ action: 'auth.login', target: username, source, outcome: 'locked' });
      throw loginLocked();
    }

    checkLocked();
    const account = await auth.verifyCredentials(username, stringField(input.password, '密码'));
    // 密码校验期间其他请求可能更新失败计数，因此需要再次检查冻结状态。
    checkLocked();
    if (!account) {
      const failure = auth.recordFailure(username, source);
      auth.audit({ action: 'auth.login', target: username, source, outcome: 'failure' });
      app.log.warn({ event: failure.lockedUntil ? 'auth.locked' : 'auth.failed', requestId: request.id },
        failure.lockedUntil ? '登录失败次数达到上限，已冻结' : '账号或密码无效');
      if (failure.lockedUntil) throw loginLocked();
      return reply.code(401).send({ error: { code: 'LOGIN_FAILED', message: '账号或密码无效' } });
    }

    auth.clearAccountFailures(username);
    auth.audit({ actorId: account.id, action: 'auth.login', target: account.username, source, outcome: 'success' });
    const session = auth.createSession(account.id);
    setCookie(reply, sessionCookie, session.token, Math.floor((session.expiresAt - Date.now()) / 1000), options);
    void reply.header('Cache-Control', 'no-store');
    return { user: auth.findSession(session.token), csrfToken: session.csrfToken };
  });
}

/** 注册需要有效会话的注销和账号管理接口。 */
function accountRoutes(app: FastifyInstance, auth: AuthStore, options: AuthRouteOptions) {
  /** 注销管理员并回收预览会话。 */
  app.post('/api/auth/logout', async (request, reply) => {
    const token = readSessionCookie(request);
    if (token) {
      const user = auth.findSession(token);
      auth.revokeSession(token);
      options.onLogout?.(token);
      auth.audit({ actorId: user?.id, action: 'auth.logout', target: user?.username ?? 'session', source: request.ip, outcome: 'success' });
    }
    clearCookie(reply, sessionCookie, options);
    return reply.code(204).send();
  });

  /** 核对当前密码后修改密码并清除会话。 */
  app.post('/api/auth/password', async (request, reply) => {
    const token = readSessionCookie(request)!;
    const input = jsonObject(request.body);
    const user = auth.findSession(token)!;
    if (!await auth.verifyCredentials(user.username, stringField(input.currentPassword, '当前密码'))) {
      throw new ApiError(403, 'PASSWORD_INVALID', '当前密码错误');
    }
    await auth.resetUser(user.id, stringField(input.password, '新密码'), token);
    options.onLogout?.(token);
    clearCookie(reply, sessionCookie, options);
    auth.audit({ actorId: user.id, action: 'auth.password', target: user.username, source: request.ip, outcome: 'success' });
    return reply.code(204).send();
  });
}

/** 为受保护的接口校验来源、登录会话和请求令牌。 */
export function authRequestHook(auth: AuthStore, managementOrigin: string | undefined, secure: boolean) {
  const publicPaths = new Set([
    '/api/health',
    '/api/auth/status',
    '/api/auth/bootstrap',
    '/api/auth/login',
  ]);
  return /** 分别校验推流、直播和管理端请求的凭据。 */ async (request: FastifyRequest) => {
    if (!request.url.startsWith('/api/')) return;
    // 直播路由自行校验应用令牌或播放凭据。
    if (request.routeOptions.url?.startsWith('/api/live/')) return;
    const isWebSocket = request.headers.upgrade?.toLowerCase() === 'websocket';
    // 节点握手和媒体上传分别校验节点密钥和推流任务凭据。
    if (request.routeOptions.url?.startsWith('/api/push/streams/')) return;
    if (isWebSocket || !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origin = request.headers.origin;
      const expectedOrigin = managementOrigin ?? `${secure ? 'https' : request.protocol}://${request.headers.host}`;
      if (!origin || !matchesRequestOrigin(origin, expectedOrigin, request)) {
        throw new ApiError(403, 'ORIGIN_INVALID', '请求来源无效');
      }
    }
    if (publicPaths.has(request.url.split('?')[0]!)) return;
    const token = readSessionCookie(request);
    const user = token && auth.findSession(token);
    if (!user || !token) throw new ApiError(401, 'AUTHENTICATION_REQUIRED', '请先登录');

    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const csrf = request.headers['x-csrf-token'];
      if (typeof csrf !== 'string' || !auth.verifyCsrf(token, csrf)) {
        throw new ApiError(403, 'CSRF_INVALID', '请求安全验证失败');
      }
    }
  };
}

/** 比较请求来源与管理地址，并处理默认端口。 */
function matchesRequestOrigin(origin: string, expectedOrigin: string, request: FastifyRequest) {
  if (origin === expectedOrigin) return true;
  try {
    const received = new URL(origin);
    const expected = new URL(expectedOrigin);
    return request.headers['sec-fetch-site'] === 'same-origin' &&
      received.protocol === expected.protocol && received.hostname === expected.hostname && !received.port &&
      request.headers.host === expected.host;
  } catch {
    return false;
  }
}

/** 从请求中提取当前管理端的会话凭据。 */
export function readSessionCookie(request: FastifyRequest, name = sessionCookie) {
  return cookie(request, name);
}

/** 构造暂时禁止登录的响应错误。 */
function loginLocked() {
  return new ApiError(423, 'LOGIN_LOCKED', '登录暂时冻结，请稍后重试');
}

/** 校验必填的文本字段。 */
function stringField(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'INVALID_INPUT', `${name}不能为空`);
  return value;
}

/** 按名称读取并解码请求中的 Cookie。 */
function cookie(request: FastifyRequest, name: string) {
  const value = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** 按部署路径和传输方式写入会话 Cookie。 */
function setCookie(reply: FastifyReply, name: string, value: string, maxAge: number, options: AuthRouteOptions) {
  const attributes = [`${name}=${encodeURIComponent(value)}`, `Path=${options.cookiePath ?? '/'}`, 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.max(0, maxAge)}`];
  if (options.secureCookies) attributes.push('Secure');
  void reply.header('Set-Cookie', attributes.join('; '));
}

/** 使用相同作用域清除会话 Cookie。 */
function clearCookie(reply: FastifyReply, name: string, options: AuthRouteOptions) {
  setCookie(reply, name, '', 0, options);
}
