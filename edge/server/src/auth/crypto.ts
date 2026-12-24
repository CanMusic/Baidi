import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const saltBytes = 16;
const keyBytes = 64;
const scryptOptions = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const hashFormat = `scrypt$${scryptOptions.N}$${scryptOptions.r}$${scryptOptions.p}`;
const dummyHash = encodePasswordHash(Buffer.alloc(saltBytes), Buffer.alloc(keyBytes));

/** 封装密码校验所需的算法参数和摘要。 */
function encodePasswordHash(salt: Buffer, key: Buffer) {
  return `${hashFormat}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** 使用指定盐值派生密码校验数据。 */
function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>(/** 异步派生密码校验数据。 */ (resolve, reject) => {
    scrypt(password, salt, keyBytes, scryptOptions, /** 传递计算错误或返回派生结果。 */ (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/** 为新密码生成独立盐值及校验摘要。 */
export async function hashPassword(password: string) {
  if (Buffer.byteLength(password, 'utf8') > 1024) throw new Error('Password exceeds the maximum length.');
  const salt = randomBytes(saltBytes);
  const key = await derive(password, salt);
  return encodePasswordHash(salt, key);
}

/** 核对输入密码与已保存的摘要。 */
export async function verifyPassword(password: string, encoded: string) {
  const [algorithm, N, r, p, saltText, keyText, extra] = encoded.split('$');
  if (extra !== undefined || `${algorithm}$${N}$${r}$${p}` !== hashFormat || Buffer.byteLength(password, 'utf8') > 1024) return false;
  const salt = Buffer.from(saltText ?? '', 'base64url');
  const expected = Buffer.from(keyText ?? '', 'base64url');
  if (salt.length !== saltBytes || expected.length !== keyBytes) return false;
  const actual = await derive(password, salt);
  return timingSafeEqual(actual, expected);
}

/** 账号不存在时也执行密码校验计算。 */
export async function verifyPasswordOrDummy(password: string, encoded?: string) {
  const matches = await verifyPassword(password, encoded ?? dummyHash);
  return encoded !== undefined && matches;
}

/** 生成随机访问凭据。 */
export function createToken() {
  return randomBytes(32).toString('base64url');
}

/** 计算用于存储和比较的凭据摘要。 */
export function digestToken(token: string) {
  return createHash('sha256').update(token).digest('base64url');
}

/** 生成绑定当前登录会话的请求校验令牌。 */
export function createCsrfToken(sessionToken: string, secret: Buffer) {
  return createHmac('sha256', secret).update('csrf-v1:').update(sessionToken).digest('base64url');
}
