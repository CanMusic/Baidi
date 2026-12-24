import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, jsonObject } from '../core/http.js';
import { AuthStore } from './store.js';

const sessionCookie = 'webrtsp_session';

interface AuthRouteOptions {
  secureCookies: boolean;
  cookiePath?: string;
}

/** 注册账号初始化、登录和会话管理接口。 */
export function authRoutes(app: FastifyInstance, auth: AuthStore, options: AuthRouteOptions) {
  app.addHook('onRequest', /** 阻止缓存账号和会话信息。 */ async (request, reply) => {
    if (request.url.startsWith('/api/auth/')) void reply.header('Cache-Control', 'no-store');
  });

  /** 读取初始化状态和当前用户。 */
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

  /** 建立首次管理账号并签发会话。 */
  app.post('/api/auth/bootstrap', async (request, reply) => {
    if (auth.initialized) throw new ApiError(409, 'BOOTSTRAP_CLOSED', 'Initial account setup is unavailable.');
    const input = jsonObject(request.body);
    const username = stringField(input.username, 'Username');
    const password = stringField(input.password, 'Password');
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
  /** 检查冻结状态并核对登录凭据。 */
  app.post('/api/auth/login', async (request, reply) => {
    const input = jsonObject(request.body);
    const username = stringField(input.username, 'Username');
    const source = request.ip;

    /** 检查账号和来源是否受到登录限制。 */
    function checkLocked() {
      if (!auth.isLocked(username, source)) return;
      auth.audit({ action: 'auth.login', target: username, source, outcome: 'locked' });
      throw loginLocked();
    }

    checkLocked();
    const account = await auth.verifyCredentials(username, stringField(input.password, 'Password'));
    // 密码校验期间其他请求可能更新失败计数，因此需要再次检查冻结状态。
    checkLocked();
    if (!account) {
      const failure = auth.recordFailure(username, source);
      auth.audit({ action: 'auth.login', target: username, source, outcome: 'failure' });
      app.log.warn({ event: failure.lockedUntil ? 'auth.locked' : 'auth.failed', requestId: request.id },
        failure.lockedUntil ? 'Sign-in is locked after too many failed attempts.' : 'Incorrect username or password.');
      if (failure.lockedUntil) throw loginLocked();
      return reply.code(401).send({ error: { code: 'LOGIN_FAILED', message: 'Incorrect username or password.' } });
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
  /** 撤销当前会话并清除 Cookie。 */
  app.post('/api/auth/logout', async (request, reply) => {
    const token = readSessionCookie(request);
    if (token) {
      const user = auth.findSession(token);
      auth.revokeSession(token);
      auth.audit({ actorId: user?.id, action: 'auth.logout', target: user?.username ?? 'session', source: request.ip, outcome: 'success' });
    }
    clearCookie(reply, sessionCookie, options);
    return reply.code(204).send();
  });

  /** 读取账号列表。 */
  app.get('/api/auth/users', async () => ({ items: auth.listUsers() }));
  /** 按数量上限读取审计事件。 */
  app.get('/api/auth/audit', async request => {
    const limit = Number((request.query as Record<string, unknown>).limit ?? 100);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ApiError(400, 'INVALID_INPUT', 'Invalid audit query limit.');
    return { items: auth.listAudit(limit) };
  });
  /** 创建新账号。 */
  app.post('/api/auth/users', async (request, reply) => {
    const input = jsonObject(request.body);
    const username = stringField(input.username, 'Username');
    if (auth.usernameExists(username)) throw new ApiError(409, 'USERNAME_EXISTS', 'This username is already in use.');
    const user = await auth.createUser(username, stringField(input.password, 'Password'));
    auth.audit({ actorId: currentUserId(auth, request), action: 'auth.user.create', target: user.username, source: request.ip, outcome: 'success' });
    void reply.header('Cache-Control', 'no-store').code(201);
    return user;
  });
  /** 更新账号的启用状态。 */
  app.patch<{ Params: { id: string } }>('/api/auth/users/:id', async request => {
    const userId = numericId(request.params.id);
    const input = jsonObject(request.body);
    if (typeof input.enabled !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', 'Invalid account status.');
    const current = currentUserId(auth, request);
    if (current === userId && !input.enabled) throw new ApiError(400, 'SELF_DISABLE', 'You cannot disable your own account.');
    if (!auth.setUserEnabled(userId, input.enabled)) throw new ApiError(404, 'USER_NOT_FOUND', 'Account not found.');
    auth.audit({ actorId: current, action: input.enabled ? 'auth.user.enable' : 'auth.user.disable', target: String(userId), source: request.ip, outcome: 'success' });
    return { item: auth.listUsers().find(user => user.id === userId) };
  });
  /** 重置账号密码并使旧会话失效。 */
  app.post<{ Params: { id: string } }>('/api/auth/users/:id/reset', async request => {
    const userId = numericId(request.params.id);
    if (currentUserId(auth, request) === userId) throw new ApiError(400, 'SELF_RESET', 'You cannot reset your own password here.');
    const input = jsonObject(request.body);
    const result = await auth.resetUser(userId, stringField(input.password, 'Password'));
    if (!result) throw new ApiError(404, 'USER_NOT_FOUND', 'Account not found.');
    auth.audit({ actorId: currentUserId(auth, request), action: 'auth.user.reset', target: String(userId), source: request.ip, outcome: 'success' });
    return { reset: result };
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
  return /** 对受保护接口执行来源和会话检查。 */ async (request: FastifyRequest) => {
    if (!request.url.startsWith('/api/')) return;
    // 直播路由自行校验应用令牌或播放凭据。
    if (request.routeOptions.url?.startsWith('/api/live/')) return;
    const isWebSocket = request.headers.upgrade?.toLowerCase() === 'websocket';
    if (isWebSocket || !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origin = request.headers.origin;
      const expectedOrigin = managementOrigin ?? `${secure ? 'https' : request.protocol}://${request.headers.host}`;
      if (!origin || !matchesRequestOrigin(origin, expectedOrigin, request)) {
        throw new ApiError(403, 'ORIGIN_INVALID', 'Invalid request origin.');
      }
    }
    if (publicPaths.has(request.url.split('?')[0]!)) return;
    const token = readSessionCookie(request);
    const user = token && auth.findSession(token);
    if (!user || !token) throw new ApiError(401, 'AUTHENTICATION_REQUIRED', 'Sign in to continue.');

    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const csrf = request.headers['x-csrf-token'];
      if (typeof csrf !== 'string' || !auth.verifyCsrf(token, csrf)) {
        throw new ApiError(403, 'CSRF_INVALID', 'The request failed its security check.');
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
  return new ApiError(423, 'LOGIN_LOCKED', 'Sign-in is temporarily locked. Try again later.');
}

/** 校验必填的文本字段。 */
function stringField(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'INVALID_INPUT', `${name} is required.`);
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

/** 根据当前登录会话确定操作人。 */
function currentUserId(auth: AuthStore, request: FastifyRequest) {
  const token = readSessionCookie(request);
  return token ? auth.findSession(token)?.id : undefined;
}

/** 校验账号标识并转换为数字。 */
function numericId(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid account ID.');
  }
  return Number(value);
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
