import assert from 'node:assert/strict';
import test from 'node:test';
import { canFallbackToRtc, mseCodecs, playbackSocket, playbackFailure, mediaLabels } from '../../web/src/player/protocol.ts';

test('播放地址使用当前域和正确的加密协议', () => {
  assert.equal(playbackSocket('a/b ?#', 'mse', 'https://edge.example:8443/rtc.html'), 'wss://edge.example:8443/api/play/a%2Fb%20%3F%23/mse');
  assert.equal(playbackSocket('front', 'rtc', 'http://localhost:8888'), 'ws://localhost:8888/api/play/front/rtc');
});

test('MSE 只声明浏览器支持的 H.264 与音频编码', () => {
  const codecs = mseCodecs((type) => /avc1\.640029"|mp4a\.40\.2"/.test(type));
  assert.equal(codecs, 'avc1.640029,mp4a.40.2');
  assert.equal(mseCodecs((type) => type.includes('opus')), '');
});

test('禁用通知和浏览器不支持不触发自动重连', () => {
  assert.equal(playbackFailure(4001).retry, false);
  assert.equal(playbackFailure(1006).retry, true);
  assert.equal(playbackFailure(1008).retry, false);
});

test('MSE 播放失败可回退，浏览器离线或服务端结束播放时保持原协议', () => {
  assert.equal(canFallbackToRtc(true), true);
  assert.equal(canFallbackToRtc(true, 1011), true);
  assert.equal(canFallbackToRtc(false, 1006), false);
  for (const code of [4001, 4003, 1008]) assert.equal(canFallbackToRtc(true, code), false);
});

test('MSE 已出帧后暂时断流时保留原协议重连', () => {
  assert.equal(canFallbackToRtc(true, 1011, true), false);
  assert.equal(canFallbackToRtc(true, undefined, true), false);
  assert.equal(canFallbackToRtc(true, 1011, false), true);
});

test('解析 MIME 中的已协商音频与视频编码', () => {
  assert.deepEqual(mediaLabels('video/mp4; codecs="avc1.640029, mp4a.40.2"'), { videoCodec: 'H.264', audioCodec: 'AAC' });
  assert.deepEqual(mediaLabels('video/mp4; codecs="avc1.640029"'), { videoCodec: 'H.264', audioCodec: null });
});

test('第三方播放器使用独立的会话入口，续播身份不会出现在分享链接', () => {
  const base = 'https://video.example/mse.html?session=shared';
  const url = new URL(playbackSocket('', 'mse', base, { session: 'shared', player: 'private' }));
  assert.equal(url.pathname, '/api/live/play/mse');
  assert.equal(url.searchParams.get('session'), 'shared');
  assert.equal(url.searchParams.get('player'), 'private');
  assert.equal(playbackFailure(4003).retry, false);
});
