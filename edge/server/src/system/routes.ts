import type { FastifyInstance } from 'fastify';
import type { Engine } from '../streams/engine.js';
import type { StreamStore } from '../streams/store.js';
import type { Recordings } from '../recordings/service.js';
import type { SettingsStore } from '../settings/store.js';
import type { RuntimeMonitor } from './runtime.js';

/** 注册系统设置和只读运行状态接口。 */
export function systemRoutes(app: FastifyInstance, system: SettingsStore, runtime: RuntimeMonitor,
  store: StreamStore, engine: Engine, recordings: Recordings, appVersion?: string) {
  /** 读取系统设置。 */
  app.get('/api/settings', async () => system.snapshot());
  /** 保存系统设置。 */
  app.patch('/api/settings', async request => {
    const result = system.update(request.body);
    app.log.info({ event: 'settings.updated' }, 'System settings updated');
    return result;
  });
  /** 恢复系统默认值。 */
  app.post('/api/settings/reset', async () => {
    const result = system.reset();
    app.log.info({ event: 'settings.reset' }, 'System defaults restored');
    return result;
  });

  /** 汇总运行指标和录像磁盘状态。 */
  app.get('/api/system/status', async () => {
    const streams = store.all();
    const statuses = streams.map(stream => engine.status(stream));
    const snapshot = runtime.status;
    return {
      uptimeSeconds: Math.floor(process.uptime()),
      totalStreams: streams.length,
      activeStreams: statuses.filter(status => status.state === 'pulling').length,
      clients: statuses.reduce((sum, status) => sum + status.clients, 0),
      recordingCount: recordings.count(),
      cpuPercent: snapshot.cpuPercent ?? 0,
      memoryBytes: snapshot.memoryBytes,
      engineOnline: engine.online,
      publicUrl: system.values.publicUrl,
      runtime: snapshot,
      recordingDisk: await recordings.diskStatus(),
      software: { appVersion: appVersion ?? null, engineVersion: engine.version },
    };
  });
}
