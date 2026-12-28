import type { StreamDraft } from './model'

export interface StreamJsonFile {
  version: 1
  streams: StreamDraft[]
}

/** 校验导入文件的结构和视频源字段。 */
export function parseStreamJson(value: unknown): StreamDraft[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The JSON file must contain a stream configuration object.')
  const file = value as Record<string, unknown>
  if (file.version !== 1 || !Array.isArray(file.streams)) throw new Error('Unsupported stream configuration format.')
  return file.streams.map(/** 逐项校验视频源字段。 */ (value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Stream ${index + 1} has an invalid format.`)
    const stream = value as Record<string, unknown>
    if (typeof stream.token !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(stream.token) ||
      typeof stream.name !== 'string' || !stream.name.trim() || stream.name.trim().length > 100 ||
      typeof stream.rtspUrl !== 'string' || !stream.rtspUrl.trim() || stream.rtspUrl.length > 4096 ||
      typeof stream.enabled !== 'boolean' ||
      (stream.transport !== 'tcp' && stream.transport !== 'udp') ||
      (stream.pullMode !== 'on-demand' && stream.pullMode !== 'always') ||
      (stream.rollingEnabled !== undefined && typeof stream.rollingEnabled !== 'boolean')) {
      throw new Error(`Stream ${index + 1} contains invalid fields.`)
    }
    return {
      token: stream.token,
      name: stream.name,
      rtspUrl: stream.rtspUrl,
      enabled: stream.enabled,
      transport: stream.transport,
      pullMode: stream.pullMode,
      ...(stream.rollingEnabled === true ? { rollingEnabled: true } : {}),
    }
  })
}
