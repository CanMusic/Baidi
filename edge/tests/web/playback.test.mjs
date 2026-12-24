import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaybackSession } from '../../web/src/player/playback-session.ts';
import { openPlayback } from '../../web/src/player/playback.ts';

class FakeVideo extends EventTarget {
  srcObject = null;
  paused = true;
  ownerDocument = { hidden: false, defaultView: new EventTarget() };
  currentTime = 0;
  loads = 0;

  async play() { this.paused = false; }
  pause() { this.paused = true; }
  removeAttribute(name) { delete this[name]; }
  load() { this.loads += 1; }
}

class FakeSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static connections = [];
  readyState = 0;
  messages = [];

  constructor(url) {
    this.url = url;
    FakeSocket.connections.push(this);
  }

  send(message) { this.messages.push(JSON.parse(message)); }
  close() { this.readyState = FakeSocket.CLOSING; }
  open() { this.readyState = FakeSocket.OPEN; this.onopen(); }
  receive(data) { this.onmessage({ data }); }
}

class FakeSourceBuffer extends EventTarget {
  updating = false;
  buffered = { length: 0 };
  appended = [];

  appendBuffer(buffer) {
    assert.equal(this.updating, false);
    this.updating = true;
    this.appended.push(buffer);
  }

  flush() {
    this.updating = false;
    this.dispatchEvent(new Event('updateend'));
  }
}

class FakeMediaSource extends EventTarget {
  readyState = 'open';
  buffer = new FakeSourceBuffer();

  static isTypeSupported(mime) { return mime.includes('avc1'); }
  addSourceBuffer() { return this.buffer; }
}

/** 为单次播放和跨连接的会话测试提供相同的浏览器环境。 */
function mockBrowser(context) {
  const originalSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeSocket, configurable: true });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const browser = Object.assign(new EventTarget(), {
    ManagedMediaSource: FakeMediaSource,
    location: { href: 'https://example.test' },
    navigator: { onLine: true },
  });
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  context.after(/** 还原全局对象并释放连接记录。 */ () => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
    if (originalSocket) Object.defineProperty(globalThis, 'WebSocket', originalSocket);
    else delete globalThis.WebSocket;
    FakeSocket.connections.length = 0;
  });
}

/** 建立单次 MSE 连接并收集媒体状态。 */
function setup(context) {
  mockBrowser(context);
  const failures = [];
  const media = [];
  const video = new FakeVideo();
  const close = openPlayback({
    video, token: 'front', mode: 'mse', baseUrl: 'https://example.test',
    onFailure: (failure) => failures.push(failure),
    onMedia: (labels) => media.push(labels),
  });
  context.after(close);
  return { video, close, failures, media };
}

test('页面卸载提前结束时不创建播放连接', async (context) => {
  const { close, video } = setup(context);
  close();
  await Promise.resolve();
  assert.equal(FakeSocket.connections.length, 0);
  assert.equal(video.loads, 1);
});

test('源禁用时关闭连接、清空媒体并报告不可重连', async (context) => {
  const { video, failures } = setup(context);
  await Promise.resolve();
  const [socket] = FakeSocket.connections;
  socket.open();
  assert.ok(video.srcObject);
  socket.onclose({ code: 4001 });
  assert.equal(video.srcObject, null);
  assert.equal(socket.readyState, FakeSocket.CLOSING);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].retry, false);
});

test('浏览器断网时立即释放播放连接并报告可恢复的离线状态', async (context) => {
  const { video, failures } = setup(context);
  await Promise.resolve();
  const [socket] = FakeSocket.connections;
  socket.open();
  video.ownerDocument.defaultView.dispatchEvent(new Event('offline'));
  assert.equal(video.srcObject, null);
  assert.equal(socket.readyState, FakeSocket.CLOSING);
  assert.deepEqual(failures, [{ message: 'Your browser is offline.', retry: true }]);
});

test('音频时间继续推进且画面停止时触发播放恢复', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  const { video, failures } = setup(context);
  await Promise.resolve();
  video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 1 });
  await video.play();
  video.dispatchEvent(new Event('playing'));
  for (let second = 2; second <= 14; second += 2) {
    now = second * 1000;
    video.currentTime = second;
    context.mock.timers.tick(2000);
  }
  assert.equal(failures.length, 1);
  assert.equal(failures[0].retry, true);
});

