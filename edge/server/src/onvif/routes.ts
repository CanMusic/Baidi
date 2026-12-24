import type { FastifyInstance } from 'fastify';
import type { Stream } from '../streams/store.js';
import type { OnvifService } from './service.js';
import { invalid } from './validation.js';

/** 注册设备发现、码流查询、验证和保存接口。 */
export function onvifRoutes(app: FastifyInstance, onvif: OnvifService, save: (stream: Stream) => Promise<unknown>) {
  return app.register(/** 注册扫描任务及其关联操作。 */ async scoped => {
    const base = '/api/onvif/scans';
    const scan = base + '/:scanId';
    type Scan = { Params: { scanId: string } };
    scoped.addHook('onRequest', /** 禁止缓存设备发现结果。 */ async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      if (Object.keys(request.query as object).length) throw invalid('ONVIF requests do not accept query parameters.');
    });

    /** 发起设备扫描。 */
    scoped.post(base, async (request, reply) => {
      return reply.code(202).send(onvif.start(request.body));
    });
    /** 返回扫描进度及可见设备。 */
    scoped.get<Scan>(scan, async request => onvif.get(request.params.scanId));
    /** 取消当前扫描。 */
    scoped.delete<Scan>(scan, async (request, reply) => {
      onvif.cancel(request.params.scanId);
      return reply.code(204).send();
    });
    /** 读取设备码流配置。 */
    scoped.post<Scan>(scan + '/profiles', async request => onvif.profiles(request.params.scanId, request.body));
    /** 请求主码流预览。 */
    scoped.post<Scan>(scan + '/auto-preview', async request => onvif.autoPreview(request.params.scanId, request.body));
    /** 验证指定连接参数。 */
    scoped.post<Scan>(scan + '/verify', async request => onvif.verify(request.params.scanId, request.body));
    /** 保存已通过验证的视频源。 */
    scoped.post<Scan>(scan + '/streams', async (request, reply) => {
      const stream = onvif.save(request.params.scanId, request.body);
      return reply.code(201).send(await save(stream));
    });
  });
}
