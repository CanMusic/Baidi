import { diagnostic } from '../core/logger.js';
import { WebSocket, type RawData } from 'ws';
import { jsonObject } from '../core/http.js';
import type { Source } from './store.js';

type Status = { sourceId: string; streamId: string; state: 'running' | 'error'; code?: string };

/** 校验节点提交的视频源清单并拒绝重复标识。 */
function manifest(input: unknown): Source[] {
  if (!Array.isArray(input)) throw new Error('无效的源清单');
  const seen = new Set<string>();
  return input.map(/** 逐项校验节点清单，拒绝重复标识。 */ item => {
    const { id, name } = jsonObject(item);
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id) ||
        typeof name !== 'string' || !name.trim() || name.length > 100) throw new Error('无效或重复的视频源');
    seen.add(id);
    return { id, name: name.trim() };
  });
}

export class Peer {
  ready = false;
  private alive = true;

  /** 绑定节点心跳和消息监听，关闭时通知连接管理器。 */
  constructor(
    readonly socket: WebSocket,
    publish: (sources: Source[]) => void,
    status: (message: Status) => void,
    disconnected: (reason: string) => void,
  ) {
    const timer = setInterval(/** 轮询节点存活状态和握手进度。 */ () => {
      if (!this.alive || !this.ready) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) {
        this.alive = false;
        socket.ping();
      }
    }, 15_000).unref();
    socket.on('pong', () => { this.alive = true; });
    let reason: string | undefined;
    socket.on('error', error => { reason = diagnostic(error).code; });
    socket.once('close', /** 清除定时器并统一上报断开原因。 */ code => {
      clearInterval(timer);
      disconnected(reason ?? String(code));
    });
    socket.on('message', /** 按消息类型处理清单和任务状态。 */ (data: RawData, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        if (binary) throw new Error('控制消息须使用文本');
        const msg = jsonObject(JSON.parse(data.toString()));
        if (msg.type === 'sources') {
          publish(manifest(msg.sources));
          this.ready = true;
        } else if (this.ready && msg.type === 'status' &&
            typeof msg.sourceId === 'string' && typeof msg.streamId === 'string' &&
            (msg.state === 'running' || msg.state === 'error')) {
          status({ sourceId: msg.sourceId, streamId: msg.streamId, state: msg.state,
            code: typeof msg.code === 'string' && /^(SOURCE_UNAVAILABLE|UPLOAD_FAILED|UPLOAD_DENIED|TASK_MISSING|UNSUPPORTED_VIDEO)$/.test(msg.code) ? msg.code : undefined });
        } else throw new Error('无效的控制消息');
      } catch {
        reason = 'INVALID_CONTROL_MESSAGE';
        socket.close(1008, 'Invalid control message');
      }
    });
  }

  /** 将数据发送到当前有效连接。 */
  send(message: object) {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    if (this.socket.bufferedAmount > 1024 * 1024) this.socket.terminate();
    else this.socket.send(JSON.stringify(message));
  }
}
