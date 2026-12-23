import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { startHeartbeat } from '../../../apps/edge/server/dist/core/heartbeat.js';

test('播放和推流心跳仅探测已连接的客户端，收到响应后继续，超时后终止', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const socket = Object.assign(new EventEmitter(), {
    readyState: 0,
    ping: t.mock.fn(),
    terminate: t.mock.fn(),
  });
  const interval = 15000;
  const timer = startHeartbeat(socket, interval);
  t.mock.timers.tick(interval);
  assert.equal(socket.ping.mock.callCount(), 0);

  socket.readyState = 1;
  t.mock.timers.tick(interval);
  assert.equal(socket.ping.mock.callCount(), 1);
  socket.emit('pong');
  t.mock.timers.tick(interval);
  assert.equal(socket.ping.mock.callCount(), 2);
  assert.equal(socket.terminate.mock.callCount(), 0);

  // 连续两个周期之间没有响应，不应继续向失效连接发送探测。
  t.mock.timers.tick(interval);
  assert.equal(socket.terminate.mock.callCount(), 1);
  assert.equal(socket.ping.mock.callCount(), 2);
  clearInterval(timer);
  t.mock.timers.tick(interval);
  assert.equal(socket.terminate.mock.callCount(), 1);
});
