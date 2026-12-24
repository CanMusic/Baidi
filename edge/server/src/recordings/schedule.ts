import { toUSVString } from 'node:util';
import { ApiError } from '../core/http.js';

export interface PlanInput {
  token: string;
  name: string;
  enabled: boolean;
  days: number[];
  startTime: string;
  endTime: string;
}

export type Plan = PlanInput & { id: string };

/** 生成输入无效的业务错误。 */
export function invalid(message: string): never {
  throw new ApiError(400, 'INVALID_INPUT', message);
}

/** 校验并提取录像计划字段。 */
export function fields(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('The request body must be a JSON object.');
  return input as Record<string, unknown>;
}

/** 校验并裁剪提交的名称。 */
export function nameOf(value: unknown) {
  if (typeof value !== 'string' || toUSVString(value) !== value || !value.trim() || value.trim().length > 100 || /[\x00-\x1f\x7f]/.test(value)) {
    invalid('The name must contain 1–100 printable characters.');
  }
  return value.trim();
}

/** 校验计划关联的视频源标识。 */
export function tokenOf(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) invalid('Invalid stream token.');
  return value;
}

/** 校验执行日和起止时间并去除重复日期。 */
export function planInput(input: unknown): PlanInput {
  const { token, name, enabled, days, startTime, endTime } = fields(input);
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (typeof startTime !== 'string' || typeof endTime !== 'string' ||
    !timePattern.test(startTime) || !timePattern.test(endTime) || startTime === endTime) invalid('Invalid schedule start or end time.');
  if (typeof enabled !== 'boolean') invalid('Enabled status must be a Boolean.');
  if (!Array.isArray(days) || !days.length || days.length > 7 || days.some(day => !Number.isInteger(day) || day < 1 || day > 7)) {
    invalid('Select valid days of the week.');
  }
  return { token: tokenOf(token), name: nameOf(name), enabled, days: [...new Set<number>(days)].sort(), startTime, endTime };
}

/** 创建按指定时区读取日期和分钟的时钟。 */
export function localClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return /** 按配置时区提取日期和分钟。 */ (now: Date) => {
    const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
    return { day: Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)), time: parts.hour + ':' + parts.minute };
  };
}

/** 计算当前计划窗口的起始标识，跨午夜时按开始日归属。 */
export function occurrence(plan: Plan, clock: ReturnType<ReturnType<typeof localClock>>) {
  const { startTime, endTime } = plan;
  const overnight = startTime > endTime;
  const previousDay = overnight && clock.time < endTime;
  if (!previousDay && (clock.time < startTime || (!overnight && clock.time >= endTime))) return null;
  const startDay = new Date(clock.day - (previousDay ? 86_400_000 : 0));
  if (!plan.days.includes(startDay.getUTCDay() || 7)) return null;
  return startDay.toISOString().slice(0, 10) + 'T' + startTime;
}
