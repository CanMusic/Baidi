import type { FastifyInstance } from 'fastify';
import type {} from '@fastify/websocket';
import { Faults } from '../core/logger.js';
import { ApiError, jsonObject } from '../core/http.js';
import { validFile } from './cache.js';
import type { PushService } from './index.js';
import type { NodeStore } from './store.js';

type Node = { Params: { id: string } };
const nodes = '/api/push/nodes';
const streams = '/api/push/streams';
const snapshots = '/api/push/snapshots';

/** 注册节点推流管理与媒体交互接口。 */
export function pushRoutes(app: FastifyInstance, store: NodeStore, service: PushService) {
  /** 列出节点及实时连接状态。 */
  app.get(nodes, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { items: store.nodes().map(node => ({ ...node, ...service.connection(node.id) })) };
  });
  /** 创建节点并一次性签发密钥。 */
  app.post(nodes, async (request, reply) => {
    const issued = store.create(jsonObject(request.body));
    reply.header('Cache-Control', 'no-store').code(201);
    return issued;
  });
  /** 更新节点并撤销已停用连接。 */
  app.patch<Node>(nodes + '/:id', async request => {
    const node = store.update(request.params.id, jsonObject(request.body));
    if (!node.enabled) service.revoke(node.id);
    return node;
  });
  /** 轮换密钥并断开旧连接。 */
  app.post<Node>(nodes + '/:id/rotate', async (request, reply) => {
    const issued = store.rotate(request.params.id);
    service.revoke(request.params.id);
    reply.header('Cache-Control', 'no-store');
    return issued;
  });
  /** 撤销授权并删除节点。 */
  app.delete<Node>(nodes + '/:id', async (request, reply) => {
    store.remove(request.params.id);
    service.revoke(request.params.id, true);
    return reply.code(204).send();
  });

  streamRoutes(app, store, service);
  app.put<{ Params: { streamId: string }; Body: Buffer }>(snapshots + '/:streamId', {
    bodyLimit: 2 * 1024 * 1024,
    preValidation: /** 校验节点凭据后接收截图。 */ async request => {
      const id = request.headers['x-webrtsp-node'];
      const token = request.headers['x-webrtsp-token'];
      if (typeof id !== 'string' || typeof token !== 'string' || !store.authenticate(id, token)) {
        throw new ApiError(401, 'PUSH_AUTH_REQUIRED', '节点认证失败');
      }
      await service.acceptSnapshot(id, request.params.streamId, Number(request.headers['x-snapshot-captured-at']), request.body);
    },
  }, /** 确认截图已接收。 */ async (_request, reply) => reply.code(204).send());
}

/** 节点控制连接使用节点密钥，媒体上传使用推流任务凭据。 */
function streamRoutes(app: FastifyInstance, store: NodeStore, service: PushService) {
  const denials = new Faults();
  /** 接管通过认证的控制连接。 */
  for (const version of [1, 2]) app.get(streams + '/control' + (version === 2 ? '/v2' : ''), {
    websocket: true,
    /** 在协议升级前检查本次连接的访问条件。 */
    preValidation: async request => {
      const id = request.headers['x-webrtsp-node'];
      const token = request.headers['x-webrtsp-token'];
      if (typeof id !== 'string' || typeof token !== 'string' || !store.authenticate(id, token)) {
        // 只记录已登记的节点。把任意伪造的请求头归为一类，限制计数器数量。
        const nodeId = store.nodes().find(node => node.id === id)?.id;
        const report = denials.fail(nodeId ?? 'unknown', 'NODE_AUTHENTICATION_FAILED');
        if (report) request.log.warn({ event: 'push.auth.denied', nodeId, requestId: request.id, ...report }, '节点认证失败');
        throw new ApiError(401, 'NODE_AUTHENTICATION_FAILED', '节点认证失败');
      }
      const restored = denials.recover(id);
      if (restored) request.log.info({ event: 'push.auth.recovered', nodeId: id, ...restored }, '节点认证已恢复');
    },
  }, (socket, request) => service.accept(request.headers['x-webrtsp-node'] as string, socket, version));

  app.register(/** 在媒体上传范围内使用二进制正文解析。 */ async uploads => {
    uploads.removeAllContentTypeParsers();
    uploads.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    /** 接收当前回放请求的下一个文件块。 */
    uploads.put<{ Params: { id: string; offset: string }; Body: Buffer }>('/api/push/recordings/:id/:offset', {
      bodyLimit: 1024 * 1024,
      onRequest: async request => {
        service.recordings.authorize(request.params.id, request.params.offset, request.headers.authorization);
      },
    }, async (request, reply) => {
      await service.recordings.write(request.params.id, request.params.offset, request.headers.authorization, request.body);
      return reply.code(204).send();
    });
    /** 校验媒体文件并交给推流缓存。 */
    uploads.put<{ Params: { streamId: string; file: string }; Body: Buffer }>(streams + '/:streamId/:file', {
      bodyLimit: 16 * 1024 * 1024,
      /** 接收请求正文前检查访问授权。 */
      onRequest: async request => {
        service.authorize(request.params.streamId, request.headers.authorization);
        if (!validFile(request.params.file)) throw new ApiError(400, 'INVALID_MEDIA', '媒体文件名无效');
      },
    }, async (request, reply) => {
      // PUT 可能跨越撤销授权的时刻。收完正文后再次校验任务和凭据。
      service.upload(request.params.streamId, request.headers.authorization, request.params.file, request.body);
      return reply.code(204).send();
    });
  });
}
