export class ApiError extends Error {
  /** 保存接口错误状态及诊断信息。 */
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** 拒绝空值和数组，返回可按字段读取的对象。 */
export function jsonObject(value: unknown, message = 'Invalid request body.'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'INVALID_INPUT', message);
  }
  return value as Record<string, unknown>;
}
