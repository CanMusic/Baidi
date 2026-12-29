import { toUSVString } from 'node:util';
import { ApiError } from '../core/http.js';

/** 生成输入无效的业务错误。 */
export function invalid(message: string): never {
  throw new ApiError(400, 'INVALID_INPUT', message);
}

/** 校验并提取录像请求字段。 */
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

/** 校验录像关联的视频源标识。 */
export function tokenOf(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) invalid('Invalid stream token.');
  return value;
}