test('MSE 等待协商结果并依次追加缓存分片，停止后丢弃队列', async (context) => {
  const { video, close, failures, media } = setup(context);
  await Promise.resolve();
  const [socket] = FakeSocket.connections;
  socket.open();
  const source = video.srcObject;
  assert.deepEqual(socket.messages, []);
  source.dispatchEvent(new Event('sourceopen'));
  assert.equal(socket.messages[0].type, 'mse');
  socket.receive(JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1.640029"' }));
  const first = new ArrayBuffer(7);
  const second = new ArrayBuffer(10);
  const third = new ArrayBuffer(13);
  socket.receive(first);
  socket.receive(second);
  socket.receive(third);
  assert.deepEqual(source.buffer.appended, [first]);
  source.buffer.flush();
  assert.deepEqual(source.buffer.appended, [first, second]);
  close();
  source.buffer.flush();
  assert.deepEqual(source.buffer.appended, [first, second]);
  assert.deepEqual(media, [{ videoCodec: 'H.264', audioCodec: null }]);
  assert.deepEqual(failures, []);
});

test('引擎拒绝编码时给出准确错误并结束播放', async (context) => {
  const { video, failures } = setup(context);
  await Promise.resolve();
  const [socket] = FakeSocket.connections;
  socket.open();
  socket.receive(JSON.stringify({ type: 'error', value: 'UNSUPPORTED_CODEC' }));
  assert.equal(video.srcObject, null);
  assert.deepEqual(failures, [{ message: 'This playback mode requires H.264 video.', retry: false }]);
});

for (const [name, played, code, retry] of [
  ['已出帧的 MSE 遇到残缺分片时清理缓冲并重连', true, 3, true],
  ['已出帧的 MSE 遇到媒体网络中断时重连', true, 2, true],
  ['首次解码失败时保留原有编码错误提示', false, 3, false],
  ['媒体格式不受支持时不循环重连', true, 4, false],
]) {
  test(name, async context => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'MediaError');
    Object.defineProperty(globalThis, 'MediaError', { configurable: true, value: {
      MEDIA_ERR_ABORTED: 1, MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
    } });
    context.after(() => {
      if (original) Object.defineProperty(globalThis, 'MediaError', original);
      else delete globalThis.MediaError;
    });
    const { video, failures } = setup(context);
    await Promise.resolve();
    const [socket] = FakeSocket.connections;
    socket.open();
    if (played) video.dispatchEvent(new Event('playing'));
    video.error = { code };
    video.dispatchEvent(new Event('error'));
    assert.equal(socket.readyState, FakeSocket.CLOSING);
    assert.equal(video.srcObject, null);
    assert.deepEqual(failures, [{ message: retry ? 'The playback connection was interrupted.' : 'This browser could not decode the video. Check the video codec.', retry }]);
  });
}

/** 以可控时钟观察完整会话的跨连接状态。 */
function startSession(context, options = {}) {
  mockBrowser(context);
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const view = {};
  const video = new FakeVideo();
  const session = new PlaybackSession({
    video, mode: 'mse', token: 'front', ...options,
    /** 合并播放器对界面状态的局部更新。 */
    update: changes => Object.assign(view, changes),
  });
  const stop = session.start();
  context.after(stop);
  return { view, video, stop, connections: FakeSocket.connections };
}

test('直播重试按一秒、两秒退避，恢复播放后重新从一秒开始', async context => {
  const { connections, view, video } = startSession(context, { live: { session: 'session', player: 'player' } });
  await Promise.resolve();
  assert.equal(view.state, 'connecting');
  for (const delay of [1000, 2000, 1000]) {
    const count = connections.length;
    const socket = connections.at(-1);
    socket.open();
    if (count === 3) {
      video.dispatchEvent(new Event('playing'));
      assert.equal(view.state, 'playing');
      video.dispatchEvent(new Event('waiting'));
      assert.equal(view.state, 'buffering');
    }
    socket.onclose({ code: 1006 });
    assert.equal(view.state, 'offline');
    context.mock.timers.tick(delay - 1);
    await Promise.resolve();
    assert.equal(connections.length, count);
    context.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(connections.length, count + 1);
  }
});

test('浏览器断网后等待网络恢复，结束会话后忽略页面和网络事件', async context => {
  const { connections, view, video, stop } = startSession(context);
  await Promise.resolve();
  window.navigator.onLine = false;
  video.ownerDocument.defaultView.dispatchEvent(new Event('offline'));
  context.mock.timers.tick(9000);
  assert.equal(view.state, 'offline');
  assert.equal(connections.length, 1);
  window.navigator.onLine = true;
  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  assert.equal(connections.length, 2);
  stop();
  window.dispatchEvent(new Event('pagehide'));
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  assert.equal(connections.length, 2);
});

test('页面恢复后旧连接的源状态查询不能覆盖新连接', async context => {
  const pending = Promise.withResolvers();
  context.mock.method(globalThis, 'fetch', () => pending.promise);
  const { connections, view } = startSession(context);
  await Promise.resolve();
  connections[0].onclose({ code: 1006 });
  window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  window.dispatchEvent(new Event('pageshow'));
  pending.resolve(new Response(null, { status: 404 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connections.length, 2);
  assert.equal(view.state, 'connecting');
  assert.notEqual(view.message, 'This stream is missing or disabled.');
});

test('管理员认证过期时提示登录并停止自动重试', async context => {
  context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'AUTHENTICATION_REQUIRED' } }, { status: 401 }));
  const { connections, view } = startSession(context, { canSignIn: true });
  await Promise.resolve();
  connections[0].onclose({ code: 1006 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.state, 'authentication-required');
  window.dispatchEvent(new Event('pagehide'));
  window.dispatchEvent(new Event('pageshow'));
  context.mock.timers.tick(9000);
  await Promise.resolve();
  assert.equal(connections.length, 1);
});
