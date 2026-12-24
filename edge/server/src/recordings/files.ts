import { mkdir, readdir, rmdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { type Attempt, type RecordingFile, RecordingRepository, type Session } from './repository.js';
import type { RecordingMedia } from './media.js';
import type { FastifyBaseLogger } from 'fastify';

/** 删除片段时允许文件已经不存在，其他存储错误交由调用方处理。 */
function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
}

export class RecordingFiles {
  /** 绑定本机录像根目录、文件索引和媒体探测器，供片段入库与清理使用。 */
  constructor(readonly directory: string, private repo: RecordingRepository, private media: RecordingMedia,
    private logger: FastifyBaseLogger) {}

  /** 获取本次录像任务的临时目录。 */
  directoryOf(attempt: Attempt) { return join(this.directory, attempt.id); }
  /** 解析录像文件在存储目录中的路径。 */
  pathOf(file: RecordingFile) { return join(this.directory, file.attemptId, file.basename); }

  /** 准备录像使用的目录和文件。 */
  async prepare(attempt: Attempt) {
    const directory = this.directoryOf(attempt);
    await mkdir(directory, { mode: 0o700 });
    try {
      this.repo.save('attempt', attempt);
    } catch (error) {
      await this.removeEmptyDirectory(directory).catch(() => {});
      throw error;
    }
    return directory;
  }

  /** 按写入顺序检查录像片段，并将完整片段写入索引。 */
  async scan(attempt: Attempt, done: boolean, successor?: Attempt) {
    const directory = this.directoryOf(attempt);
    const entries = await readdir(directory, { withFileTypes: true });
    const names = entries.filter(entry => entry.isFile() && /^(?:segment-)?\d+\.mp4$/.test(entry.name))
      .map(entry => entry.name).sort();
    // 最新片段可能仍在写入，只在恢复或进程退出时确认完成。
    if (!done) names.pop();
    for (const basename of names) {
      const id = attempt.id + '-' + basename.slice(0, -4);
      const existing = this.repo.get<RecordingFile>('file', id);
      if (existing) {
        attempt = this.restoreSegment(attempt, existing);
        continue;
      }

      const path = join(directory, basename);
      const metadata = await stat(path);
      const durationSeconds = metadata.size ? await this.media.inspectFile(path) : null;
      // 探测结果未确定时保持片段顺序，让首个有效片段保留缺口信息。
      if (durationSeconds === 'unavailable') return 'probe-unavailable';
      if (durationSeconds === null) {
        if (done) await unlink(path).catch(ignoreMissing);
        continue;
      }

      const createdAt = metadata.birthtime.toISOString();
      const startedAt = attempt.gapStartedAt;
      const file: RecordingFile = {
        id, attemptId: attempt.id, basename, token: attempt.token, sourceName: attempt.sourceName, kind: attempt.kind ?? null,
        name: attempt.sourceName + ' ' + createdAt.slice(0, 19).replace('T', ' '),
        createdAt, durationSeconds, sizeBytes: metadata.size,
        gapBefore: startedAt && startedAt < createdAt ? { startedAt, endedAt: createdAt } : undefined,
      };
      attempt = { ...attempt, gapStartedAt: undefined,
        lastEnd: Math.max(attempt.lastEnd ?? 0, metadata.birthtime.getTime() + durationSeconds * 1000) };
      this.repo.saveSegment(file, attempt);
    }
    if (done) {
      this.complete(attempt, successor);
      await this.removeEmptyDirectory(directory).catch(/** 报告临时目录清理失败。 */ () => {
        this.logger.warn({ event: 'recording.cleanup.failed', recordingId: attempt.sessionId, attemptId: attempt.id }, 'Could not clean up the temporary recording directory');
      });
    }
    return 'scanned';
  }

  /** 用已入库的片段恢复旧版索引缺失的任务进度和录像类型。 */
  private restoreSegment(attempt: Attempt, file: RecordingFile) {
    const end = Date.parse(file.createdAt) + file.durationSeconds * 1000;
    const needsKind = !file.kind && attempt.kind;
    if (attempt.gapStartedAt || (Number.isFinite(end) && end > (attempt.lastEnd ?? 0))) {
      attempt = { ...attempt, gapStartedAt: undefined,
        lastEnd: Number.isFinite(end) ? Math.max(attempt.lastEnd ?? 0, end) : attempt.lastEnd };
      this.repo.saveSegment(needsKind ? { ...file, kind: attempt.kind } : file, attempt);
    } else if (needsKind) {
      this.repo.save('file', { ...file, kind: attempt.kind });
    }
    return attempt;
  }

  /** 在完成索引的事务内将缺口起点传给会话和后继任务。 */
  private complete(attempt: Attempt, successor?: Attempt) {
    const session = attempt.lastEnd ? this.repo.get<Session>('session', attempt.sessionId) : undefined;
    const gapStartedAt = attempt.lastEnd && attempt.interrupted ? new Date(attempt.lastEnd).toISOString() : attempt.gapStartedAt;
    this.repo.completeAttempt(attempt.id,
      session && (attempt.interrupted || session.gapStartedAt) ? { ...session, gapStartedAt } : undefined,
      successor && { ...successor, previousAttemptId: undefined, gapStartedAt });
  }

  /** 移除指定录像记录。 */
  async remove(file: RecordingFile) {
    await unlink(this.pathOf(file)).catch(ignoreMissing);
    this.repo.remove('file', file.id);
    if (!this.repo.get('attempt', file.attemptId)) await this.removeEmptyDirectory(join(this.directory, file.attemptId));
  }

  /** 清理已不含录像片段的临时目录。 */
  private async removeEmptyDirectory(directory: string) {
    await rmdir(directory).catch(/** 允许目录已删除或仍有文件。 */ (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    });
  }
}
