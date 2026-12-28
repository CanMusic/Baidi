import { invalid } from './schedule.js';
import type { RecordingFile } from './repository.js';

/** 返回允许客户端查看的录像文件信息。 */
export function publicFile({ attemptId: _attempt, basename: _basename, deleting: _deleting, kind = null, ...file }: RecordingFile) {
  const end = Date.parse(file.createdAt) + file.durationSeconds * 1000;
  return { ...file, kind, endedAt: file.endedAt ?? (Number.isFinite(end) ? new Date(end).toISOString() : file.createdAt) };
}

/** 校验录像查询使用的时间边界。 */
export function dateBound(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    invalid('Recording timestamps must be in ISO 8601 format and include a time zone.');
  }
  const instant = new Date(value);
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(instant.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    invalid('Invalid recording timestamp.');
  }
  const utc = instant.toISOString();
  if (utc.length !== 24) invalid('Recording timestamp is out of range.');
  return utc;
}

/** 解析可满足的字节范围，供回放跳转使用。 */
export function byteRange(input: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(input);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}


/** 计算录像时区内查询日的实际起止时间，包含夏令时切换。 */
export function dayBounds(value: unknown, timeZone: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid('Select a recording date.');
  const midnight = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== value) invalid('Invalid recording date.');
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  /** 获取当地日期首次达到目标值的时间。 */
  function boundary(target: string, center: number) {
    let low = center - 48 * 3_600_000;
    let high = center + 48 * 3_600_000;
    while (high - low > 1) {
      const point = Math.floor((low + high) / 2);
      if (formatter.format(point) < target) low = point;
      else high = point;
    }
    return new Date(high).toISOString();
  }
  const next = midnight + 86_400_000;
  return { from: boundary(value, midnight), to: boundary(new Date(next).toISOString().slice(0, 10), next) };
}
