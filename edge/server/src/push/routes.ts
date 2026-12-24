import type { FastifyInstance } from 'fastify';
import { jsonObject } from '../core/http.js';
import type { PushService } from './service.js';

/** 注册节点推流管理与媒体交互接口。 */
export function pushRoutes(app: FastifyInstance, push: PushService) {
  app.register(/** 隔离推流配置接口的响应策略。 */ async scoped => {
    scoped.addHook('onRequest', /** 禁止缓存推流配置。 */ async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    /** 读取推流配置和任务状态。 */
    scoped.get('/api/push/config', async () => push.status());
    /** 更新推流参数并重建连接。 */
    scoped.put('/api/push/config', async request => push.configure(jsonObject(request.body)));
    /** 读取发布清单。 */
    scoped.get('/api/push/exports', async () => push.exports());
    /** 校验清单版本并提交发布选择。 */
    scoped.put('/api/push/exports', { bodyLimit: 1024 * 1024 }, async request => {
      const { sources, version } = jsonObject(request.body);
      return push.setExports(sources, version);
    });
  });
}
