import { WebSocket } from 'ws';

/** 每轮只发送一个心跳。下一轮到达时仍未收到响应就终止连接，调用方在会话结束时清理定时器。 */
export function startHeartbeat(socket: WebSocket, intervalMs: number) {
  let awaitingPong = false;
  socket.on('pong', () => { awaitingPong = false; });
  return setInterval(/** 先检查上一次心跳，再探测仍处于打开状态的连接。 */ () => {
    if (awaitingPong) return socket.terminate();
    if (socket.readyState !== WebSocket.OPEN) return;
    awaitingPong = true;
    socket.ping();
  }, intervalMs).unref();
}
