let csrfToken: string | undefined

/** 替换当前会话的请求校验令牌。 */
export function updateCsrfToken(value?: string) {
  csrfToken = value
}

/** 读取当前会话的请求校验令牌。 */
export function currentCsrfToken() {
  return csrfToken
}
