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
    /** 读取和维护多 Cloud 目标配置。 */
    scoped.get('/api/push/targets', async () => ({ items: push.targets() }));
    scoped.post('/api/push/targets', /** 创建独立的推流目标。 */ async (request, reply) => reply.code(201).send(push.configureTarget(undefined, jsonObject(request.body))));
    scoped.put<{ Params: { id: string } }>('/api/push/targets/:id', /** 修改指定目标的连接设置。 */ async request => push.configureTarget(request.params.id, jsonObject(request.body)));
    /** 读取指定目标的直播发布清单。 */
    scoped.get<{ Params: { id: string } }>('/api/push/targets/:id/exports', async request => push.exports(request.params.id));
    /** 按版本更新指定目标的直播发布清单。 */
    scoped.put<{ Params: { id: string } }>('/api/push/targets/:id/exports', { bodyLimit: 1024 * 1024 }, async request => {
      const { sources, version } = jsonObject(request.body);
      return push.setExports(sources, version, request.params.id);
    });
    scoped.delete<{ Params: { id: string } }>('/api/push/targets/:id', /** 删除目标并释放对应任务。 */ async (request, reply) => {
      push.removeTarget(request.params.id);
      return reply.code(204).send();
    });
  });
}
