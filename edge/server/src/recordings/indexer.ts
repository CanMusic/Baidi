import type { FastifyBaseLogger } from 'fastify';
import { Faults } from '../core/logger.js';
import type { RecordingFiles } from './files.js';
import type { Attempt, RecordingRepository, Session } from './repository.js';

export class RecordingIndex {
  private readonly finalized = new Map<string, boolean>();
  private readonly retryAt = new Map<string, number>();
  private readonly faults = new Faults();

  /** 独立重试索引失败的片段，不占用录像进程名额。 */
  constructor(private readonly repo: RecordingRepository, private readonly files: RecordingFiles,
    private readonly logger: FastifyBaseLogger, private readonly retryMs = 3000) {}

  /** 标记本次录像尝试的收尾结果。 */
  markFinalized(attempt: Attempt, interrupted: boolean) {
    try {
      const stored = this.repo.get<Attempt>('attempt', attempt.id);
      if (stored) this.repo.save('attempt', { ...stored, interrupted });
    } catch {
      this.finalized.set(attempt.id, interrupted);
      this.indexFailed(attempt, 'storage');
    }
  }

  /** 将完成的录像片段加入文件索引。 */
  async indexAttempts(activeSessions: ReadonlyMap<string, { attempt: Attempt }>) {
    const attempts = this.repo.list<Attempt>('attempt');
    const ids = new Set(attempts.map(attempt => attempt.id));
    const successors = new Map(attempts.map(attempt => [attempt.previousAttemptId, attempt.id]));
    for (const id of this.finalized.keys()) if (!ids.has(id)) this.finalized.delete(id);
    for (const attempt of attempts) {
      if (attempt.previousAttemptId && ids.has(attempt.previousAttemptId)) continue;
      // 后一次任务可能先完成录像。按实际录像顺序确定缺口。
      let current: Attempt | undefined = attempt;
      while (current) {
        if ((this.retryAt.get(current.id) ?? 0) > Date.now()) break;
        const nextId = successors.get(current.id);
        try {
          const active: boolean = activeSessions.get(current.sessionId)?.attempt.id === current.id;
          if (!active && current.interrupted === undefined) {
            current = { ...current, interrupted: this.finalized.get(current.id) ?? true };
            this.repo.save('attempt', current);
          }
          const kind = current.kind ?? this.repo.get<Session>('session', current.sessionId)?.kind;
          const successor = nextId ? this.repo.get<Attempt>('attempt', nextId) : undefined;
          if (await this.files.scan({ ...current, kind }, !active, successor) === 'probe-unavailable') {
            this.indexFailed(current, 'probe');
            break;
          }
          this.retryAt.delete(current.id);
          const restored = this.faults.recover(current.id);
          if (restored) this.logger.info({ event: 'recording.index.recovered', attemptId: current.id, ...restored }, 'Recording indexing recovered');
          this.finalized.delete(current.id);
          current = !active && nextId ? this.repo.get<Attempt>('attempt', nextId) : undefined;
        } catch {
          if (current) this.indexFailed(current, 'storage');
          break;
        }
      }
    }
  }

  /** 延后失败的索引任务并限制重复告警。 */
  private indexFailed(attempt: Attempt, stage: 'probe' | 'storage') {
    const report = this.faults.fail(attempt.id, stage);
    if (report) this.logger.warn({ event: 'recording.index.failed', recordingId: attempt.sessionId,
      attemptId: attempt.id, stage, ...report }, 'Could not finish indexing the recording segment. Retrying shortly.');
    this.retryAt.set(attempt.id, Date.now() + this.retryMs);
  }
}
