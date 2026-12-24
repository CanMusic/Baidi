import { createHash, randomBytes } from 'node:crypto';

/** 生成随机访问凭据。 */
export function createToken() {
  return randomBytes(32).toString('base64url');
}

/** 计算用于存储和比较的凭据摘要。 */
export function digestToken(token: string) {
  return createHash('sha256').update(token).digest('base64url');
}
