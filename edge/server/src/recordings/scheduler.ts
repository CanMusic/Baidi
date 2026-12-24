import { randomUUID } from 'node:crypto';
import type { StreamStore } from '../streams/store.js';
import type { RecordingRepository, Session } from './repository.js';
import { type localClock, occurrence, type Plan } from './schedule.js';

/** 生成手动或计划录像的初始会话。 */
export function newSession(token: string, sourceName: string, now: Date, plan?: Plan, window?: string): Session {
  return { id: randomUUID(), token, sourceName, status: 'waiting', createdAt: now.toISOString(),
    kind: plan ? 'scheduled' : 'manual', planId: plan?.id, occurrence: window };
}

/** 根据当前计划窗口更新会话，保留本窗口内的手动停止状态。 */
export function updateSchedule(repo: RecordingRepository, store: StreamStore,
  readClock: ReturnType<typeof localClock>, now: Date) {
  const windows = new Map<string, { plan: Plan; window: string }>();
  const retainedStops = new Map<string, string>();
  const clock = readClock(now);
  for (const plan of repo.list<Plan>('plan')) {
    if (!store.get(plan.token)) {
      repo.remove('plan', plan.id);
      continue;
    }
    const window = occurrence(plan, clock);
    if (!window) continue;
    retainedStops.set(plan.id, window);
    if (plan.enabled) windows.set(plan.id, { plan, window });
  }
  for (const item of repo.list<Session>('session')) {
    const stream = store.get(item.token);
    if (!item.planId) {
      if (!stream?.enabled) repo.remove('session', item.id);
      continue;
    }
    const current = windows.get(item.planId);
    if (item.stopped && stream && retainedStops.get(item.planId) === item.occurrence) {
      if (current?.plan.token === item.token) windows.delete(item.planId);
    } else if (current && current.window === item.occurrence && current.plan.token === item.token) {
      windows.delete(item.planId);
    } else {
      repo.remove('session', item.id);
    }
  }
  for (const { plan, window } of windows.values()) {
    const stream = store.require(plan.token);
    repo.save('session', newSession(stream.token, stream.name, now, plan, window));
  }
}
