const deploymentHref = globalThis.document?.querySelector('base')?.getAttribute('href') ?? '/'
export const basePath = deploymentHref.replace(/\/$/, '')

/** 在应用内路径前添加部署前缀。 */
export function appPath(path: string) {
  return basePath + path
}
