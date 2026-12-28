import { DatabaseSync } from 'node:sqlite';
import { ApiError } from '../core/http.js';

const minimum = { segmentSeconds: 1, minFreeBytes: 0, perSourceLimit: 1, totalLimit: 0, retentionDays: 1 };
const defaults = {
  publicUrl: null as string | null,
  timeZone: 'Asia/Shanghai',
  segmentSeconds: 1800,
  minFreeBytes: 1024 ** 3,
  perSourceLimit: 4,
  totalLimit: 0,
  retentionDays: 1,
};

export type SystemSettings = typeof defaults;

/** 生成输入无效的业务错误。 */
function invalid(message: string): never {
  throw new ApiError(400, 'INVALID_SETTINGS', message);
}

/** 校验 HTTP 或 HTTPS 源地址并去除尾部斜杠。 */
export function parseHttpOrigin(value: string) {
  const url = URL.parse(value.trim());
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) return null;
  return url;
}

/** 校验供外部访问的源地址。 */
function publicOrigin(value: unknown) {
  if (value === null || value === '') return null;
  const url = typeof value === 'string' ? parseHttpOrigin(value) : null;
  if (!url) invalid('The public playback URL must be an HTTP or HTTPS origin.');
  return url.origin;
}

/** 校验时区名称并使用运行时的规范名称，拒绝固定偏移值。 */
function timeZoneName(value: unknown) {
  const timeZone = typeof value === 'string' ? value.trim() : '';
  if (!timeZone || /^[+-]/.test(timeZone)) invalid('Enter a valid time zone name.');
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone }).resolvedOptions().timeZone;
  } catch {
    invalid('Enter a valid time zone name.');
  }
}

/** 校验系统设置的取值和范围。 */
function validate(input: unknown, base: SystemSettings) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Settings must be a JSON object.');
  const values = { ...base };
  for (const [key, value] of Object.entries(input)) {
    if (key === 'publicUrl') {
      values.publicUrl = publicOrigin(value);
      continue;
    }
    if (key === 'timeZone') {
      values.timeZone = timeZoneName(value);
      continue;
    }
    if (!Object.hasOwn(minimum, key)) invalid('Settings contain unknown fields.');
    const field = key as keyof typeof minimum;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum[field]) invalid('Invalid recording setting.');
    if (field === 'retentionDays' && value > 36500) invalid('Invalid recording retention.');
    values[field] = value;
  }
  return values;
}

export class SettingsStore {
  private readonly db: DatabaseSync;
  values: SystemSettings;

  /** 校验已保存的系统设置，首次启动时才将初始值写入数据库。 */
  constructor(path: string, initial: Partial<SystemSettings>) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 3000; CREATE TABLE IF NOT EXISTS system_settings (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
      const stored = this.db.prepare('SELECT body FROM system_settings WHERE id=1').get();
      // 初始值仅用于创建设置。后续启动读取 SQLite。
      this.values = stored
        ? validate(JSON.parse(String(stored.body)), defaults)
        : validate(Object.fromEntries(Object.entries(initial).filter(([, value]) => value !== undefined)), defaults);
      if (!stored) this.write(this.values);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** 返回当前设置及其默认值。 */
  snapshot() { return { values: this.values, defaults }; }

  /** 更新指定系统配置的字段。 */
  update(input: unknown) { return this.write(validate(input, this.values)); }

  /** 恢复系统默认设置并返回新快照。 */
  reset() { return this.write({ ...defaults }); }

  /** 释放系统配置模块持有的资源。 */
  close() { this.db.close(); }

  /** 持久化已校验的设置。 */
  private write(values: SystemSettings) {
    this.db.prepare('INSERT OR REPLACE INTO system_settings VALUES (1, ?)').run(JSON.stringify(values));
    this.values = values;
    return this.snapshot();
  }
}
