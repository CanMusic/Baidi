import { createConnection } from 'node:net';

const REQUEST = 'OPTIONS * RTSP/1.0\r\nCSeq: 1\r\n\r\n';
const MAX_HEADER = 8192;

export type RtspProbe = (host: string, port: number, signal: AbortSignal) => Promise<boolean>;

/** 判断目标端口是否响应 RTSP 请求。 */
export const probeRtsp: RtspProbe = (host, port, signal) => {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(/** 连接设备并限制探测时长。 */ resolve => {
    const socket = createConnection({ host, port, signal });
    let head = '';
    /** 关闭探测套接字并返回协议识别结果。 */
    const finish = (found: boolean) => {
      socket.destroy();
      resolve(found);
    };
    socket.once('connect', () => socket.write(REQUEST));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.on('data', /** 限制响应头大小并判断协议。 */ chunk => {
      // 限制响应头大小，防止对端持续发送不完整的响应头。
      head += chunk.toString('latin1', 0, MAX_HEADER - head.length);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length >= MAX_HEADER) finish(false);
        return;
      }
      const [status, ...headers] = head.slice(0, end).split('\r\n');
      const sequence = headers.filter(header => /^cseq[ \t]*:/i.test(header));
      finish(/^RTSP\/(?:1\.0|2\.0) [1-5]\d\d [\t\x20-\x7e]*$/.test(status ?? '') &&
        sequence.length === 1 && /^cseq:[ \t]*0*1[ \t]*$/i.test(sequence[0]!));
    });
  });
};
