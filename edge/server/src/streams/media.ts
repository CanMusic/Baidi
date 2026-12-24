import { parse } from 'h264-sps-parser';

export interface Media {
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
}

interface Producer {
  id?: number;
  bytes_recv?: number;
  medias?: string[] | null;
  sdp?: string;
}

export interface EngineStream {
  producers?: Producer[] | null;
  consumers?: Array<{ format_name?: string }> | null;
}

/** 判断输入是否可作为字段对象读取。 */
export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 检查引擎返回的连接记录。 */
function isConnection(value: unknown) {
  if (!isObjectRecord(value)) return false;
  const { id, bytes_recv, sdp, medias, format_name } = value;
  return (id === undefined || typeof id === 'number' && Number.isInteger(id) && id >= 0) &&
    (bytes_recv === undefined || typeof bytes_recv === 'number' && Number.isInteger(bytes_recv) && bytes_recv >= 0) &&
    (sdp === undefined || typeof sdp === 'string') &&
    (medias == null || Array.isArray(medias) && medias.every(media => typeof media === 'string')) &&
    (format_name === undefined || typeof format_name === 'string');
}

/** 校验引擎快照并提取有效连接。 */
export function parseEngineStream(value: unknown): EngineStream | undefined {
  if (!isObjectRecord(value)) return;
  const { producers, consumers } = value;
  if (producers != null && (!Array.isArray(producers) || !producers.every(isConnection))) return;
  if (consumers != null && (!Array.isArray(consumers) || !consumers.every(isConnection))) return;
  return value as EngineStream;
}

export const emptyMedia: Media = {
  videoCodec: null,
  audioCodec: null,
  width: null,
  height: null,
};

/** 从媒体连接中提取音视频编码和画面参数。 */
export function readMedia(stream?: EngineStream): Media {
  const result = { ...emptyMedia };
  for (const producer of stream?.producers ?? []) {
    for (const media of producer.medias ?? []) {
      const [kind, direction, details] = media.split(', ');
      if (direction !== 'recvonly' && direction !== 'sendrecv') continue;
      const codec = details?.split('/')[0]?.toUpperCase();
      if (!codec || !/^[A-Z0-9._-]{1,25}$/.test(codec)) continue;
      if (kind === 'video' && !result.videoCodec) result.videoCodec = codec;
      if (kind === 'audio' && !result.audioCodec) result.audioCodec = codec === 'MPEG4-GENERIC' ? 'AAC' : codec;
    }
    if (result.width === null && producer.sdp) Object.assign(result, dimensions(producer.sdp));
  }
  return result;
}

/** 读取当前视频画面的实际尺寸。 */
function dimensions(sdp: string) {
  const explicit = /^a=framesize:\d+\s+(\d+)[-x](\d+)/mi.exec(sdp);
  if (explicit) return { width: Number(explicit[1]), height: Number(explicit[2]) };

  const sps = /sprop-parameter-sets=([A-Za-z0-9+/=]+),/i.exec(sdp)?.[1];
  if (!sps) return {};
  try {
    const nal = Buffer.from(sps, 'base64');
    // 读取指数哥伦布编码字段前移除 H.264 防竞争字节。
    const rbsp = nal.filter((byte, index) => byte !== 3 || nal[index - 1] !== 0 || nal[index - 2] !== 0);
    const info = parse(Uint8Array.from(rbsp));
    const frameFactor = 2 - info.frame_mbs_only_flag;
    const chroma = info.color_plane_flag ? 0 : info.chroma_format_idc;
    const cropX = chroma === 1 || chroma === 2 ? 2 : 1;
    const cropY = (chroma === 1 ? 2 : 1) * frameFactor;
    const crop = info.frame_cropping;
    const width = info.pic_width_in_mbs * 16 - (crop.left + crop.right) * cropX;
    const height = info.pic_height_in_map_units * 16 * frameFactor - (crop.top + crop.bottom) * cropY;
    if (Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) return { width, height };
  } catch {
    // 即使无法解析 SPS，也保留已经协商的编码信息。
  }
  return {};
}
