import type { FastifyBaseLogger } from 'fastify';
import { Faults } from '../core/logger.js';
import { failureDetails } from '../core/diagnostics.js';
import { statfs } from 'node:fs/promises';

/** 根据文件系统块大小计算总量、占用和可用字节数。 */
async function diskCapacity(directory: string) {
  const { blocks, bfree, bavail, bsize, frsize } = await statfs(directory);
  // Linux 的文件系统块和传输块可能使用不同单位。
  const blockBytes = frsize > 0 ? frsize : bsize;
  return {
    totalBytes: blocks * blockBytes,
    usedBytes: (blocks - bfree) * blockBytes,
    availableBytes: bavail * blockBytes,
  };
}

export class RecordingDisk {
  /** 统一读取磁盘状态，容量门限随系统设置实时变化。 */
  constructor(private readonly directory: string, private readonly minimum: () => number,
    private readonly logger: FastifyBaseLogger, private readonly freeBytes?: () => number | Promise<number>) {}

  /** 返回录像磁盘容量和空间预警状态。 */
  async diskStatus() {
    const capacity = await diskCapacity(this.directory).catch(() => null);
    if (!capacity) return null;
    const minimumFreeBytes = this.minimum();
    return { ...capacity, minimumFreeBytes, lowSpace: capacity.availableBytes <= minimumFreeBytes };
  }

  private readonly faults = new Faults();

  /** 检查录像空间下限并合并重复告警。 */
  async diskReady() {
    try {
      const bytes = await this.freeBytes?.() ?? (await diskCapacity(this.directory)).availableBytes;
      if (bytes <= this.minimum()) {
        const report = this.faults.fail('disk', 'LOW_SPACE');
        if (report) this.logger.warn({ event: 'recording.disk.low', bytes, ...report }, 'Recording storage is low');
        return false;
      }
      const restored = this.faults.recover('disk');
      if (restored) this.logger.info({ event: 'recording.disk.recovered', ...restored }, 'Recording storage has recovered');
      return true;
    } catch (error) {
      const failure = failureDetails(error);
      const report = this.faults.fail('disk', failure.code);
      if (report) this.logger.warn({ event: 'recording.disk.failed', failure, ...report }, 'Could not read free space in the recording directory');
      return false;
    }
  }
}
