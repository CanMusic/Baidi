import { randomUUID } from 'node:crypto';
import type { StreamStore } from '../streams/store.js';
import type { RecordingRepository, Session } from './repository.js';

/** 创建手动或滚动录像会话。 */
export function newSession(token: string, sourceName: string, now: Date, kind: 'manual' | 'rolling' = 'manual'): Session {
  return { id: randomUUID(), token, sourceName, status: 'waiting', createdAt: now.toISOString(), kind };
}

/** 恢复启用的滚动任务，结束已撤销或升级前的计划任务。 */
export function updateSchedule(repo: RecordingRepository, store: StreamStore, now: Date) {
  const streams = new Map(store.all().map(stream => [stream.token, stream]));
  const rolling = new Set<string>();
  for (const session of repo.list<Session>('session')) {
    const stream = streams.get(session.token);
    if (session.kind === 'rolling' && stream?.enabled && stream.rollingEnabled && !rolling.has(session.token)) {
      rolling.add(session.token);
      if (session.sourceName !== stream.name) repo.save('session', { ...session, sourceName: stream.name });
    } else if (session.kind !== 'manual' || !stream?.enabled) {
      repo.remove('session', session.id);
    }
  }
  for (const stream of streams.values()) {
    if (stream.enabled && stream.rollingEnabled && !rolling.has(stream.token)) {
      repo.save('session', newSession(stream.token, stream.name, now, 'rolling'));
    }
  }
}
