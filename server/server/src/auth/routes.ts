import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../core/http.js';
import { createAuth, sessionCookie } from './auth.js';
import { LOGIN_CSS, LOGIN_HTML, LOGIN_JS } from './login-page.js';
import { checkLogin, recordFailure, recordSuccess } from './rate-limit.js';

export type AuthConfig = { mode: 'local' } | { mode: 'server'; stateFile: string; secretFile?: string };
const pages = new Set(['/', '/index.html', '/streams', '/nodes', '/integrations', '/recordings', '/settings/edges', '/streams/:id']);
const publicPaths = new Set(['/api/health', '/player.html', '/assets/:file']);
/** 返回管理会话缺失错误。 */
const denied = () => new ApiError(401, 'AUTHENTICATION_REQUIRED', '请先登录');

/** 检查管理请求的来源和自定义头，阻止跨站提交。 */
function checkOrigin(request: FastifyRequest, origin?: string) {
  const expected = origin ?? request.protocol + '://' + request.host;
  if (request.headers.origin !== expected || request.headers['x-requested-with'] !== 'changfeng') {
    throw new ApiError(403, 'ORIGIN_INVALID', '请求来源无效');
  }
}

/** 只对验证码页面限制脚本、样式和嵌入来源。 */
function loginPage(reply: FastifyReply, base: string) {
  const policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";
  return reply.header('Content-Security-Policy', policy).type('text/html; charset=utf-8')
    .send(LOGIN_HTML.replaceAll('/changfeng/', base + '/'));
}

/** 复用 Changfeng 的验证码输入页和提交脚本，适配部署前缀。 */
function loginRoutes(app: FastifyInstance, auth: ReturnType<typeof createAuth>, base: string, origin?: string) {
  const path = base + '/';
  /** 返回验证码输入页。 */
  app.get('/login', async (request, reply) => {
    if (auth.session(request.headers.cookie)) return reply.redirect(path);
    return loginPage(reply, base);
  });
  /** 返回独立登录页样式。 */
  app.get('/_login.css', async (_request, reply) => reply.type('text/css').send(LOGIN_CSS));
  /** 返回验证码提交脚本。 */
  app.get('/_login.js', async (_request, reply) =>
    reply.type('text/javascript').send(LOGIN_JS.replaceAll('/changfeng/', path)));
  /** 限制登录尝试并在校验通过后签发七天会话。 */
  app.post('/api/auth/login', { bodyLimit: 1024 }, async (request, reply) => {
    checkOrigin(request, origin);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) return reply.code(403).send();
    const gate = checkLogin(request.ip);
    if (!gate.allowed) return reply.code(429).header('Retry-After', String(gate.retryAfter)).send({ retryAfter: gate.retryAfter });
    const token = auth.login((request.body as { code?: string } | null)?.code);
    if (!token) {
      recordFailure(request.ip);
      return reply.code(401).send({ error: 'invalid' });
    }
    recordSuccess(request.ip);
    return reply.header('Set-Cookie', sessionCookie(token, path)).send({ ok: true });
  });
}

/** 仅允许回环连接访问本地免登录服务，并拒绝外部主机名。 */
function checkLocal(request: FastifyRequest) {
  const address = request.raw.socket.localAddress;
  if ((address && address !== '127.0.0.1' && address !== '::1') ||
      !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? '')) {
    throw new ApiError(403, 'LOCAL_ONLY', '仅允许本机访问');
  }
}

/** 管理会话与节点、媒体和第三方应用的授权各自独立。 */
export function registerAuth(app: FastifyInstance, config: AuthConfig, base: string, origin: string | undefined,
    onLogout: (session: string) => void) {
  const auth = config.mode === 'server' ? createAuth(config) : undefined;
  if (!auth && config.mode !== 'local') throw new Error('认证模式无效');
  if (auth) loginRoutes(app, auth, base, origin);

  /** 提供预览会话的所有者标识。 */
  function adminSession(request: FastifyRequest, checkWrite = false) {
    if (checkWrite && !['GET', 'HEAD'].includes(request.method)) checkOrigin(request, origin);
    if (!auth) return 'local';
    const session = auth.session(request.headers.cookie);
    if (!session) throw denied();
    return session;
  }

  app.addHook('onRequest', /** 在处理管理页面、接口及协议升级前检查权限。 */ async (request, reply) => {
    if (!auth) checkLocal(request);
    reply.header('X-Content-Type-Options', 'nosniff');
    const route = request.routeOptions.url;
    if (!route || publicPaths.has(route) || route.startsWith('/api/live/') || route.startsWith('/api/playback/') || route.startsWith('/api/push/recordings/') || route === '/recording-player.html' || route.startsWith('/api/push/streams/') || route.startsWith('/api/push/snapshots/')) return;
    if (auth && ['/_login.css', '/_login.js', '/api/auth/login'].includes(route)) return;
    if (auth && route === '/login') return;
    if (auth && pages.has(route)) {
      // 浏览器仅在前缀带尾斜杠时发送会话 Cookie。重写后的 URL 已保留查询参数。
      if (base && route === '/' && request.originalUrl.split('?', 1)[0] === base) {
        return reply.redirect(base + request.url);
      }
      if (!auth.session(request.headers.cookie)) return loginPage(reply, base);
      return;
    }
    adminSession(request);
    if (request.headers.upgrade || !['GET', 'HEAD'].includes(request.method)) checkOrigin(request, origin);
  });

  /** 查询当前管理会话及是否需要显示退出按钮。 */
  app.get('/api/auth/status', async () => ({ ok: true, local: !auth }));
  if (auth) {
    /** 注销当前会话，同时撤销其预览授权。 */
    app.post('/api/auth/logout', async (request, reply) => {
      const key = adminSession(request);
      auth.logout(key);
      onLogout(key);
      return reply.header('Set-Cookie', sessionCookie('', base + '/')).send({ ok: true });
    });
  }
  return adminSession;
}
