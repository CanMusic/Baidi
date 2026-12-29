import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingRelay } from '../../../server/dist/push/recording-relay.js';

function setup() {
  const relay = new RecordingRelay();
  const messages = [];
  const peer = { send: message => messages.push(message) };
  const node = { source: { nodeId: 'east', id: 'east:cam', localId: 'cam' }, peer, version: 'current' };
  const controller = new AbortController();
  const usable = () => !controller.signal.aborted;
  const start = () => relay.open(node, 'file', 'GET', 'bytes=2-5', controller.signal, usable);
  const reply = (fields = {}) => relay.message(peer, { type: 'recordings.opened', requestId: messages[0].requestId,
    start: 2, end: 5, size: 8, length: 4, status: 206, name: '片段', ...fields });
  return { relay, messages, node, start, reply, controller, usable };
}

test('回传拒绝错误凭据、错位和长度不符的块，成功后不能重放', async () => {
  const { relay, messages, start, reply } = setup();
  const pending = start();
  const { requestId, uploadToken } = messages[0];
  const bearer = 'Bearer ' + uploadToken;
  assert.throws(() => relay.authorize(requestId, '2', bearer), { status: 403 });
  reply();
  const { stream, meta } = await pending;
  assert.equal(meta.status, 206);
  assert.equal(messages.at(-1).type, 'recordings.accept');
  assert.throws(() => relay.authorize(requestId, '3', bearer), { status: 403 });
  assert.throws(() => relay.authorize(requestId, '2', 'Bearer ' + '0'.repeat(64)), { status: 403 });
  await assert.rejects(relay.write(requestId, '2', bearer, Buffer.alloc(3)), { status: 400 });
  await relay.write(requestId, '2', bearer, Buffer.from('abcd'));
  assert.equal(stream.read().toString(), 'abcd');
  assert.throws(() => relay.authorize(requestId, '2', bearer), { status: 403 });
});

test('节点断线、浏览器退出、来源撤权和错误元数据均终止请求', async () => {
  for (const reason of ['disconnect', 'abort', 'revoked', 'malformed']) {
    const { relay, controller, messages, node, start, reply } = setup();
    const pending = start();
    const { requestId } = messages[0];
    relay.message({}, { type: 'recordings.error', requestId, status: 404 });
    assert.equal(messages.length, 1);
    if (reason === 'disconnect') relay.disconnect(node.peer);
    if (reason === 'abort') controller.abort();
    if (reason === 'revoked') relay.closeSource(node.source.id);
    if (reason === 'malformed') reply({ length: 9 });
    await assert.rejects(pending, { status: reason === 'revoked' ? 403 : 503 });
    assert.deepEqual(messages.at(-1), { type: 'recordings.cancel', requestId });
  }
});

test('单节点达到八路后拒绝继续读取，关闭连接释放全部名额', async () => {
  const { relay, node, start, controller, usable } = setup();
  const pending = Array.from({ length: 8 }, start);
  await assert.rejects(start(), { status: 429 });
  relay.disconnect(node.peer);
  await Promise.all(pending.map(item => assert.rejects(item, { status: 503 })));
  const list = relay.list(node, {}, controller.signal, usable);
  controller.abort();
  await assert.rejects(list, { status: 503 });
});
