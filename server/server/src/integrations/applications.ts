import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, jsonObject } from '../core/http.js';
import type { Integrations } from './store.js';

type Id = { Params: { id: string } };
const adminPath = '/api/integrations/apps';
const livePath = '/api/live';

/** 注册第三方应用管理和访问令牌签发接口。 */
export function applicationRoutes(app: FastifyInstance, integrations: Integrations) {
  /** 列出应用元数据，禁止缓存响应。 */
  app.get(adminPath, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { items: integrations.list() };
  });
  /** 创建应用并一次性返回密钥。 */
  app.post(adminPath, async (request, reply) => {
    reply.header('Cache-Control', 'no-store').code(201);
    const { name, live, playback } = jsonObject(request.body);
    return integrations.create(nameOf(name), optionalBoolean(live), optionalBoolean(playback));
  });
  /** 更新应用名称或授权状态。 */
  app.patch<Id>(adminPath + '/:id', async request => {
    const { name, enabled, live, playback } = jsonObject(request.body);
    return integrations.update(request.params.id, { name: name === undefined ? undefined : nameOf(name),
      enabled: optionalBoolean(enabled), live: optionalBoolean(live), playback: optionalBoolean(playback) });
  });
  /** 轮换应用访问密钥。 */
  app.post<Id>(adminPath + '/:id/rotate', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return integrations.rotate(request.params.id);
  });
  /** 删除应用并撤销授权。 */
  app.delete<Id>(adminPath + '/:id', async (request, reply) => {
    integrations.delete(request.params.id);
    return reply.code(204).send();
  });

  app.register(/** 在令牌端点内单独解析表单请求。 */ async scoped => {
    scoped.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, /** 将表单正文转换为可查询的参数。 */ (_request, body, done) => {
      done(null, new URLSearchParams(String(body)));
    });
    scoped.addHook('onRequest', /** 禁止缓存访问令牌和应用凭据。 */ async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    /** 校验客户端凭据并签发访问令牌。 */
    scoped.post(livePath + '/token', async (request, reply) => {
      const grant = request.body instanceof URLSearchParams && request.body.get('grant_type');
      if (grant !== 'client_credentials') return reply.code(400).send({ error: 'unsupported_grant_type' });
      const header = request.headers.authorization;
      const basic = header && /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
      const credentials = basic && Buffer.from(basic[1]!, 'base64').toString().split(':');
      try {
        return integrations.issue(credentials?.[0] ?? '', credentials?.length === 2 ? credentials[1]! : '');
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'INVALID_CLIENT') throw error;
        return reply.header('WWW-Authenticate', 'Basic realm="Baidi"').code(401).send({ error: 'invalid_client' });
      }
    });
  });
}

/** 校验访问凭据并返回授权主体。 */
export function authorize(integrations: Integrations, request: FastifyRequest) {
  const header = request.headers.authorization;
  const match = header && /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header);
  return integrations.authorize(match ? match[1]! : '');
}

/** 生成输入无效的业务错误。 */
function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

/** 校验并裁剪提交的名称。 */
function nameOf(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 100) throw invalid('应用名称须为 1 至 100 个字符');
  return name;
}

/** 校验可选的应用权限和状态字段。 */
function optionalBoolean(value: unknown) {
  if (value === undefined || typeof value === 'boolean') return value;
  throw invalid('应用状态或授权无效');
}
