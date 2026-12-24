import { ApiError } from '../core/http.js';
import type { Transport } from '../streams/store.js';
import type { Credentials } from './transport.js';

/** 生成输入无效的业务错误。 */
export function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

/** 校验输入对象及允许的字段。 */
export function object(input: unknown, keys: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('The request body must be a JSON object.');
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some(key => !keys.includes(key))) throw invalid('The request contains unknown fields.');
  return fields;
}

/** 校验设备操作使用的标识。 */
export function id(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 64) throw invalid('Invalid ID.');
  return value;
}

/** 校验并提取设备账号和密码。 */
export function credentials(value: unknown, allowEmpty = false): Credentials | undefined {
  if (value === undefined) return;
  const { username, password } = object(value, ['username', 'password']);
  if (typeof username !== 'string' || (!username && (!allowEmpty || password !== '')) || username.length > 128 ||
    /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(username) || typeof password !== 'string' || password.length > 256 ||
    /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(password)) {
    throw invalid('Enter a valid camera username and password.');
  }
  return { username, password };
}

/** 校验取流传输协议。 */
export function transport(value: unknown): Transport {
  if (value !== 'tcp' && value !== 'udp') throw invalid('The transport protocol must be TCP or UDP.');
  return value;
}
