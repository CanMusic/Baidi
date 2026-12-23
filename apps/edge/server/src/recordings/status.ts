import type { FastifyBaseLogger } from 'fastify';
import { failureDetails } from '../core/diagnostics.js';
import { Faults } from '../core/logger.js';
import type { MediaOutcome } from './media.js';
import type { Attempt, RecordingRepository, Session, SessionState } from './repository.js';

export class RecordingStatus {
  private readonly faults = new Faults();

  /** 按会话跟踪进程和进度写入故障，跨重试保留累计次数。 */
  constructor(private readonly repo: RecordingRepository, private readonly logger: FastifyBaseLogger) {}

  /** 仅在状态或原因变化时持久化录像会话。 */
  set(session: Session, status: SessionState, reason?: string): void {
    if (status === session.status && reason === session.reason) return;
    this.repo.save('session', { ...session, status, reason });
    // 连续重试期间仅由进程故障日志汇总，避免重复输出启动和重试状态。
    if (status === 'starting' || status === 'retrying') return;
    const restored = status === 'recording' ? this.faults.recover('media:' + session.id) : undefined;
    this.logger.info({ event: 'recording.state', recordingId: session.id, status, ...restored }, '录像状态变更');
  }

  /** 进程出帧后更新会话。写入失败时保留录像，等待下一次进度。 */
  progress({ sessionId: recordingId, id: attemptId }: Attempt) {
    try {
      const current = this.repo.get<Session>('session', recordingId);
      if (current && !current.stopped) this.set(current, 'recording');
      const restored = this.faults.recover('progress:' + recordingId);
      if (restored) this.logger.info({ event: 'recording.progress.recovered', recordingId, ...restored }, '录像进度保存已恢复');
    } catch (error) {
      const failure = failureDetails(error);
      const report = this.faults.fail('progress:' + recordingId, failure.code);
      if (report) this.logger.warn({ event: 'recording.progress.failed', recordingId, attemptId,
        failure, ...report }, '录像进度暂未保存，等待下一次进度');
    }
  }

  /** 正常停止只记录调试信息，异常退出按原因汇总。 */
  exited({ sessionId: recordingId, id: attemptId }: Attempt, outcome: MediaOutcome) {
    const context = { recordingId, attemptId, stage: 'media', ...outcome };
    if (outcome.outcome === 'stopped') {
      this.logger.debug({ event: 'recording.process.stopped', ...context }, '录像媒体进程已停止');
      return;
    }
    const report = this.faults.fail('media:' + recordingId, JSON.stringify(outcome));
    if (report) this.logger.warn({ event: 'recording.process.exited', ...context, ...report }, '录像媒体进程已退出');
  }

  /** 按阶段和错误码归并进程启动和执行异常。 */
  failed({ sessionId: recordingId, id: attemptId }: Attempt, stage: 'launch' | 'media', error: unknown) {
    const failure = failureDetails(error);
    const report = this.faults.fail('media:' + recordingId, stage + failure.code);
    const message = stage === 'launch' ? '无法启动录像，稍后重试' : '录像媒体进程执行失败';
    if (report) this.logger.warn({ event: 'recording.attempt.failed', recordingId, attemptId, stage, failure, ...report }, message);
  }

  /** 会话不再重试时释放累计的故障信息。 */
  forget(id: string) {
    this.faults.recover('media:' + id);
    this.faults.recover('progress:' + id);
  }
}
